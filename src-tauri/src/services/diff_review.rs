use crate::agent::process::{send_prompt_to_agent, AgentProcessRegistry, InputOutcome};
use crate::agent::session_lifecycle::{LifecycleKind, SessionLifecycleSink};
use crate::db::{self, diff_comments as rows};
use crate::diff::baseline::node_baseline;
use crate::diff::comments::{anchor_comment, place_comments, review_prompt};
use crate::models::{
    AgentNode, CommentPlacement, CommentState, DiffComment, NewDiffComment, SessionStatus,
};

#[cfg(test)]
#[path = "diff_review_tests.rs"]
mod tests;

const NO_LONGER_A_DRAFT: &str = "this comment is no longer a draft";

fn node(node_id: i64) -> Result<AgentNode, String> {
    db::get_agent_node_by_id(node_id).map_err(|error| error.to_string())
}

fn written(body: &str) -> Result<&str, String> {
    let body = body.trim();
    if body.is_empty() {
        return Err("write a comment first".to_string());
    }
    Ok(body)
}

fn applied(changed: rusqlite::Result<bool>, refusal: &str) -> Result<(), String> {
    match changed {
        Ok(true) => Ok(()),
        Ok(false) => Err(refusal.to_string()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn list(node_id: i64) -> Result<Vec<DiffComment>, String> {
    let stored = rows::list_diff_comments(node_id).map_err(|error| error.to_string())?;
    if stored.is_empty() {
        return Ok(Vec::new());
    }
    let baseline = node_baseline(&node(node_id)?);
    Ok(place_comments(
        &baseline.repo_path,
        &baseline.base_ref,
        stored,
    ))
}

pub fn add(node_id: i64, comment: &NewDiffComment) -> Result<(), String> {
    let body = written(&comment.body)?;
    let baseline = node_baseline(&node(node_id)?);
    let anchor = anchor_comment(&baseline.repo_path, &baseline.base_ref, comment)?;
    rows::insert_diff_comment(node_id, &comment.path, comment.side, &anchor, body)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

pub fn reply(id: i64, body: &str) -> Result<(), String> {
    let added = rows::reply_to_diff_comment(id, written(body)?);
    applied(added, "this comment was not sent yet")
}

pub fn edit(id: i64, body: &str) -> Result<(), String> {
    applied(
        rows::edit_diff_comment(id, written(body)?),
        NO_LONGER_A_DRAFT,
    )
}

pub fn delete(id: i64) -> Result<(), String> {
    applied(rows::delete_diff_comment(id), NO_LONGER_A_DRAFT)
}

pub fn resolve(id: i64, resolved: bool) -> Result<(), String> {
    let (from, to) = if resolved {
        (CommentState::Sent, CommentState::Resolved)
    } else {
        (CommentState::Resolved, CommentState::Sent)
    };
    let moved = rows::move_diff_comments(&[id], from, to).map(|changed| changed > 0);
    applied(moved, "this comment has changed. Look at it again")
}

fn refusal(node: &AgentNode) -> Option<String> {
    let adapter = crate::agent::provider::resolve_node_provider(node).adapter();
    let descriptor = adapter.descriptor();
    if descriptor.is_plain_terminal {
        return Some("a plain terminal has no agent to send a review to".to_string());
    }
    if descriptor.person_submits_prompts {
        let label = adapter.ui().label;
        return Some(crate::agent::prompt_delivery::person_submits_prompts(
            &label,
        ));
    }
    let busy = match (node.status, node.waiting_on()) {
        (SessionStatus::Running | SessionStatus::Pending | SessionStatus::Spawning, _) => {
            "is in the middle of a turn"
        }
        (_, Some(LifecycleKind::PermissionRequested)) => "is waiting on a permission request",
        (_, Some(LifecycleKind::QuestionRequested)) => "is waiting for an answer to its question",
        _ => return None,
    };
    Some(format!("{} {busy}, so nothing was sent.", node.name))
}

pub fn send(
    registry: &AgentProcessRegistry,
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    note: &str,
    ids: &[i64],
) -> Result<InputOutcome, String> {
    if let Some(reason) = refusal(&node(node_id)?) {
        return Err(reason);
    }
    let drafts: Vec<DiffComment> = list(node_id)?
        .into_iter()
        .filter(|comment| comment.state == CommentState::Draft && ids.contains(&comment.id))
        .collect();
    if drafts.is_empty() {
        return Err("there is no draft comment to send".to_string());
    }
    if let Some(unread) = drafts
        .iter()
        .find(|comment| comment.placement == CommentPlacement::Unknown)
    {
        return Err(format!(
            "{} could not be read, so nothing was sent.",
            unread.path
        ));
    }
    let outcome = send_prompt_to_agent(registry, sink, node_id, &review_prompt(note, &drafts))?;
    if outcome.is_accepted() && outcome.activity.submitted {
        let sent: Vec<i64> = drafts.iter().map(|comment| comment.id).collect();
        rows::move_diff_comments(&sent, CommentState::Draft, CommentState::Sent).map_err(
            |error| {
                format!("The review was sent, but its comments are still marked as drafts: {error}")
            },
        )?;
    }
    Ok(outcome)
}
