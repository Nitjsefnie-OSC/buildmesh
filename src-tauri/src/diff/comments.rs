use std::collections::{BTreeMap, HashSet};

use super::engine::{compute_file_diff, repo_relative_path, too_large_to_diff, CONTEXT_LINES};
use super::revert::shown_file;
use crate::db::diff_comments::{LineAnchor, StoredComment};
use crate::env::to_host_path;
use crate::git::diff::DiffPlan;
use crate::git::revert::RevertTarget;
use crate::git::state::Baseline;
use crate::models::{CommentPlacement, CommentSide, DiffComment, NewDiffComment};

#[cfg(test)]
#[path = "comments_tests.rs"]
mod tests;

const MAX_QUOTE_BYTES: usize = 16 * 1024;

fn lines_of(content: &str) -> Vec<&str> {
    content
        .split_terminator('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect()
}

fn digest(content: &str) -> String {
    use sha2::Digest;
    super::short_digest(sha2::Sha256::new_with_prefix(content))
}

fn places<'a>(lines: &'a [&str], quote: &'a [String]) -> impl Iterator<Item = usize> + 'a {
    lines
        .windows(quote.len().max(1))
        .enumerate()
        .filter(move |(_, window)| *window == quote)
        .map(|(at, _)| at)
}

fn only(mut found: impl Iterator<Item = usize>) -> Option<usize> {
    let first = found.next()?;
    found.next().is_none().then_some(first)
}

impl LineAnchor {
    pub fn at(content: &str, start_line: usize, end_line: usize) -> Option<Self> {
        let lines = lines_of(content);
        if start_line == 0 || start_line > end_line || end_line > lines.len() {
            return None;
        }
        let owned = |part: &[&str]| part.iter().map(|line| line.to_string()).collect::<Vec<_>>();
        let first = start_line - 1;
        let quote = owned(&lines[first..end_line]);
        let repeated = places(&lines, &quote).nth(1).is_some();
        Some(Self {
            start_line,
            end_line,
            before: owned(&lines[first.saturating_sub(CONTEXT_LINES)..first]),
            after: owned(&lines[end_line..(end_line + CONTEXT_LINES).min(lines.len())]),
            quote,
            repeated,
            content_hash: digest(content),
        })
    }

    pub fn find(&self, content: &str) -> Option<(usize, usize)> {
        if digest(content) == self.content_hash {
            return Some((self.start_line, self.end_line));
        }
        let lines = lines_of(content);
        let before = |at: usize| {
            let from = at.checked_sub(self.before.len());
            from.is_some_and(|from| {
                lines[from..at] == self.before[..]
                    && (self.before.len() == CONTEXT_LINES || from == 0)
            })
        };
        let after = |at: usize| {
            let from = at + self.quote.len();
            let to = from + self.after.len();
            lines.get(from..to).is_some_and(|found| {
                *found == self.after[..] && (self.after.len() == CONTEXT_LINES || to == lines.len())
            })
        };
        let whole = only(places(&lines, &self.quote).filter(|at| before(*at) && after(*at)));
        let found = whole.or_else(|| {
            let one_side = only(places(&lines, &self.quote).filter(|at| before(*at) || after(*at)));
            one_side.filter(|_| !self.repeated)
        })?;
        Some((found + 1, found + self.quote.len()))
    }
}

struct OldSide {
    content: String,
    removed: HashSet<usize>,
}

fn old_side(plan: &DiffPlan, now: Option<&str>) -> Result<Option<OldSide>, String> {
    let Some(entry) = plan.entries.iter().find(|entry| {
        !entry.binary && !entry.submodule && !matches!(entry.status.as_str(), "added" | "untracked")
    }) else {
        return Ok(None);
    };
    let old = &entry.old_content;
    let now = now
        .filter(|_| entry.status != "deleted")
        .unwrap_or_default();
    if too_large_to_diff(old.as_bytes(), now.as_bytes()) {
        return Err("this file is too large to compare".to_string());
    }
    let removed = compute_file_diff(old, now)
        .iter()
        .filter(|line| line.line_type == "remove")
        .filter_map(|line| line.old_num)
        .collect();
    Ok(Some(OldSide {
        content: old.clone(),
        removed,
    }))
}

fn location(
    side: CommentSide,
    (start, end): (usize, usize),
    removed: bool,
    placement: CommentPlacement,
) -> String {
    let lines = if start == end {
        format!("line {start}")
    } else {
        format!("lines {start}-{end}")
    };
    let version = match (side, removed) {
        (CommentSide::New, _) => "new version",
        (CommentSide::Old, true) if start == end => "removed line",
        (CommentSide::Old, true) => "removed lines",
        (CommentSide::Old, false) => "old version",
    };
    let since = if placement == CommentPlacement::Outdated {
        ", changed since this comment"
    } else {
        ""
    };
    format!("{lines} ({version}{since})")
}

fn placed<'a>(
    comment: StoredComment,
    old: impl FnOnce() -> &'a Result<Option<OldSide>, String>,
    now: &Result<Option<String>, String>,
) -> DiffComment {
    let anchor = comment.anchor;
    let mut removed = false;
    let found = match comment.side {
        CommentSide::New => match now {
            Ok(now) => Ok(now.as_deref().and_then(|now| anchor.find(now))),
            Err(_) => Err(()),
        },
        CommentSide::Old => old().as_ref().map_err(|_| ()).map(|old| {
            let old = old.as_ref()?;
            let (start, end) = anchor.find(&old.content)?;
            removed = (start..=end).all(|line| old.removed.contains(&line));
            old.removed.contains(&start).then_some((start, end))
        }),
    };
    let placement = match found {
        Ok(Some(_)) => CommentPlacement::Found,
        Ok(None) => CommentPlacement::Outdated,
        Err(()) => CommentPlacement::Unknown,
    };
    let lines = found
        .ok()
        .flatten()
        .unwrap_or((anchor.start_line, anchor.end_line));
    DiffComment {
        id: comment.id,
        path: comment.path,
        side: comment.side,
        start_line: lines.0,
        end_line: lines.1,
        quote: anchor.quote,
        body: comment.body,
        state: comment.state,
        placement,
        location: location(comment.side, lines, removed, placement),
    }
}

