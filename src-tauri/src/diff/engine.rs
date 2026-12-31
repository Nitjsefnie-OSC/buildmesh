//! The diff engine: line diffing, hunk grouping, and the baseline walk.
//!
//! This is the machinery the IPC boundary used to own. The line diff,
//! `CONTEXT_LINES` grouping, escaping rules and hunk headers match what
//! `commands/diff.rs` produced before the move (issue #2527). The hunk
//! rendering is now lean: production output leaves the legacy whole-hunk
//! HTML fields empty (issue #2726).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use difference_rs::{Changeset, Difference};

use crate::env::to_host_path;
use crate::git::diff::{DiffEntry, DiffPlan};
use crate::git::state::Baseline;
use crate::models::{DiffCounts, DiffHunk, DiffLine, DiffResult, FileDiff, HunkRange};

use super::cancel::cancel_requested;
#[cfg(test)] // allow-test-in-production: the legacy whole-hunk renderer is a test seam.
use super::highlight::highlight_content;
use super::highlight::highlight_group_lines_cancellable;
use super::DiffError;

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;

/// Number of unchanged context lines to show on each side of a change
/// region. Mirrors the default in `git diff -U3` and GitHub's collapsed
/// diff view, so the user sees the change with enough surrounding code to
/// orient themselves but is not flooded with the whole file.
pub const CONTEXT_LINES: usize = 3;

pub const MAX_DIFF_COMBINED_BYTES: usize = 2 * 1024 * 1024;

pub const MAX_DIFF_COMBINED_LINES: usize = 20_000;

pub(crate) fn count_lines(bytes: &[u8]) -> usize {
    let newlines = bytes.iter().filter(|b| **b == b'\n').count();
    newlines + usize::from(!bytes.is_empty() && bytes.last() != Some(&b'\n'))
}

