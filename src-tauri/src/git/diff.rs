//! The baseline-relative diff walk (issue #2526).
//!
//! One place that knows how a *baseline* becomes a *tree*, how a tree becomes
//! a diff, and what a delta means. Callers that used to open a
//! `git2::Repository` themselves and re-derive the merge-base rule now say
//! which baseline they mean and get plain data back.
//!
//! The baseline rule is unchanged from ADR 0005: a base ref is resolved to the
//! **merge-base** of HEAD and the ref, so the diff shows everything the agent
//! changed since branching — committed *and* uncommitted.

use std::path::PathBuf;

use git2::{Diff, DiffFindOptions, Repository, Tree};

use super::state::{Baseline, GitQueryError};

#[cfg(test)]
#[path = "diff_tests.rs"]
mod tests;

/// One changed file in a diff, with the baseline side of its content.
pub struct DiffEntry {
    /// The repository-relative path of the file, as the delta names it.
    pub path: String,
    /// The previous path, for a rename.
    pub old_path: Option<String>,
    /// `added`, `deleted`, `renamed`, `untracked` or `modified`.
    pub status: String,
    /// The object the file had at the baseline, all zeros for a new file.
    pub old_id: String,
    /// The file mode of the new side, zero for a deleted file.
    pub new_mode: i32,
    /// The file's content at the baseline. Empty for an added or untracked file.
    pub old_content: String,
    pub new_content: Option<String>,
    /// libgit2's own binary verdict for either side of the delta.
    pub binary: bool,
    pub symlink: bool,
    pub submodule: bool,
}

/// A resolved diff: the entries plus the working-tree root they are relative
/// to.
pub struct DiffPlan {
    /// The working-tree root of the repository.
    pub root: PathBuf,
    /// The changed files, in the order the diff reported them.
    pub entries: Vec<DiffEntry>,
}

/// The tree a baseline resolves to, or `None` when there is nothing to diff
/// against yet — a repository with no commits, or an unresolvable base ref.
///
/// `None` means "diff against the empty tree", which is how a brand-new
/// repository's files all read as additions.
pub(crate) fn baseline_tree<'r>(repo: &'r Repository, baseline: &Baseline) -> Option<Tree<'r>> {
    match baseline {
        // The working-tree baseline is HEAD itself. A repository with no
        // commits has an unborn HEAD, and there is no tree to compare
        // against — the empty tree is the only honest baseline.
        Baseline::WorkingTree => repo.head().ok().and_then(|head| head.peel_to_tree().ok()),
        Baseline::BaseRef(base_ref) => resolve_base_tree(repo, base_ref),
    }
}

/// The merge-base of HEAD and `base_ref`, as a tree.
///
/// ADR 0005: the base ref resolves to the merge-base of HEAD and the ref, so
/// the diff covers everything the agent changed since branching — committed
/// *and* uncommitted. The fallback chain is merge-base → the `base_ref`
/// commit (unrelated histories) → `HEAD` (no resolvable base) → `None`, i.e.
/// the empty tree (a repo with no commits, where everything in the working
/// dir reads as an addition).
pub(crate) fn resolve_base_tree<'r>(repo: &'r Repository, base_ref: &str) -> Option<Tree<'r>> {
    let head_commit = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let base_commit = repo
        .revparse_single(base_ref)
        .ok()
        .and_then(|obj| obj.peel_to_commit().ok());

    match (head_commit, base_commit) {
        (Some(head), Some(base)) => {
            if let Ok(mb) = repo.merge_base(head.id(), base.id()) {
                if let Some(tree) = repo.find_commit(mb).ok().and_then(|c| c.tree().ok()) {
                    return Some(tree);
                }
            }
            base.tree().ok()
        }
        (Some(head), None) => head.tree().ok(),
        (None, Some(base)) => base.tree().ok(),
        (None, None) => None,
    }
}

/// Whether a diff collapses a moved file into one rename entry.
///
/// The two changed-file readers disagree here, and the disagreement is
/// deliberate — it predates this module:
///
/// - The **status** reader ([`crate::git::state`]) reports a moved file as
///   the delete and the add the index actually holds, so a staged rename
///   reads as "deleted" plus "added" and each side carries its own line
///   counts.
/// - The **change-set** reader collapses the pair into one "renamed" entry,
///   because the review panel shows a move as a move.
///
/// The line counts themselves come from one implementation either way
/// ([`crate::git::status_stats::delta_counts`]); only the grouping differs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenameDetection {
    /// Collapse a delete+add of the same content into one rename entry.
    Collapse,
    /// Report a moved file as a delete plus an add.
    Separate,
}

/// Build the diff for a baseline.
///
/// `only` restricts the diff to one repository-relative path.
pub(crate) fn build_diff<'r>(
    repo: &'r Repository,
    baseline: &Baseline,
    only: Option<&str>,
    renames: RenameDetection,
) -> Result<(Diff<'r>, Option<Tree<'r>>), GitQueryError> {
    let base_tree = baseline_tree(repo, baseline);
    let diff = diff_from_tree(repo, base_tree.as_ref(), only, renames)?;
    Ok((diff, base_tree))
}

