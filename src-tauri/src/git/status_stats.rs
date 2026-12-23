//! Exact counts for simple, unfiltered deltas without retaining patch lines.
//! Other deltas stay with libgit2, including its attributes and size policy.
use git2::{AttrCheckFlags, Delta, DiffDelta, DiffOptions, FileMode, Repository};
use std::collections::{HashMap, HashSet};
use std::io::Read;

/// Test-only counters for the line-stat fast path (issue #2526).
///
/// The counters used to live in `commands/git.rs`, next to the walk that
/// incremented them. The walk moved into `git::state` when the raw
/// `Repository` handle left the command layer, so the counters moved with it
/// — a counter in the command layer could no longer observe the walk it was
/// measuring. `walk` counts status walks, `diff` counts line-stat diffs and
/// `patch` counts the fallbacks to libgit2's own patch implementation.
#[cfg(test)]
// allow-test-in-production: the counters are shared by the sibling suites that assert how
// much work a read did, and by the walks they measure; the module is the counter,
// not a test body.
pub(crate) mod status_metrics {
    use std::cell::Cell;
    thread_local! {
        static COUNTS: Cell<[usize; 3]> = const { Cell::new([0; 3]) };
    }
    fn increment(index: usize) {
        COUNTS.with(|counts| {
            let mut value = counts.get();
            value[index] += 1;
            counts.set(value);
        });
    }
    pub fn walk() {
        increment(0);
    }
    pub fn diff() {
        increment(1);
    }
    pub fn patch() {
        increment(2);
    }
    pub fn take() -> [usize; 3] {
        COUNTS.with(|counts| counts.replace([0; 3]))
    }
}

/// The line counts for one delta: `(additions, deletions)`.
///
/// This is the **single** implementation behind every changed-file view in
/// Buildmesh (issue #2526). The Changed Files Section and the Node Change Set
/// used to compute the same fact with two implementations, so the two views
/// could disagree about a file's line counts.
///
/// The fast path is [`simple_counts`] — exact counts for a simple, unfiltered
/// delta without retaining the patch lines. Everything else falls back to
/// libgit2's own patch implementation, which also decides binary detection and
/// honours the repository's attributes.
pub(crate) fn delta_counts(repo: &Repository, diff: &git2::Diff<'_>, idx: usize) -> (usize, usize) {
    let Some(delta) = diff.get_delta(idx) else {
        return (0, 0);
    };
    if let Some(counts) = simple_counts(repo, &delta) {
        return counts;
    }
    #[cfg(test)]
    // allow-test-in-production: the counter's writer, called from the one patch fallback it counts.
    status_metrics::patch();
    // Binary files / errors yield no patch — leave them at (0, 0).
    match git2::Patch::from_diff(diff, idx) {
        Ok(Some(patch)) => patch
            .line_stats()
            .map(|(_context, additions, deletions)| (additions, deletions))
            .unwrap_or((0, 0)),
        _ => (0, 0),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DeltaEntry {
    /// The change kind: `added`, `deleted`, `renamed`, `untracked` or
    /// `modified`.
    pub status: &'static str,
    /// The repository-relative path of the file.
    pub path: String,
    /// The previous path, for a rename.
    pub old_path: Option<String>,
}

pub(crate) fn delta_entries(diff: &git2::Diff<'_>) -> Vec<DeltaEntry> {
    let mut entries = Vec::with_capacity(diff.deltas().len());
    for idx in 0..diff.deltas().len() {
        let Some(delta) = diff.get_delta(idx) else {
            continue;
        };
        let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) else {
            continue;
        };
        let rel = path.to_string_lossy().into_owned();
        let status = super::diff::delta_status_str(delta.status());
        let old_path = if status == "renamed" {
            delta
                .old_file()
                .path()
                .map(|old| old.to_string_lossy().into_owned())
        } else {
            None
        };
        entries.push(DeltaEntry {
            status,
            path: rel,
            old_path,
        });
    }
    entries
}

/// The line counts of a walked diff, keyed by **both** the old and the new
/// path of each delta.
///
/// Keying on both sides is what lets a deleted file (whose delta carries the
/// path on its old side) and an added file (new side) both be found by a
/// lookup on the path the caller knows.
pub(crate) fn counts_for_paths(
    repo: &Repository,
    diff: &git2::Diff<'_>,
    paths: &HashSet<String>,
) -> HashMap<String, (usize, usize)> {
    #[cfg(test)]
    // allow-test-in-production: the counter's writer, called from the one delta walk it counts.
    status_metrics::diff();
    let mut stats: HashMap<String, (usize, usize)> = HashMap::new();
    for idx in 0..diff.deltas().len() {
        let Some(delta) = diff.get_delta(idx) else {
            continue;
        };
        let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) else {
            continue;
        };
        let rel = path.to_string_lossy().into_owned();
        if !paths.contains(&rel) {
            continue;
        }
        let status = super::diff::delta_status_str(delta.status());
        let old_path = if status == "renamed" {
            delta
                .old_file()
                .path()
                .map(|old| old.to_string_lossy().into_owned())
        } else {
            None
        };
        let counts = delta_counts(repo, diff, idx);
        for key in [Some(rel.as_str()), old_path.as_deref()]
            .into_iter()
            .flatten()
        {
            stats.insert(key.to_string(), counts);
        }
    }
    stats
}