pub(super) fn too_large_to_diff(old: &[u8], new: &[u8]) -> bool {
    old.len() + new.len() > MAX_DIFF_COMBINED_BYTES
        || count_lines(old) + count_lines(new) > MAX_DIFF_COMBINED_LINES
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LineChange {
    Context,
    Add,
    Remove,
}

fn for_each_line_change(
    old_content: &str,
    new_content: &str,
    mut visit: impl FnMut(LineChange, &str, bool),
) {
    let old_pieces = old_content.split('\n').count();
    let new_pieces = new_content.split('\n').count();
    let (mut old_seen, mut new_seen) = (0usize, 0usize);

    for diff in Changeset::new(old_content, new_content, "\n").diffs {
        let (text, in_old, in_new) = match &diff {
            Difference::Same(text) => (text, true, true),
            Difference::Add(text) => (text, false, true),
            Difference::Rem(text) => (text, true, false),
        };
        for piece in text.split('\n') {
            old_seen += usize::from(in_old);
            new_seen += usize::from(in_new);
            let old_no_eol = old_seen == old_pieces;
            let new_no_eol = new_seen == new_pieces;
            let in_old = in_old && !(piece.is_empty() && old_no_eol);
            let in_new = in_new && !(piece.is_empty() && new_no_eol);
            if in_old && in_new && old_no_eol == new_no_eol {
                visit(LineChange::Context, piece, old_no_eol);
                continue;
            }
            if in_old {
                visit(LineChange::Remove, piece, old_no_eol);
            }
            if in_new {
                visit(LineChange::Add, piece, new_no_eol);
            }
        }
    }
}

/// Compute a diff between two strings, returning DiffLine structs
pub fn compute_file_diff(old_content: &str, new_content: &str) -> Vec<DiffLine> {
    let mut lines = Vec::new();
    let mut old_num = 0usize;
    let mut new_num = 0usize;

    for_each_line_change(old_content, new_content, |change, piece, no_eol| {
        let without_cr = piece.strip_suffix('\r');
        let in_old = change != LineChange::Add;
        let in_new = change != LineChange::Remove;
        old_num += usize::from(in_old);
        new_num += usize::from(in_new);
        lines.push(DiffLine {
            line_type: match change {
                LineChange::Context => "context",
                LineChange::Add => "add",
                LineChange::Remove => "remove",
            }
            .to_string(),
            content: without_cr.unwrap_or(piece).to_string(),
            old_num: in_old.then_some(old_num),
            new_num: in_new.then_some(new_num),
            cr: without_cr.map(|_| true),
            no_eol: no_eol.then_some(true),
        });
    });
    lines
}

/// Count the added and removed lines between two texts.
pub fn count_file_changes(old_content: &str, new_content: &str) -> (usize, usize) {
    let mut additions = 0usize;
    let mut deletions = 0usize;
    for_each_line_change(old_content, new_content, |change, _, _| match change {
        LineChange::Context => {}
        LineChange::Add => additions += 1,
        LineChange::Remove => deletions += 1,
    });
    (additions, deletions)
}

/// Build highlighted old/new content strings from diff lines.
///
/// Test-only: the production hunk path emits per-line HTML instead of these
/// whole-hunk strings (issue #2726).
#[cfg(test)] // allow-test-in-production: the legacy whole-hunk renderer is a test seam.
pub fn build_sides(lines: &[DiffLine]) -> (String, String) {
    let mut old_lines: Vec<&str> = Vec::new();
    let mut new_lines: Vec<&str> = Vec::new();

    for line in lines {
        match line.line_type.as_str() {
            "context" => {
                old_lines.push(&line.content);
                new_lines.push(&line.content);
            }
            "add" => {
                old_lines.push("");
                new_lines.push(&line.content);
            }
            "remove" => {
                old_lines.push(&line.content);
                new_lines.push("");
            }
            _ => {}
        }
    }

    (old_lines.join("\n"), new_lines.join("\n"))
}

/// Split a flat diff into hunks with bounded context. Long stretches of
/// unchanged lines that fall outside the context window around any change
/// are dropped. Adjacent change regions whose context windows overlap
/// (i.e. the gap between them is ≤ 2 * CONTEXT_LINES) are merged into a
/// single hunk. Returns an empty vec if the diff contains no changes.
pub fn group_into_hunks(lines: &[DiffLine], context: usize) -> Vec<Vec<DiffLine>> {
    let change_indices: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.line_type != "context")
        .map(|(i, _)| i)
        .collect();

    if change_indices.is_empty() {
        return vec![];
    }

    // Window of [i - context, i + context] around each change, clamped to
    // the diff line range. End is exclusive (Rust range convention).
    let mut windows: Vec<(usize, usize)> = change_indices
        .iter()
        .map(|&i| {
            let start = i.saturating_sub(context);
            let end = (i + context + 1).min(lines.len());
            (start, end)
        })
        .collect();

    // Merge overlapping / touching windows so that close changes share
    // their context lines and render as a single hunk.
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for w in windows.drain(..) {
        if let Some(last) = merged.last_mut() {
            if w.0 <= last.1 {
                last.1 = last.1.max(w.1);
                continue;
            }
        }
        merged.push(w);
    }

    merged
        .iter()
        .map(|(start, end)| lines[*start..*end].to_vec())
        .collect()
}

/// Which whole-hunk HTML a caller needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HunkHighlight {
    /// Per-line HTML only. The desktop diff view renders `lines_highlighted`;
    /// the mobile web and Android clients render `lines[].content` as text.
    /// The legacy whole-hunk fields stay empty, so no unused HTML is built or
    /// sent (issue #2726).
    LinesOnly,
    /// Also build the legacy whole-hunk `old_highlighted` / `new_highlighted`
    /// HTML. This is a test-only seam: the payload/work comparison pins the
    /// old representation, while no production path can request it.
    #[cfg(test)]
    // allow-test-in-production: the payload test requests the legacy representation.
    Sides,
}