fn diff_from_tree<'r>(
    repo: &'r Repository,
    base_tree: Option<&Tree<'r>>,
    only: Option<&str>,
    renames: RenameDetection,
) -> Result<Diff<'r>, GitQueryError> {
    let mut opts = super::status_stats::diff_options();
    if let Some(path) = only {
        opts.pathspec(path)
            .map_err(GitQueryError::Read)?
            .disable_pathspec_match(true);
    }
    let mut diff = repo
        .diff_tree_to_workdir_with_index(base_tree, Some(&mut opts))
        .map_err(GitQueryError::Read)?;
    if renames == RenameDetection::Collapse {
        let mut find = DiffFindOptions::new();
        find.renames(true);
        // A failure here only costs rename detection, not the diff itself.
        let _ = diff.find_similar(Some(&mut find));
    }
    Ok(diff)
}

/// The change kind of a delta, in Buildmesh's vocabulary.
pub(crate) fn delta_status_str(status: git2::Delta) -> &'static str {
    match status {
        git2::Delta::Added => "added",
        git2::Delta::Deleted => "deleted",
        git2::Delta::Renamed | git2::Delta::Copied => "renamed",
        git2::Delta::Untracked => "untracked",
        _ => "modified",
    }
}

fn delta_mode(delta: &git2::DiffDelta<'_>) -> git2::FileMode {
    let side = if delta.status() == git2::Delta::Deleted {
        delta.old_file()
    } else {
        delta.new_file()
    };
    side.mode()
}

pub(crate) fn delta_is_symlink(delta: &git2::DiffDelta<'_>) -> bool {
    delta_mode(delta) == git2::FileMode::Link
}

fn patch_sides(diff: &Diff<'_>, idx: usize) -> (String, String) {
    let (mut old, mut new) = (String::new(), String::new());
    if let Ok(Some(patch)) = git2::Patch::from_diff(diff, idx) {
        for hunk in 0..patch.num_hunks() {
            for line in 0..patch.num_lines_in_hunk(hunk).unwrap_or_default() {
                let Ok(line) = patch.line_in_hunk(hunk, line) else {
                    continue;
                };
                let side = match line.origin() {
                    '-' => &mut old,
                    '+' => &mut new,
                    _ => continue,
                };
                side.push_str(&String::from_utf8_lossy(line.content()));
            }
        }
    }
    (old, new)
}

pub(crate) fn tree_blob_string(repo: &Repository, tree: Option<&Tree<'_>>, path: &str) -> String {
    let Some(tree) = tree else {
        return String::new();
    };
    let entry = match tree.get_path(std::path::Path::new(path)) {
        Ok(entry) => entry,
        Err(_) => return String::new(),
    };
    let blob = match repo.find_blob(entry.id()) {
        Ok(blob) => blob,
        Err(_) => return String::new(),
    };
    String::from_utf8_lossy(blob.content()).into_owned()
}

/// Resolve a baseline into the changed files it describes.
pub fn diff_plan(
    host_path: &str,
    baseline: &Baseline,
    only: Option<&str>,
) -> Result<DiffPlan, GitQueryError> {
    let repo = super::primitives::open_at(host_path)?;
    let root = repo
        .workdir()
        .ok_or(GitQueryError::NoWorkingDirectory)?
        .to_path_buf();
    let (diff, base_tree) = build_diff(&repo, baseline, only, RenameDetection::Collapse)?;
    let entries = plan_entries(&repo, &diff, base_tree.as_ref());
    Ok(DiffPlan { root, entries })
}

/// The plan of each of `paths` alone, as [`diff_plan`] gives it for that path,
/// with the repository opened and the baseline resolved once.
pub fn diff_plans_for_paths(
    host_path: &str,
    baseline: &Baseline,
    paths: &[&str],
) -> Result<Vec<DiffPlan>, GitQueryError> {
    let repo = super::primitives::open_at(host_path)?;
    let root = repo
        .workdir()
        .ok_or(GitQueryError::NoWorkingDirectory)?
        .to_path_buf();
    let base_tree = baseline_tree(&repo, baseline);
    paths
        .iter()
        .map(|path| {
            let diff = diff_from_tree(
                &repo,
                base_tree.as_ref(),
                Some(path),
                RenameDetection::Collapse,
            )?;
            Ok(DiffPlan {
                root: root.clone(),
                entries: plan_entries(&repo, &diff, base_tree.as_ref()),
            })
        })
        .collect()
}

fn plan_entries(
    repo: &Repository,
    diff: &Diff<'_>,
    base_tree: Option<&Tree<'_>>,
) -> Vec<DiffEntry> {
    let mut entries = Vec::new();
    for idx in 0..diff.deltas().len() {
        let Some(delta) = diff.get_delta(idx) else {
            continue;
        };
        let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) else {
            continue;
        };
        let rel = path.to_string_lossy().into_owned();
        let status = delta_status_str(delta.status());
        let old_path = if status == "renamed" {
            delta
                .old_file()
                .path()
                .map(|old| old.to_string_lossy().into_owned())
        } else {
            None
        };
        let submodule = delta_mode(&delta) == git2::FileMode::Commit;
        let (old_content, new_content) = if submodule {
            let (old, new) = patch_sides(diff, idx);
            (old, Some(new))
        } else if matches!(status, "added" | "untracked") {
            (String::new(), None)
        } else {
            let path = old_path.as_deref().unwrap_or(&rel);
            (tree_blob_string(repo, base_tree, path), None)
        };
        entries.push(DiffEntry {
            path: rel,
            old_path,
            status: status.to_string(),
            old_id: delta.old_file().id().to_string(),
            new_mode: delta.new_file().mode().into(),
            old_content,
            new_content,
            binary: delta.new_file().is_binary() || delta.old_file().is_binary(),
            symlink: delta_is_symlink(&delta),
            submodule,
        });
    }
    entries
}
