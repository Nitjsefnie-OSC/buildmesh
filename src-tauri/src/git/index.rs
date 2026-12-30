//! Index and working-tree mutations: stage and revert one file (issue #2526).
//!
//! These are the two operations the diff overlay's quick actions need. They
//! write to the index and the working tree, so they cannot be a *read* — but
//! they still belong behind the `git/` seam, because the raw `Repository`
//! handle does not belong in the command layer.
//!
//! The command layer keeps the traversal gate ([`crate::commands::git`]
//! rejects `..` segments and absolute paths before calling in here); this
//! module keeps the second, structural gate — the joined path must resolve
//! inside the repository's own worktree.

use std::path::{Path, PathBuf};

use super::diff::{build_diff, RenameDetection};
use super::project::tracked_path;
use super::state::Baseline;
use crate::env::to_host_path;

#[cfg(test)]
#[path = "index_tests.rs"]
mod tests;

fn on_disk(path: &Path) -> Option<std::fs::Metadata> {
    std::fs::symlink_metadata(path).ok()
}

fn kind_in_head(repo: &git2::Repository, path: &Path) -> Option<git2::ObjectType> {
    let tree = repo.head().ok()?.peel_to_tree().ok()?;
    tree.get_path(path).ok()?.kind()
}

/// Stage one file (by repo-relative path) into the index.
///
/// Handles the change kinds the diff surfaces can show:
///
/// - modified / untracked: `index.add_path` (a new file enters the index;
///   a modified one updates it).
/// - deleted (missing on disk): `index.remove_path` so the deletion is
///   staged rather than silently left as a worktree-only delete.
/// - renamed: the caller passes the NEW path; the old path still reads as
///   deleted in the status walk, so we also remove it — otherwise staging
///   a rename would leave the index holding both the old and new entries.
pub fn stage_path(repo_path: &str, file_path: &str) -> Result<(), String> {
    let host = to_host_path(repo_path);
    let repo = super::primitives::open_at(&host)
        .map_err(|e| format!("failed to open repo at {}: {}", host, e))?;
    let rel = Path::new(file_path);
    let root = repo
        .workdir()
        .ok_or_else(|| "Git repository has no working directory".to_string())?;
    let abs = root.join(rel);
    assert_inside_repo(root, rel)?;

    let mut index = repo.index().map_err(|e| e.to_string())?;
    if on_disk(&abs).is_some() {
        if kind_in_head(&repo, rel).is_none() {
            if let Some(old_path) = renamed_from(&repo, &Baseline::WorkingTree, rel)? {
                index.remove_path(&old_path).map_err(|e| {
                    format!("failed to stage deletion of {}: {}", old_path.display(), e)
                })?;
            }
        }
        index
            .add_path(rel)
            .map_err(|e| format!("failed to stage {}: {}", file_path, e))?;
    } else {
        let entries = index.len();
        index
            .remove_path(rel)
            .map_err(|e| format!("failed to stage deletion of {}: {}", file_path, e))?;
        if index.len() == entries && kind_in_head(&repo, rel).is_none() {
            return Err(format!("failed to stage {}: no such file", file_path));
        }
    }
    index
        .write()
        .map_err(|e| format!("failed to write index: {}", e))?;
    Ok(())
}

pub(super) fn renamed_from(
    repo: &git2::Repository,
    baseline: &Baseline,
    path: &Path,
) -> Result<Option<PathBuf>, String> {
    let (diff, _) =
        build_diff(repo, baseline, None, RenameDetection::Collapse).map_err(|e| e.to_string())?;
    let old_path = diff
        .deltas()
        .find(|delta| {
            delta.status() == git2::Delta::Renamed && delta.new_file().path() == Some(path)
        })
        .and_then(|delta| delta.old_file().path().map(Path::to_path_buf));
    Ok(old_path)
}

pub(super) fn in_the_way_of<'p>(root: &Path, path: &'p Path) -> Option<&'p Path> {
    path.ancestors().find(|place| {
        on_disk(&root.join(place)).is_some_and(|found| *place == path || !found.is_dir())
    })
}

fn index_with_entries_from(
    repo: &git2::Repository,
    tree: &git2::Tree<'_>,
    path: &Path,
) -> Result<git2::Index, git2::Error> {
    let mut committed = git2::Index::new_ext(repo.object_format())?;
    committed.read_tree(tree)?;
    let mut index = repo.index()?;
    index.remove_path(path)?;
    for entry in committed.iter() {
        let entry_path = tracked_path(Path::new(""), &entry.path);
        if entry_path.starts_with(path) {
            index.remove_path(&entry_path)?;
            index.add(&entry)?;
        }
    }
    Ok(index)
}

pub(super) fn check_out_path(
    repo: &git2::Repository,
    tree: &git2::Tree<'_>,
    path: &Path,
    opts: &mut git2::build::CheckoutBuilder<'_>,
) -> Result<(), String> {
    let no_common_prefix = "";
    opts.disable_pathspec_match(true)
        .update_index(false)
        .path(path)
        .and_then(|opts| opts.path(no_common_prefix))
        .map_err(|e| format!("failed to revert {}: {}", path.display(), e))?;
    repo.checkout_tree(tree.as_object(), Some(opts))
        .map_err(|e| format!("failed to revert {}: {}", path.display(), e))
}