/// Build a single DiffHunk for a group of diff lines, computing per-line
/// syntax highlighting and hunk header metadata (old_start / new_start).
///
/// This is the lean path: the whole-hunk HTML fields stay empty because no
/// current client reads them (issue #2726). The legacy whole-hunk renderer is
/// a test-only seam behind [`HunkHighlight::Sides`], which does not exist in
/// production builds.
pub fn build_hunk(group: &[DiffLine], highlight_path: &str) -> DiffHunk {
    build_hunk_with(group, highlight_path, HunkHighlight::LinesOnly, None)
        .expect("building a hunk without a cancel token cannot be cancelled")
}

/// Build a single DiffHunk with an explicit hunk-rendering seam.
///
/// Production constructs only [`HunkHighlight::LinesOnly`]; the `Sides`
pub fn build_hunk_with(
    group: &[DiffLine],
    highlight_path: &str,
    whole_hunk_html: HunkHighlight,
    cancel: Option<&AtomicBool>,
) -> Result<DiffHunk, DiffError> {
    #[cfg(test)]
    // allow-test-in-production: the hunk counter is the seam the counts-only read is measured with.
    super::work_metrics::hunk();
    let (old_hl, new_hl) = match whole_hunk_html {
        HunkHighlight::LinesOnly => (String::new(), String::new()),
        #[cfg(test)]
        // allow-test-in-production: the payload test requests the legacy representation.
        HunkHighlight::Sides => {
            let (old_highlighted, new_highlighted) = build_sides(group);
            (
                highlight_content(&old_highlighted, highlight_path),
                highlight_content(&new_highlighted, highlight_path),
            )
        }
    };
    let HunkRange {
        old_start,
        old_lines,
        new_start,
        new_lines,
    } = HunkRange::of(group);
    let lines_highlighted = highlight_group_lines_cancellable(group, highlight_path, cancel)?;
    Ok(DiffHunk {
        old_start,
        old_lines,
        new_start,
        new_lines,
        old_highlighted: old_hl,
        new_highlighted: new_hl,
        lines: group.to_vec(),
        lines_highlighted,
    })
}

impl HunkRange {
    pub(super) fn of(group: &[DiffLine]) -> Self {
        Self {
            old_start: group.iter().find_map(|l| l.old_num).unwrap_or(0),
            new_start: group.iter().find_map(|l| l.new_num).unwrap_or(0),
            old_lines: group.iter().filter(|l| l.line_type != "add").count(),
            new_lines: group.iter().filter(|l| l.line_type != "remove").count(),
        }
    }
}

enum NewSide {
    Missing,
    Text(String),
    File(PathBuf),
}

impl NewSide {
    fn of(root: &Path, entry: &DiffEntry) -> Self {
        if entry.status == "deleted" {
            return Self::Missing;
        }
        if let Some(content) = &entry.new_content {
            return Self::Text(content.clone());
        }
        let path = root.join(&entry.path);
        let is_symlink =
            std::fs::symlink_metadata(&path).is_ok_and(|file| file.file_type().is_symlink());
        if !is_symlink {
            return Self::File(path);
        }
        let target = std::fs::read_link(&path).unwrap_or_default();
        let target = target.to_string_lossy();
        Self::Text(if cfg!(windows) {
            target.replace('\\', "/")
        } else {
            target.into_owned()
        })
    }

    fn size(&self) -> usize {
        match self {
            Self::Missing => 0,
            Self::Text(content) => content.len(),
            Self::File(path) => metadata_len(path),
        }
    }

    fn has_nul_prefix(&self) -> bool {
        matches!(self, Self::File(path) if file_has_nul_prefix(path))
    }

    fn read(&self) -> Option<Vec<u8>> {
        match self {
            Self::Missing => None,
            Self::Text(content) => Some(content.as_bytes().to_vec()),
            Self::File(path) => std::fs::read(path).ok(),
        }
    }
}

const MAX_IDENTIFIED_BYTES: usize = 64 * 1024 * 1024;

struct ContentIdentity(sha2::Sha256);

