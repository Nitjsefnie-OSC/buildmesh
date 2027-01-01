//! The diff commands — thin adapters over the [`crate::diff`] module.
//!
//! The engine this file used to own (the line diff, the hunk grouping, the
//! syntect highlighting and the cancellation registry) moved into
//! [`crate::diff`] (issue #2527). What is left is the adapter the module map
//! asks for: validate, call one `diff::` or `git::` function, map the error
//! to `String`. There is no `syntect` import, no `difference_rs` import, no
//! `DIFF_NODE_CANCEL` and no `resolve_base_tree` under `commands/`.
//!
//! The git2 side of the diff lives in [`crate::git::diff`] and
//! [`crate::git::state`]: this module asks for a baseline and gets plain
//! data back.

use crate::agent::process::InputOutcome;
use crate::commands::git::{reject_traversal, ChangedFileList, GitStatus, GitSummary};
use crate::models::{
    DiffComment, DiffCounts, DiffResult, HunkRange, MeshOverlapReport, NewDiffComment, NodeRevert,
    OverlapPairConflict, RevertedPath,
};
use crate::services::diff_review;
use tauri::{command, AppHandle};

/// Diff two files on disk.
// Offloaded via `run_blocking` (issue #762 convention): file reads + the
// line diff + the per-line syntect pass per hunk are CPU/IO work that
// would otherwise park a Tauri async worker.
#[command]
pub async fn diff_files(
    old_path: String,
    new_path: String,
    include_large_files: Option<bool>,
) -> Result<DiffResult, String> {
    let include_large = include_large_files.unwrap_or(false);
    crate::commands::run_blocking("diff_files", move || {
        crate::diff::diff_files(&old_path, &new_path, include_large)
            .map_err(|error| error.to_string())
    })
    .await
}

/// Diff a single file against HEAD.
// Offloaded via `run_blocking`: repo open + tree lookup + highlighting.
#[command]
pub async fn diff_file_against_head(
    session_path: String,
    file_path: String,
    include_large_files: Option<bool>,
) -> Result<DiffResult, String> {
    let include_large = include_large_files.unwrap_or(false);
    crate::commands::run_blocking("diff_file_against_head", move || {
        crate::diff::file_against_head(&session_path, &file_path, include_large)
            .map_err(|error| error.to_string())
    })
    .await
}

/// Diff every file an Agent Node changed since it branched (ADR 0005). One call
/// returns the whole change set the review panel renders as a stacked view.
// Offloaded via `run_blocking`: the walk reads the whole working directory
// with libgit2, reads every changed file, and runs a per-line syntect pass
// per hunk — seconds of CPU on a busy worktree. The review panel
// re-fetches it on every `git-changed` event while an agent edits, so an
// inline body is the single biggest pool-parker in the app (the #761/#762
// starvation class: UI alive, keystrokes and probes frozen).
//
// Issue #1181: a fresh arrival flips the prior in-flight flag so the
// stale task exits at its next per-delta / per-hunk poll. This bounds
// pool pressure to one task per `node_id` regardless of the frontend's
// fetch rate.
#[command]
pub async fn diff_node_against_base(node_id: i64) -> Result<DiffResult, String> {
    crate::commands::run_blocking("diff_node_against_base", move || {
        crate::diff::node_change_set(node_id)
            .map(|files| DiffResult { files })
            .map_err(|error| error.to_string())
    })
    .await
}

/// Diff a single file of an Agent Node against its merge-base — the per-file
/// entry point the mobile changes view taps into.
// Offloaded via `run_blocking` — same rationale as `diff_node_against_base`.
//
// Issue #1181: same per-node cancel plumbing as `diff_node_against_base`.
// Rapid file-switching in `CenterDiffOverlay` would otherwise pile up
// per-file `run_blocking` tasks for the same `node_id`; a fresh tap
// flips the prior flag so the stale task exits at its next poll.
#[command]
pub async fn diff_node_file_against_base(
    node_id: i64,
    file_path: String,
    include_large_files: Option<bool>,
) -> Result<DiffResult, String> {
    let include_large = include_large_files.unwrap_or(false);
    crate::commands::run_blocking("diff_node_file_against_base", move || {
        crate::diff::node_file_change_set(node_id, &file_path, include_large)
            .map(|files| DiffResult { files })
            .map_err(|error| error.to_string())
    })
    .await
}

#[command]
pub async fn diff_content_ids(
    node_id: Option<i64>,
    session_path: String,
    file_paths: Vec<String>,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    crate::commands::run_blocking("diff_content_ids", move || {
        crate::diff::content_ids(node_id, &session_path, &file_paths)
            .map_err(|error| error.to_string())
    })
    .await
}

#[command]
pub async fn revert_node_change(
    node_id: i64,
    file_path: String,
    content_id: String,
    hunk: Option<HunkRange>,
) -> Result<NodeRevert, String> {
    crate::commands::run_blocking("revert_node_change", move || {
        reject_traversal(&file_path)?;
        crate::diff::revert::revert_node_change(node_id, &file_path, &content_id, hunk)
    })
    .await
}

#[command]
pub async fn undo_node_revert(node_id: i64, files: Vec<RevertedPath>) -> Result<(), String> {
    crate::commands::run_blocking("undo_node_revert", move || {
        for file in &files {
            reject_traversal(&file.path)?;
        }
        crate::diff::revert::undo_node_revert(node_id, &files)
    })
    .await
}

#[command]
pub async fn list_diff_comments(node_id: i64) -> Result<Vec<DiffComment>, String> {
    crate::commands::run_blocking("list_diff_comments", move || diff_review::list(node_id)).await
}