fn check_out_from_head(
    repo: &git2::Repository,
    path: &Path,
    opts: &mut git2::build::CheckoutBuilder<'_>,
) -> Result<(), String> {
    let tree = repo
        .revparse_single("HEAD^{tree}")
        .and_then(|obj| obj.peel_to_tree())
        .map_err(|e| format!("failed to resolve HEAD tree: {}", e))?;
    check_out_path(repo, &tree, path, opts)?;
    index_with_entries_from(repo, &tree, path)
        .map_err(|e| format!("failed to unstage {}: {}", path.display(), e))?
        .write()
        .map_err(|e| format!("failed to write index: {}", e))
}

fn restore_missing(repo: &git2::Repository, root: &Path, path: &Path) -> Result<(), String> {
    if let Some(blocker) = in_the_way_of(root, path) {
        return Err(format!(
            "cannot restore {}: {} is in the way",
            path.display(),
            blocker.display()
        ));
    }
    repo.index()
        .and_then(|mut index| index.write())
        .map_err(|e| format!("failed to write index: {}", e))?;
    let mut opts = git2::build::CheckoutBuilder::new();
    opts.recreate_missing(true).refresh(false);
    check_out_from_head(repo, path, &mut opts)?;
    if on_disk(&root.join(path)).is_none() {
        return Err(format!(
            "failed to restore {}: git did not write the file",
            path.display()
        ));
    }
    Ok(())
}

/// Revert one file (by repo-relative path) to its HEAD state — the
/// destructive half of the overlay's quick actions (issue #1374).
///
/// - The file is in HEAD: its blob is checked out over the worktree copy
///   AND the index entry is reset (`git checkout HEAD -- <path>`
///   semantics via git2).
/// - The file is NOT in HEAD (added / untracked / rename target): it is
///   deleted outright, and its index entry (if any) is dropped — reverting
///   a file that never existed in HEAD means removing it.
pub fn revert_path(repo_path: &str, file_path: &str) -> Result<Option<String>, String> {
    let host = to_host_path(repo_path);
    let repo = super::primitives::open_at(&host)
        .map_err(|e| format!("failed to open repo at {}: {}", host, e))?;
    let rel = Path::new(file_path);
    let root = repo
        .workdir()
        .ok_or_else(|| "Git repository has no working directory".to_string())?;
    let abs = root.join(rel);
    assert_inside_repo(root, rel)?;

    let file = on_disk(&abs);
    let head_kind = kind_in_head(&repo, rel);

    if file.as_ref().is_some_and(|file| file.is_dir()) {
        if on_disk(&abs.join(".git")).is_some() {
            return Err(format!(
                "cannot revert {file_path}: it is a Git repository of its own, such as a \
                 submodule. Nothing was changed. Use Git in a terminal instead."
            ));
        }
        let is_empty = std::fs::read_dir(&abs).is_ok_and(|mut files| files.next().is_none());
        if head_kind.is_none() || (head_kind == Some(git2::ObjectType::Commit) && !is_empty) {
            return Err(format!(
                "cannot revert {file_path}: it is a folder, not a file"
            ));
        }
    }

    if head_kind.is_some() {
        if file.is_some_and(|file| file.file_type().is_symlink()) {
            std::fs::remove_file(&abs)
                .map_err(|e| format!("failed to replace {}: {}", file_path, e))?;
        }
        // `git checkout HEAD -- <path>`: check the HEAD blob out over the
        // worktree. `force` overwrites local edits — that's the whole point
        // of Revert, and the button is explicitly labelled destructive.
        let mut opts = git2::build::CheckoutBuilder::new();
        opts.force();
        check_out_from_head(&repo, rel, &mut opts)?;
        Ok(None)
    } else {
        let old_path = renamed_from(&repo, &Baseline::WorkingTree, rel)?;
        if let Some(old_path) = &old_path {
            restore_missing(&repo, root, old_path)?;
        }
        // Not in HEAD → added/untracked/rename-target. Reverting = remove.
        // Drop any staged entry too (a previously `git add`ed new file).
        let mut index = repo.index().map_err(|e| e.to_string())?;
        let entries = index.len();
        index
            .remove_path(rel)
            .map_err(|e| format!("failed to unstage {}: {}", file_path, e))?;
        if index.len() != entries {
            index
                .write()
                .map_err(|e| format!("failed to write index: {}", e))?;
        }
        if file.is_some() {
            std::fs::remove_file(&abs)
                .map_err(|e| format!("failed to delete {}: {}", file_path, e))?;
        }
        Ok(old_path.map(|path| path.to_string_lossy().into_owned()))
    }
}

/// Belt-and-braces: canonicalize the joined absolute path (when the file
/// actually exists on disk) and verify the result lives under the repo's
/// canonicalized root. Catches the symlink-escape case where a relative
/// clean path like `src/outside-link` points at a symlink whose target is
/// outside the worktree. Files that don't exist yet (worktree-deleted
/// tracked files, staged-add paths) skip this check — their canonicalize
/// would fail and we don't want a missing-file to break staging. The
/// structural traversal gate at the command boundary is the load-bearing
/// check; this is defense in depth.
fn assert_inside_repo(repo_root: &Path, file_path: &Path) -> Result<(), String> {
    let abs: PathBuf = repo_root.join(file_path);
    let Ok(canon_abs) = abs.canonicalize() else {
        // File missing or otherwise not canonicalizable — let the caller
        // produce the user-visible error from the operation that
        // triggered this check.
        return Ok(());
    };
    let canon_root = repo_root
        .canonicalize()
        .map_err(|e| format!("repo root canonicalize: {}", e))?;
    if !canon_abs.starts_with(&canon_root) {
        return Err(format!("path escapes repository: {}", file_path.display()));
    }
    Ok(())
}