impl ContentIdentity {
    fn of(entry: &DiffEntry) -> Self {
        use sha2::Digest;
        let mut hash = sha2::Sha256::new();
        for part in [
            entry.old_id.as_str(),
            entry.old_path.as_deref().unwrap_or_default(),
            &entry.new_mode.to_string(),
        ] {
            hash.update(part);
            hash.update([0]);
        }
        Self(hash)
    }

    fn with(mut self, new_side: &NewSide, raw: Option<&[u8]>) -> Option<String> {
        use sha2::Digest;
        match (new_side, raw) {
            (NewSide::Missing, _) => self.0.update(b"missing"),
            (_, Some(bytes)) if bytes.len() <= MAX_IDENTIFIED_BYTES => {
                self.0.update(b"content\0");
                self.0.update(bytes);
            }
            _ => return None,
        }
        Some(super::short_digest(self.0))
    }

    fn read(self, new_side: &NewSide) -> Option<String> {
        if new_side.size() > MAX_IDENTIFIED_BYTES {
            return None;
        }
        self.with(new_side, new_side.read().as_deref())
    }
}

pub(super) fn shown_content_id(plan: &DiffPlan, now: Option<&[u8]>) -> Option<String> {
    let has_file = plan.entries.iter().any(|entry| entry.status != "deleted");
    if plan.entries.is_empty() || has_file != now.is_some() {
        return None;
    }
    let ids = plan
        .entries
        .iter()
        .map(|entry| ContentIdentity::of(entry).with(&NewSide::of(&plan.root, entry), now))
        .collect::<Option<Vec<_>>>()?;
    Some(ids.join("+"))
}

pub fn content_ids(
    repo_path: &str,
    baseline: &Baseline,
    paths: &[String],
    cancel: Option<&AtomicBool>,
) -> Result<BTreeMap<String, String>, DiffError> {
    let mut ids = paths
        .iter()
        .map(|path| Some((repo_relative_path(path)?, Vec::new())))
        .collect::<Option<BTreeMap<_, _>>>()
        .ok_or(DiffError::InvalidPath)?;
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    if cancel_requested(cancel) {
        return Err(DiffError::Cancelled);
    }
    let wanted: Vec<&str> = ids.keys().copied().collect();
    let host = to_host_path(repo_path);
    let plan = crate::git::diff::diff_plan_for_paths(&host, baseline, &wanted)
        .map_err(|e| DiffError::Git(e.to_string()))?;
    for entry in &plan.entries {
        if cancel_requested(cancel) {
            return Err(DiffError::Cancelled);
        }
        let path = entry.path.strip_suffix('/').unwrap_or(&entry.path);
        if let Some(ids) = ids.get_mut(path) {
            ids.push(ContentIdentity::of(entry).read(&NewSide::of(&plan.root, entry)));
        }
    }
    Ok(ids
        .into_iter()
        .filter(|(_, ids)| !ids.is_empty())
        .filter_map(|(path, ids)| {
            let ids = ids.into_iter().collect::<Option<Vec<_>>>()?;
            Some((path.to_string(), ids.join("+")))
        })
        .collect())
}

fn entry_content(new_side: &NewSide, entry: &DiffEntry) -> (Option<Vec<u8>>, bool) {
    let raw = new_side.read();
    let is_binary = entry.binary
        || raw.as_ref().map(|b| b.contains(&0)).unwrap_or(false)
        || entry.old_content.as_bytes().contains(&0);
    (raw, is_binary)
}

fn file_has_nul_prefix(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 8192];
    let Ok(read) = file.read(&mut buf) else {
        return false;
    };
    buf[..read].contains(&0)
}

pub(crate) fn metadata_len(path: impl AsRef<Path>) -> usize {
    std::fs::metadata(path)
        .map(|m| m.len() as usize)
        .unwrap_or(0)
}