/// The diff options every changed-file view shares.
/// `show_untracked_content` is what makes a brand-new file's lines countable
/// as additions instead of an empty patch, and it is the reason the
/// Changed Files Section and the Node Change Set agree about an untracked
/// file. Keep this in lockstep with the status walk's own options.
pub(crate) fn diff_options() -> DiffOptions {
    let mut opts = DiffOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true)
        .update_index(false);
    opts
}

/// None means the caller must use libgit2's patch implementation.
pub(crate) fn simple_counts(repo: &Repository, delta: &DiffDelta<'_>) -> Option<(usize, usize)> {
    if !matches!(
        delta.status(),
        Delta::Added | Delta::Untracked | Delta::Deleted | Delta::Modified
    ) {
        return None;
    }
    // On small files the native patch is cheaper than an extra file read and
    // attribute checks. This is an optimization threshold, not a count limit:
    // returning None requests the complete native calculation.
    if delta.old_file().size().max(delta.new_file().size()) < 64 * 1024 {
        return None;
    }
    let path = delta
        .new_file()
        .path()
        .or_else(|| delta.old_file().path())?;
    // Attributes may change binary detection or clean-filter output. Defer
    // rather than duplicating libgit2's driver and filter selection rules.
    for name in [
        "diff",
        "filter",
        "text",
        "crlf",
        "eol",
        "ident",
        "working-tree-encoding",
    ] {
        if repo
            .get_attr(path, name, AttrCheckFlags::FILE_THEN_INDEX)
            .ok()?
            .is_some()
        {
            return None;
        }
    }
    let config = repo.config().ok()?;
    match config.get_string("core.autocrlf") {
        Ok(value) if value == "false" => {}
        Err(error) if error.code() == git2::ErrorCode::NotFound => {}
        _ => return None,
    }
    content_counts(repo, delta)
}

fn content_counts(repo: &Repository, delta: &DiffDelta<'_>) -> Option<(usize, usize)> {
    let old_file = delta.old_file();
    let new_file = delta.new_file();
    let path = new_file.path().or_else(|| old_file.path())?;
    // These limits select the native fallback, never an approximate count.
    // libgit2's default max_size is 512 MiB; non-regular modes also have
    // special loading rules (symlink contents, submodule summaries).
    if old_file.size().max(new_file.size()) > 0x2000_0000 {
        return None;
    }
    let regular = |mode| matches!(mode, FileMode::Blob | FileMode::BlobExecutable);
    let old = if matches!(delta.status(), Delta::Added | Delta::Untracked) {
        None
    } else {
        if !regular(old_file.mode()) {
            return None;
        }
        Some(repo.find_blob(old_file.id()).ok()?)
    };
    let old_bytes = old.as_ref().map_or(&[][..], |blob| blob.content());
    if old_bytes.len() > 0x2000_0000 {
        return None;
    }
    if delta.status() == Delta::Deleted {
        return Some(if binary(old_bytes) {
            (0, 0)
        } else {
            (0, lines(old_bytes))
        });
    }
    if !regular(new_file.mode()) {
        return None;
    }
    let absolute = repo.workdir()?.join(path);
    if !std::fs::symlink_metadata(&absolute)
        .ok()?
        .file_type()
        .is_file()
    {
        return None;
    }
    let mut file = std::fs::File::open(absolute).ok()?;
    stream_counts(old_bytes, &mut file)
}

fn stream_counts(old_bytes: &[u8], file: &mut impl Read) -> Option<(usize, usize)> {
    let mut buffer = [0; 64 * 1024];
    let mut length = 0;
    let mut appended_lines = 0;
    let mut last = None;
    let mut is_binary = binary(old_bytes);
    loop {
        let read = file.read(&mut buffer).ok()?;
        if read == 0 {
            break;
        }
        let chunk = &buffer[..read];
        if length < 8000 {
            is_binary |= chunk[..read.min(8000 - length)].contains(&0);
        }
        // A binary verdict on either side suppresses both text counts.
        if is_binary {
            return Some((0, 0));
        }
        if length + read > 0x2000_0000 {
            return None;
        }
        let overlap = read.min(old_bytes.len().saturating_sub(length));
        if chunk[..overlap]
            != old_bytes[length.min(old_bytes.len())..length.min(old_bytes.len()) + overlap]
        {
            return None;
        }
        appended_lines += chunk[overlap..]
            .iter()
            .filter(|&&byte| byte == b'\n')
            .count();
        length += read;
        last = chunk.last().copied();
    }
    if is_binary {
        return Some((0, 0));
    }
    if length >= old_bytes.len() {
        if !old_bytes.is_empty() && !old_bytes.ends_with(b"\n") {
            return None;
        }
        Some((
            appended_lines + usize::from(length > old_bytes.len() && last != Some(b'\n')),
            0,
        ))
    } else {
        if length > 0 && last != Some(b'\n') {
            return None;
        }
        Some((0, lines(&old_bytes[length..])))
    }
}

fn binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8000)].contains(&0)
}

fn lines(bytes: &[u8]) -> usize {
    bytes.iter().filter(|&&byte| byte == b'\n').count()
        + usize::from(!bytes.is_empty() && !bytes.ends_with(b"\n"))
}

#[cfg(test)]
#[path = "status_stats_tests.rs"]
mod tests;