#[command]
pub async fn add_diff_comment(node_id: i64, comment: NewDiffComment) -> Result<(), String> {
    crate::commands::run_blocking("add_diff_comment", move || {
        reject_traversal(&comment.path)?;
        diff_review::add(node_id, &comment)
    })
    .await
}

#[command]
pub async fn reply_to_diff_comment(id: i64, body: String) -> Result<(), String> {
    crate::commands::run_blocking("reply_to_diff_comment", move || {
        diff_review::reply(id, &body)
    })
    .await
}

#[command]
pub async fn edit_diff_comment(id: i64, body: String) -> Result<(), String> {
    crate::commands::run_blocking("edit_diff_comment", move || diff_review::edit(id, &body)).await
}

#[command]
pub async fn delete_diff_comment(id: i64) -> Result<(), String> {
    crate::commands::run_blocking("delete_diff_comment", move || diff_review::delete(id)).await
}

#[command]
pub async fn resolve_diff_comment(id: i64, resolved: bool) -> Result<(), String> {
    crate::commands::run_blocking("resolve_diff_comment", move || {
        diff_review::resolve(id, resolved)
    })
    .await
}

#[command]
pub async fn send_diff_review(
    app: AppHandle,
    node_id: i64,
    note: String,
    comment_ids: Vec<i64>,
) -> Result<InputOutcome, String> {
    let drafts = crate::commands::run_blocking("diff_review_drafts", move || {
        diff_review::drafts_to_send(node_id, &comment_ids)
    })
    .await?;
    crate::commands::run_blocking("send_diff_review", move || {
        let sink = crate::agent::session_lifecycle::AppSessionLifecycleSink { app: &app };
        let registry = &crate::agent::process::PROCESS_REGISTRY;
        diff_review::send(registry, &sink, node_id, &note, &drafts)
    })
    .await
}

/// The total added/removed lines in an Agent Node's change set.
///
/// The turn-finished banner's read (issue #2726): same merge-base baseline,
/// file walk, binary classification and line counts as
/// `diff_node_against_base`, without constructing hunks or running syntect.
// Offloaded via `run_blocking` — the walk still reads repository content.
// Issue #1181: same per-node cancel plumbing; the banner's AbortSignal drops
// a stale local result, and a fresh request for the node stops a prior walk.
#[command]
pub async fn diff_node_counts_against_base(node_id: i64) -> Result<DiffCounts, String> {
    crate::commands::run_blocking("diff_node_counts_against_base", move || {
        crate::diff::node_change_counts(node_id).map_err(|error| error.to_string())
    })
    .await
}

/// List the files an Agent Node changed since it branched (ADR 0005) — the
/// tree the mobile Changes view renders. Base_ref-relative so it agrees with
/// the per-file diff endpoint; committed *and* uncommitted work both show.
// Offloaded via `run_blocking` — same libgit2/pool rationale as
// `diff_node_against_base`.
#[command]
pub async fn node_changed_files(node_id: i64) -> Result<ChangedFileList, String> {
    crate::commands::run_blocking("node_changed_files", move || {
        node_changed_files_blocking(node_id)
    })
    .await
}

pub(crate) fn node_changed_files_blocking(node_id: i64) -> Result<ChangedFileList, String> {
    let list = crate::diff::node_changed_files(node_id).map_err(|error| error.to_string())?;
    let review = crate::git::review::summarize_changed_files(
        list.files
            .iter()
            .map(|file| (file.path.as_str(), file.additions, file.deletions)),
    );
    Ok(ChangedFileList {
        files: list
            .files
            .into_iter()
            .map(|file| {
                let group = crate::git::review::classify_path(&file.path);
                GitStatus {
                    project_path: None,
                    path: file.path,
                    status: file.status,
                    additions: file.additions,
                    deletions: file.deletions,
                    binary: file.binary.then_some(true),
                    symlink: file.symlink.then_some(true),
                    review_group: Some(group),
                    review_reason: Some(group.reason().to_string()),
                }
            })
            .collect(),
        total: list.total,
        summary: list.summary.into(),
        review: Some(review),
    })
}

/// The `{total, added, modified, deleted}` header for the mobile Changes view,
/// folded from the same since-branch list as [`node_changed_files`] so the
/// header and the tree can never disagree.
// Offloaded via `run_blocking` — same rationale as `node_changed_files`.
#[command]
pub async fn node_changed_summary(node_id: i64) -> Result<GitSummary, String> {
    crate::commands::run_blocking("node_changed_summary", move || {
        node_changed_summary_blocking(node_id)
    })
    .await
}

pub(crate) fn node_changed_summary_blocking(node_id: i64) -> Result<GitSummary, String> {
    crate::diff::node_changed_summary(node_id)
        .map(|summary| GitSummary {
            total: summary.total,
            added: summary.added,
            modified: summary.modified,
            deleted: summary.deleted,
        })
        .map_err(|error| error.to_string())
}

#[command]
pub async fn get_mesh_overlap_report(mesh_id: i64) -> Result<MeshOverlapReport, String> {
    crate::commands::run_blocking("get_mesh_overlap_report", move || {
        crate::services::mesh_overlap::report_for_mesh(mesh_id)
    })
    .await
}

#[command]
pub async fn get_mesh_overlap_pair_conflict(
    mesh_id: i64,
    node_a_id: i64,
    node_b_id: i64,
) -> Result<OverlapPairConflict, String> {
    crate::commands::run_blocking("get_mesh_overlap_pair_conflict", move || {
        crate::services::mesh_overlap::pair_conflict_for_mesh(mesh_id, node_a_id, node_b_id)
    })
    .await
}