/// Diff the working directory against the merge-base with `base_ref`, so the
/// result is everything the agent changed since branching — committed *and*
/// uncommitted (ADR 0005). `only`, when set, restricts to one repo-relative
/// path. Files are returned sorted by path for a stable review order.
///
pub fn diff_against_base(
    repo_path: &str,
    base_ref: &str,
    only: Option<&str>,
    cancel: Option<&AtomicBool>,
) -> Result<DiffResult, DiffError> {
    diff_against_base_impl(
        repo_path,
        base_ref,
        only,
        cancel,
        HunkHighlight::LinesOnly,
        MAX_DIFF_COMBINED_BYTES,
        MAX_DIFF_COMBINED_LINES,
        false,
    )
}

pub fn diff_against_base_with_options(
    repo_path: &str,
    base_ref: &str,
    only: Option<&str>,
    cancel: Option<&AtomicBool>,
    include_large: bool,
) -> Result<DiffResult, DiffError> {
    diff_against_base_impl(
        repo_path,
        base_ref,
        only,
        cancel,
        HunkHighlight::LinesOnly,
        MAX_DIFF_COMBINED_BYTES,
        MAX_DIFF_COMBINED_LINES,
        include_large,
    )
}

pub(crate) fn repo_relative_path(path: &str) -> Option<&str> {
    let path = path.strip_suffix('/').unwrap_or(path);
    path.split(['/', '\\'])
        .all(|seg| seg != ".." && !seg.is_empty())
        .then_some(path)
}