pub fn place_comments(
    repo_path: &str,
    base_ref: &str,
    comments: Vec<StoredComment>,
) -> Vec<DiffComment> {
    let baseline = Baseline::BaseRef(base_ref.to_string());
    let target = RevertTarget::open(repo_path, baseline.clone());
    let mut by_path: BTreeMap<String, Vec<StoredComment>> = BTreeMap::new();
    for comment in comments {
        by_path
            .entry(comment.path.clone())
            .or_default()
            .push(comment);
    }
    let mut shown = Vec::new();
    for (path, comments) in by_path {
        let now = target.as_ref().map_err(String::clone).and_then(|target| {
            let content = target.content(&path)?;
            Ok(content.map(|now| String::from_utf8_lossy(&now.bytes).into_owned()))
        });
        let read_old = || {
            let now = now.as_ref().map_err(String::clone)?;
            let plan =
                crate::git::diff::diff_plan(&to_host_path(repo_path), &baseline, Some(&path))
                    .map_err(|error| error.to_string())?;
            old_side(&plan, now.as_deref())
        };
        let known = std::cell::OnceCell::new();
        let old = || known.get_or_init(read_old);
        shown.extend(
            comments
                .into_iter()
                .map(|comment| placed(comment, old, &now)),
        );
    }
    shown.sort_by(|a, b| (&a.path, a.start_line, a.id).cmp(&(&b.path, b.start_line, b.id)));
    shown
}

pub fn anchor_comment(
    repo_path: &str,
    base_ref: &str,
    comment: &NewDiffComment,
) -> Result<LineAnchor, String> {
    let path = repo_relative_path(&comment.path).ok_or("invalid path")?;
    let baseline = Baseline::BaseRef(base_ref.to_string());
    let shown = shown_file(repo_path, baseline, path, &comment.content_id)?.ok_or(
        "this file has changed since you opened the diff, so the comment was not saved. \
         Check the lines in the new diff, then save again.",
    )?;
    let now = shown
        .now
        .map(|now| String::from_utf8_lossy(&now.bytes).into_owned());
    let (start, end) = (comment.start_line, comment.end_line);
    let anchor = match comment.side {
        CommentSide::New => now.and_then(|now| LineAnchor::at(&now, start, end)),
        CommentSide::Old => old_side(&shown.plan, now.as_deref())?
            .filter(|old| old.removed.contains(&start))
            .and_then(|old| LineAnchor::at(&old.content, start, end)),
    };
    let anchor = anchor.ok_or("these lines are not in the diff")?;
    let quoted: usize = anchor.quote.iter().map(String::len).sum();
    if quoted > MAX_QUOTE_BYTES {
        return Err("these lines are too long to quote. Select fewer lines.".to_string());
    }
    Ok(anchor)
}

pub fn review_prompt(note: &str, comments: &[DiffComment]) -> String {
    let count = comments.len();
    let noun = if count == 1 { "comment" } else { "comments" };
    let mut prompt = format!("Review of your changes: {count} {noun}.");
    if !note.trim().is_empty() {
        prompt.push_str(&format!("\n\n{}", note.trim()));
    }
    for (index, comment) in comments.iter().enumerate() {
        let path = comment.path.replace(char::is_control, "?");
        prompt.push_str(&format!("\n\n{}. {path}, {}", index + 1, comment.location));
        for line in &comment.quote {
            prompt.push_str(&format!("\n   > {line}"));
        }
        for line in comment.body.trim().lines() {
            prompt.push_str(&format!("\n   {line}"));
        }
    }
    prompt.retain(|c| matches!(c, '\n' | '\t') || !c.is_control());
    prompt
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
}
