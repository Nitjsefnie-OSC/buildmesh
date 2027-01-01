use std::borrow::Cow;

use super::engine::{
    compute_file_diff, group_into_hunks, repo_relative_path, shown_content_id, too_large_to_diff,
    CONTEXT_LINES,
};
use crate::env::to_host_path;
use crate::git::diff::DiffPlan;
use crate::git::revert::{PathContent, RevertTarget};
use crate::git::state::Baseline;
use crate::models::{HunkRange, NodeRevert, RevertedPath};

#[cfg(test)]
#[path = "revert_tests.rs"]
mod tests;

const FILE_CHANGED: &str =
    "this file has changed since you opened the diff, so nothing was reverted.";

pub fn revert_change(
    repo_path: &str,
    baseline: Baseline,
    path: &str,
    content_id: &str,
    hunk: Option<HunkRange>,
) -> Result<NodeRevert, String> {
    let path = repo_relative_path(path).ok_or("invalid path")?;
    let Shown { plan, target, now } =
        shown_file(repo_path, baseline, path, content_id)?.ok_or(FILE_CHANGED)?;
    match hunk {
        Some(hunk) => revert_hunk(&target, &plan, path, now.as_ref(), hunk),
        None => target.restore(path, now.as_ref()),
    }
}

pub(super) struct Shown {
    pub plan: DiffPlan,
    pub target: RevertTarget,
    pub now: Option<PathContent>,
}

pub(super) fn shown_file(
    repo_path: &str,
    baseline: Baseline,
    path: &str,
    content_id: &str,
) -> Result<Option<Shown>, String> {
    let plan = crate::git::diff::diff_plan(&to_host_path(repo_path), &baseline, Some(path))
        .map_err(|e| e.to_string())?;
    let target = RevertTarget::open(repo_path, baseline)?;
    let now = target.content(path)?;
    let shown_bytes = now.as_ref().map(|content| {
        if content.symlink {
            Cow::Owned(
                String::from_utf8_lossy(&content.bytes)
                    .into_owned()
                    .into_bytes(),
            )
        } else {
            Cow::Borrowed(content.bytes.as_slice())
        }
    });
    let shown = shown_content_id(&plan, shown_bytes.as_deref());
    Ok((shown.as_deref() == Some(content_id)).then_some(Shown { plan, target, now }))
}

fn revert_hunk(
    target: &RevertTarget,
    plan: &DiffPlan,
    path: &str,
    now: Option<&PathContent>,
    hunk: HunkRange,
) -> Result<NodeRevert, String> {
    let whole_file_only = || format!("cannot revert one hunk of {path}: only the whole file");
    let ([entry], Some(now)) = (plan.entries.as_slice(), now) else {
        return Err(whole_file_only());
    };
    let is_text = !entry.binary && !entry.submodule && !entry.symlink && !now.bytes.contains(&0);
    if entry.status != "modified" || now.symlink || !is_text {
        return Err(whole_file_only());
    }
    target.refuse_filtered(path)?;
    let base = target.blob(&entry.old_id)?;
    let head = target.head_content(path);
    if [Some(&base), head.as_ref()]
        .into_iter()
        .flatten()
        .any(|old| too_large_to_diff(old, &now.bytes))
    {
        return Err(whole_file_only());
    }
    let (bytes, lines) = without_hunk(&base, &now.bytes, hunk).ok_or(FILE_CHANGED)?;
    let was_committed = head.is_some_and(|head| differs_within(&head, &bytes, lines));
    let file = target.replace(path, now, bytes)?;
    Ok(NodeRevert {
        files: vec![file],
        was_committed,
    })
}

fn without_hunk(
    old: &[u8],
    new: &[u8],
    wanted: HunkRange,
) -> Option<(Vec<u8>, std::ops::Range<usize>)> {
    let lines = compute_file_diff(&String::from_utf8_lossy(old), &String::from_utf8_lossy(new));
    let hunk = group_into_hunks(&lines, CONTEXT_LINES)
        .into_iter()
        .find(|hunk| HunkRange::of(hunk) == wanted)?;
    let old_lines: Vec<&[u8]> = old.split_inclusive(|byte| *byte == b'\n').collect();
    let new_lines: Vec<&[u8]> = new.split_inclusive(|byte| *byte == b'\n').collect();
    let start = wanted.new_start.saturating_sub(1);
    let kept = hunk
        .iter()
        .filter_map(|line| match (line.old_num, line.new_num) {
            (Some(_), Some(number)) => new_lines.get(number - 1),
            (Some(number), None) => old_lines.get(number - 1),
            _ => None,
        });
    let result: Vec<&[u8]> = new_lines[..start]
        .iter()
        .chain(kept)
        .chain(&new_lines[start + wanted.new_lines..])
        .copied()
        .collect();
    Some((result.concat(), start..start + wanted.old_lines))
}

fn differs_within(head: &[u8], now: &[u8], lines: std::ops::Range<usize>) -> bool {
    let mut at = 0;
    compute_file_diff(
        &String::from_utf8_lossy(head),
        &String::from_utf8_lossy(now),
    )
    .iter()
    .any(|line| {
        let here = at;
        at += usize::from(line.new_num.is_some());
        match line.line_type.as_str() {
            "add" => lines.contains(&here),
            "remove" => (lines.start..=lines.end).contains(&here),
            _ => false,
        }
    })
}

pub fn revert_node_change(
    node_id: i64,
    path: &str,
    content_id: &str,
    hunk: Option<HunkRange>,
) -> Result<NodeRevert, String> {
    let node = revertible_node(node_id)?;
    let baseline = Baseline::BaseRef(node.base_ref);
    revert_change(&node.repo_path, baseline, path, content_id, hunk)
}

pub fn undo_node_revert(node_id: i64, files: &[RevertedPath]) -> Result<(), String> {
    let node = revertible_node(node_id)?;
    RevertTarget::open(&node.repo_path, Baseline::BaseRef(node.base_ref))?.undo(files)
}

fn revertible_node(node_id: i64) -> Result<super::baseline::NodeBaseline, String> {
    let node = crate::db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
    if crate::env::node_worktree_path(&node).is_none() {
        return Err("only the changes of a node with its own worktree can be reverted".to_string());
    }
    if node.provider != "terminal" && node.status.is_mid_turn() {
        return Err(format!(
            "{} is in the middle of a turn. Wait until it has finished.",
            node.name
        ));
    }
    Ok(super::baseline::node_baseline(&node))
}