///
/// The production read is the lean `LinesOnly` path. The test-only `Sides`
/// variant pins the legacy whole-hunk representation for the payload/work
#[allow(clippy::too_many_arguments)]
pub(super) fn diff_against_base_impl(
    repo_path: &str,
    baseline: impl Into<Baseline>,
    only: Option<&str>,
    cancel: Option<&AtomicBool>,
    hunk_html: HunkHighlight,
    max_combined_bytes: usize,
    max_combined_lines: usize,
    include_large: bool,
) -> Result<DiffResult, DiffError> {
    // Reject path traversal at the core so every caller inherits it — the
    // desktop IPC path and the mobile /diff route both land here. The HTTP
    // route keeps its own check to answer with a 400 before we ever open
    // the repo.
    let only = only
        .map(|path| repo_relative_path(path).ok_or(DiffError::InvalidPath))
        .transpose()?;
    let host = to_host_path(repo_path);
    let plan = crate::git::diff::diff_plan(&host, &baseline.into(), only)
        .map_err(|e| DiffError::Git(e.to_string()))?;
    let root = plan.root;
    let mut files = Vec::new();

    for entry in plan.entries {
        // Poll cancellation at the file boundary — cheap load on every
        // delta, and the walk is delta-bounded so we can't park here
        // long. Pairs with the per-hunk poll below for files whose
        // highlight passes dominate the cost.
        if cancel_requested(cancel) {
            return Err(DiffError::Cancelled);
        }
        let new_side = NewSide::of(&root, &entry);
        let identity = ContentIdentity::of(&entry);
        let rel = entry.path;
        let status = entry.status;
        let old_path = entry.old_path;
        let symlink = entry.symlink.then_some(true);
        let submodule = entry.submodule.then_some(true);
        let old_content = entry.old_content;
        let old_bytes = old_content.len();
        let new_bytes = new_side.size();

        if entry.binary || old_content.as_bytes().contains(&0) {
            files.push(FileDiff {
                path: rel,
                status,
                old_path,
                content_id: identity.read(&new_side),
                binary: true,
                old_bytes,
                new_bytes,
                symlink,
                submodule,
                ..Default::default()
            });
            continue;
        }

        if !include_large && old_bytes + new_bytes > max_combined_bytes {
            if new_side.has_nul_prefix() {
                files.push(FileDiff {
                    path: rel,
                    status,
                    old_path,
                    content_id: identity.read(&new_side),
                    binary: true,
                    old_bytes,
                    new_bytes,
                    symlink,
                    submodule,
                    ..Default::default()
                });
            } else {
                files.push(FileDiff {
                    path: rel,
                    status: status.to_string(),
                    old_path,
                    large: true,
                    old_bytes,
                    new_bytes,
                    symlink,
                    submodule,
                    ..Default::default()
                });
            }
            continue;
        }

        let raw = new_side.read();
        let is_binary = raw.as_ref().map(|b| b.contains(&0)).unwrap_or(false);
        if is_binary {
            files.push(FileDiff {
                path: rel,
                status,
                old_path,
                content_id: identity.with(&new_side, raw.as_deref()),
                binary: true,
                old_bytes,
                new_bytes: raw.as_ref().map(|b| b.len()).unwrap_or(new_bytes),
                symlink,
                submodule,
                ..Default::default()
            });
            continue;
        }

        let new_bytes = raw.as_ref().map(|b| b.len()).unwrap_or(new_bytes);

        if !include_large
            && count_lines(old_content.as_bytes())
                + raw.as_ref().map(|b| count_lines(b)).unwrap_or(0)
                > max_combined_lines
        {
            files.push(FileDiff {
                path: rel,
                status: status.to_string(),
                old_path,
                large: true,
                old_bytes,
                new_bytes,
                symlink,
                submodule,
                ..Default::default()
            });
            continue;
        }

        let content_id = identity.with(&new_side, raw.as_deref());
        let new_content = raw
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default();

        let lines = compute_file_diff(&old_content, &new_content);
        let additions = lines.iter().filter(|l| l.line_type == "add").count();
        let deletions = lines.iter().filter(|l| l.line_type == "remove").count();
        let groups = group_into_hunks(&lines, CONTEXT_LINES);
        let hunks = groups
            .iter()
            .map(|g| {
                if cancel_requested(cancel) {
                    return Err(DiffError::Cancelled);
                }
                build_hunk_with(g, &rel, hunk_html, cancel)
            })
            .collect::<Result<Vec<_>, DiffError>>()?;

        files.push(FileDiff {
            path: rel,
            hunks,
            status: status.to_string(),
            old_path,
            content_id,
            additions,
            deletions,
            binary: false,
            symlink,
            submodule,
            large: false,
            old_bytes,
            new_bytes,
        });
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(DiffResult { files })
}

/// Count the added and removed lines against the merge-base with `base_ref`.
///
/// This is [`diff_against_base`] without the hunk construction and syntax
/// highlighting: same baseline, same delta walk, same binary classification,
/// same `difference_rs` line split and counts. It exists for the
/// turn-finished banner, which displays only the two totals (issue #2726).
///
/// `cancel` is polled at every file boundary. The full walk also polls
/// between hunks, which this read never reaches.
pub fn diff_counts_against_base(
    repo_path: &str,
    base_ref: &str,
    cancel: Option<&AtomicBool>,
) -> Result<DiffCounts, DiffError> {
    let host = to_host_path(repo_path);
    let plan = crate::git::diff::diff_plan(&host, &Baseline::from(base_ref), None)
        .map_err(|e| DiffError::Git(e.to_string()))?;
    let root = plan.root;
    let mut counts = DiffCounts::default();

    for entry in plan.entries {
        if cancel_requested(cancel) {
            return Err(DiffError::Cancelled);
        }
        if entry.binary || entry.old_content.as_bytes().contains(&0) {
            continue;
        }
        let new_side = NewSide::of(&root, &entry);
        if entry.old_content.len() + new_side.size() > MAX_DIFF_COMBINED_BYTES {
            if !new_side.has_nul_prefix() {
                counts.large_files += 1;
            }
            continue;
        }
        let (raw, is_binary) = entry_content(&new_side, &entry);
        if is_binary {
            continue;
        }
        if count_lines(entry.old_content.as_bytes())
            + raw.as_ref().map(|b| count_lines(b)).unwrap_or(0)
            > MAX_DIFF_COMBINED_LINES
        {
            counts.large_files += 1;
            continue;
        }
        let new_content = raw
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default();
        let (additions, deletions) = count_file_changes(&entry.old_content, &new_content);
        counts.additions += additions;
        counts.deletions += deletions;
    }

    Ok(counts)
}
