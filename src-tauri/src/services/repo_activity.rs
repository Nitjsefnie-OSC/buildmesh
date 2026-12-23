use std::collections::{HashMap, HashSet};

use tauri::AppHandle;

use crate::db;
use crate::env::worktree_segment;
use crate::models::{
    AgentNode, RelayCategory, RelayIssue, RelayMessage, RoomEvent, RoomMessage, RoomMessageKind,
    RoomPullRequest, RoomPullRequestState, SessionStatus,
};
use crate::services::github::activity::{ActivityCursor, RepoActivity, RepoItem};
use crate::services::github::wire::GitHubPullRequest;
use crate::services::github::{feeds, repository, GitHubClient, PullRequestMergeState};
use crate::services::mesh_room::{now_ms, RoomError};
use crate::services::mesh_room_activity::{
    ledger_timestamp_ms, merge_has_node, record_pull_requests, settle_unlisted_cards,
    ClosedPullRequest, NodeBranch, RoomWriter, ACTIVITY_BACKFILL_MS, MAX_CARD_LOOKUPS,
};
use crate::services::{relay, relay_rollup};

#[cfg(test)]
#[path = "repo_activity_tests.rs"]
mod tests;

const IDLE_RETRIES: u8 = 3;

type Repo = (String, String);

pub(crate) trait RelayWriter: RoomWriter {
    fn relay(&self, entry: RelayMessage) -> Result<(), RoomError>;
}

impl RelayWriter for AppHandle {
    fn relay(&self, entry: RelayMessage) -> Result<(), RoomError> {
        relay::record(self, entry, false).map(|_| ())
    }
}

pub(crate) trait RepoSource {
    fn activity(&self, cursor: &ActivityCursor) -> Result<RepoActivity, String>;
    fn pulls(&self, state: &str) -> Result<Vec<GitHubPullRequest>, String>;
    fn pull_state(&self, number: i64) -> Result<PullRequestMergeState, String>;
    fn pull_head(&self, number: i64) -> Result<Branch, String>;
    fn is_cloud(&self, node: &AgentNode) -> bool;
    fn local_branch(&self, node: &AgentNode) -> Option<Branch>;
    fn cloud_started(&self, node: &AgentNode) -> bool;
    fn cloud_branch(&self, node: &AgentNode) -> Result<Option<Branch>, String>;
}

struct GitHubSource {
    mesh_id: i64,
    repo: Repo,
    client: GitHubClient,
}

impl RepoSource for GitHubSource {
    fn activity(&self, cursor: &ActivityCursor) -> Result<RepoActivity, String> {
        self.client
            .repo_activity(&self.repo.0, &self.repo.1, cursor)
            .map_err(|error| error.to_string())
    }

    fn pulls(&self, state: &str) -> Result<Vec<GitHubPullRequest>, String> {
        feeds::get_repo_pulls_blocking(self.mesh_id, state.to_string(), None).map(|feed| feed.items)
    }

    fn pull_state(&self, number: i64) -> Result<PullRequestMergeState, String> {
        self.client
            .pull_request_merge_state(&self.repo.0, &self.repo.1, number)
            .map_err(|error| error.to_string())
    }

    fn pull_head(&self, number: i64) -> Result<Branch, String> {
        self.client
            .pull_request(&self.repo.0, &self.repo.1, number)
            .map(|pull| Branch {
                name: pull.head_ref,
                owner: Some(pull.head_repo_owner),
            })
            .map_err(|error| error.to_string())
    }

    fn is_cloud(&self, node: &AgentNode) -> bool {
        crate::agent::provider::resolve_node_provider(node)
            .adapter()
            .descriptor()
            .remote_session
    }

    fn local_branch(&self, node: &AgentNode) -> Option<Branch> {
        let info = repository::repo_info(&crate::env::node_git_path(node).host_path).ok()?;
        Some(Branch {
            name: info.branch,
            owner: info.owner_repo.map(|(owner, _)| owner),
        })
    }

    fn cloud_started(&self, node: &AgentNode) -> bool {
        crate::services::claude_cloud::pull_requests::cloud_session_of(node).is_some()
    }

    fn cloud_branch(&self, node: &AgentNode) -> Result<Option<Branch>, String> {
        use crate::services::claude_cloud::pull_requests;
        let session =
            pull_requests::cloud_session_of(node).ok_or("the cloud session has not started")?;
        let (owner, repo) =
            repository::repo_info(&crate::env::node_git_path(node).host_path)?.owner_repo()?;
        let pull = pull_requests::find_open_pr_of_session(&self.client, &owner, &repo, session)
            .map_err(|error| error.to_string())?;
        Ok(pull.map(|pull| Branch {
            name: pull.head_ref,
            owner: Some(owner),
        }))
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Branch {
    name: String,
    owner: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct RepoWatch {
    cursor: ActivityCursor,
    open: Option<Vec<GitHubPullRequest>>,
    cloud: HashMap<i64, Option<Branch>>,
    awaiting_feed: bool,
    cloud_failed: bool,
    retries_left: u8,
    closed: HashSet<i64>,
    unsettled: bool,
    answered: HashSet<i64>,
    last_looked_up: Option<i64>,
    unanswered: Vec<ClosedPullRequest>,
}

#[derive(Default)]
pub(crate) struct RepoWatches {
    repos: HashMap<i64, Option<Repo>>,
    watches: HashMap<i64, RepoWatch>,
    asked: HashSet<i64>,
}

impl RepoWatches {
    pub(crate) fn ask(&mut self, mesh_id: i64) {
        self.asked.insert(mesh_id);
    }

    fn repo(
        &mut self,
        mesh_id: i64,
        asked: bool,
        resolve: impl Fn(&str) -> Result<Option<Repo>, String>,
    ) -> Result<Option<Repo>, String> {
        if let Some(known) = self.repos.get(&mesh_id).filter(|_| !asked) {
            return Ok(known.clone());
        }
        let mesh = db::get_mesh_by_id(mesh_id).map_err(|error| error.to_string())?;
        let repo = match resolve(&mesh.path) {
            Ok(repo) => repo,
            Err(error) => match self.repos.get(&mesh_id) {
                Some(Some(known)) => return Ok(Some(known.clone())),
                _ => return Err(error),
            },
        };
        if self.repos.insert(mesh_id, repo.clone()) != Some(repo.clone()) {
            self.watches.remove(&mesh_id);
        }
        Ok(repo)
    }

    pub(crate) fn check(&mut self, writer: &dyn RelayWriter, mesh_id: i64) -> Result<(), String> {
        self.check_with(
            mesh_id,
            repository::resolve_owner_repo,
            |repo, known, asked| {
                let source = GitHubSource {
                    mesh_id,
                    repo,
                    client: GitHubClient::new().map_err(|error| error.to_string())?,
                };
                check_repo(writer, &source, mesh_id, known, asked, now_ms())
            },
        )
    }

    fn check_with(
        &mut self,
        mesh_id: i64,
        resolve: impl Fn(&str) -> Result<Option<Repo>, String>,
        check: impl Fn(Repo, Option<&RepoWatch>, bool) -> Result<RepoWatch, String>,
    ) -> Result<(), String> {
        let asked = self.asked.contains(&mesh_id);
        if let Some(repo) = self.repo(mesh_id, asked, resolve)? {
            let next = check(repo, self.watches.get(&mesh_id), asked)?;
            self.watches.insert(mesh_id, next);
        }
        self.asked.remove(&mesh_id);
        Ok(())
    }
}

pub(crate) fn check_repo(
    writer: &dyn RelayWriter,
    source: &dyn RepoSource,
    mesh_id: i64,
    known: Option<&RepoWatch>,
    asked: bool,
    now_ms: i64,
) -> Result<RepoWatch, String> {
    let cursor = known.map_or_else(
        || ActivityCursor::starting_at(now_ms - ACTIVITY_BACKFILL_MS),
        |watch| watch.cursor.clone(),
    );
    let horizon = ledger_timestamp_ms(&cursor.since)
        .map_or(now_ms - ACTIVITY_BACKFILL_MS, |since| {
            since.min(now_ms - ACTIVITY_BACKFILL_MS)
        });
    let nodes = db::list_agent_nodes_by_mesh(mesh_id).map_err(|error| error.to_string())?;
    let active = asked || nodes.iter().any(|node| relay_rollup::is_live(node.status));
    let (fresh, next, listed) = match source.activity(&cursor)? {
        RepoActivity::Unchanged => (Vec::new(), cursor, true),
        RepoActivity::Changed { fresh, next } => (fresh, next, true),
        RepoActivity::Unavailable => (Vec::new(), cursor, false),
    };
    let pulls_changed = fresh.iter().any(|item| item.pull_request.is_some());
    let has_card = has_card_like(mesh_id, "pr/")?;
    let awaiting_feed = known.is_some_and(|watch| watch.awaiting_feed);
    let retry_cloud = known.is_some_and(|watch| watch.cloud_failed);
    let engaged = active || awaiting_feed || retry_cloud || (pulls_changed && has_card);

    let mut closed: Vec<ClosedPullRequest> = fresh.iter().filter_map(closed_pull_request).collect();
    for pr in known.into_iter().flat_map(|watch| &watch.unanswered) {
        let recent = pr
            .merged_at
            .as_deref()
            .and_then(ledger_timestamp_ms)
            .is_some_and(|merged_at| merged_at >= now_ms - ACTIVITY_BACKFILL_MS);
        if recent && !closed.iter().any(|held| held.number == pr.number) {
            closed.push(pr.clone());
        }
    }
    let has_settled_card = known.is_none() && has_card_like(mesh_id, "pr-closed/")?;
    let mut closed_feed = None;
    if (known.is_none() || !listed) && (has_card || has_settled_card || (active && !listed)) {
        let feed = source.pulls("closed")?;
        let held: HashSet<i64> = fresh
            .iter()
            .map(|item| item.number)
            .chain(closed.iter().map(|pr| pr.number))
            .collect();
        closed.extend(
            feed.iter()
                .filter(|pr| !held.contains(&pr.number))
                .map(ClosedPullRequest::from),
        );
        closed_feed = Some(feed);
    }
    let unanswered = credit_merges(
        source,
        mesh_id,
        &nodes,
        known,
        horizon,
        &mut closed,
        closed_feed,
    )?;
    let mut closed_numbers = known
        .filter(|_| listed)
        .map(|watch| watch.closed.clone())
        .unwrap_or_default();
    for item in &fresh {
        closed_numbers.remove(&item.number);
    }
    closed_numbers.extend(closed.iter().map(|pr| pr.number));

    let current = listed && !pulls_changed && !awaiting_feed;
    let mut open = known
        .and_then(|watch| watch.open.clone())
        .filter(|_| current);
    let mut cloud = known
        .filter(|_| current)
        .map(|watch| watch.cloud.clone())
        .unwrap_or_default();
    let mut branches = Vec::new();
    let mut unmatched_cloud = false;
    let mut cloud_failed = false;
    for node in nodes
        .into_iter()
        .filter(|node| node.status != SessionStatus::Archived)
    {
        let branch = if !source.is_cloud(&node) {
            (engaged || pulls_changed)
                .then(|| source.local_branch(&node))
                .flatten()
        } else if let Some(held) = cloud.get(&node.id) {
            held.clone()
        } else if engaged && source.cloud_started(&node) {
            match source.cloud_branch(&node) {
                Ok(found) => {
                    unmatched_cloud |= found.is_none();
                    cloud.insert(node.id, found.clone());
                    found
                }
                Err(error) => {
                    cloud_failed = true;
                    tracing::debug!(node_id = node.id, %error, "Relay skipped a cloud node");
                    None
                }
            }
        } else {
            None
        };
        branches.extend(branch.map(|branch| NodeBranch {
            node,
            branch: branch.name,
            owner: branch.owner,
        }));
    }
    if open.is_none() && !branches.is_empty() {
        open = Some(open_pulls(source, &closed_numbers)?);
    }
    if !branches.is_empty() || !closed.is_empty() {
        record_pull_requests(
            writer,
            mesh_id,
            &branches,
            open.as_deref().unwrap_or_default(),
            &closed,
            horizon,
            now_ms,
        )
        .map_err(String::from)?;
    }
    let mut unsettled = false;
    let mut last_looked_up = known.and_then(|watch| watch.last_looked_up);
    let mut answered = known
        .filter(|_| listed)
        .map(|watch| watch.answered.clone())
        .unwrap_or_default();
    if (known.is_none_or(|watch| watch.unsettled) || !listed) && has_card_like(mesh_id, "pr/")? {
        let listed_open = match open.take() {
            Some(held) => held,
            None => open_pulls(source, &closed_numbers)?,
        };
        let lookup = |number| source.pull_state(number);
        unsettled = !settle_unlisted_cards(
            writer,
            mesh_id,
            &listed_open,
            lookup,
            &mut answered,
            &mut last_looked_up,
            now_ms,
        )
        .map_err(String::from)?;
        open = Some(listed_open);
    }
    if !fresh.is_empty() {
        let room = db::list_room_messages(mesh_id).map_err(|error| error.to_string())?;
        for entry in fresh
            .iter()
            .flat_map(|item| relay_entries(mesh_id, item, &room))
            .filter(|entry| entry.message.at >= horizon)
        {
            writer.relay(entry).map_err(String::from)?;
        }
    }
    let lagging = fresh
        .iter()
        .filter(|item| item.pull_request.is_some() && item.closed_at.is_none())
        .any(|item| {
            unmatched_cloud
                || open
                    .as_ref()
                    .is_some_and(|open| !open.iter().any(|pr| pr.number == item.number))
        });
    let retry_pending = awaiting_feed && !listed && open.is_none();
    let retries_left = match known {
        Some(watch) if !active && !pulls_changed => {
            let retried = awaiting_feed || retry_cloud;
            watch.retries_left.saturating_sub(u8::from(retried))
        }
        _ => IDLE_RETRIES,
    };
    Ok(RepoWatch {
        cursor: next,
        open,
        cloud,
        awaiting_feed: lagging || (retry_pending && retries_left > 0),
        cloud_failed: cloud_failed && retries_left > 0,
        retries_left,
        closed: closed_numbers,
        unsettled,
        answered,
        last_looked_up,
        unanswered,
    })
}

fn credit_merges(
    source: &dyn RepoSource,
    mesh_id: i64,
    nodes: &[AgentNode],
    known: Option<&RepoWatch>,
    horizon: i64,
    closed: &mut [ClosedPullRequest],
    feed: Option<Vec<GitHubPullRequest>>,
) -> Result<Vec<ClosedPullRequest>, String> {
    let mut merges: Vec<(i64, &mut ClosedPullRequest)> = closed
        .iter_mut()
        .filter_map(|pr| Some((ledger_timestamp_ms(pr.merged_at.as_deref()?)?, pr)))
        .filter(|(merged_at, _)| *merged_at >= horizon)
        .collect();
    if merges.is_empty() {
        return Ok(Vec::new());
    }
    let room = db::list_room_messages(mesh_id).map_err(|error| error.to_string())?;
    merges.retain(|(_, pr)| {
        let merged = format!("pr-merged/{}", pr.number);
        let may_read = !room.iter().any(|message| message.id == merged)
            || known
                .is_none_or(|watch| watch.unanswered.iter().any(|held| held.number == pr.number));
        let listed = feed.iter().flatten().any(|row| row.number == pr.number);
        !merge_has_node(&room, pr.number) && (may_read || listed)
    });
    if merges.is_empty() {
        return Ok(Vec::new());
    }
    let branches = merge_branches(source, nodes);
    merges.retain(|(merged_at, _)| {
        branches
            .iter()
            .any(|candidate| existed_at(&candidate.node, *merged_at))
    });
    if merges.is_empty() {
        return Ok(Vec::new());
    }
    let feed = match feed {
        Some(feed) => feed,
        None => source.pulls("closed")?,
    };
    let mut lookups = 0;
    let mut unasked = Vec::new();
    let mut failed = Vec::new();
    for (merged_at, pr) in merges {
        let head = if let Some(row) = feed.iter().find(|row| row.number == pr.number) {
            Branch {
                name: row.head_ref.clone(),
                owner: Some(row.head_repo_owner.clone()),
            }
        } else if lookups < MAX_CARD_LOOKUPS {
            lookups += 1;
            match source.pull_head(pr.number) {
                Ok(head) => head,
                Err(error) => {
                    tracing::debug!(mesh_id, pr_number = pr.number, %error, "Mesh Channel could not look up a merged pull request");
                    failed.push(pr.clone());
                    continue;
                }
            }
        } else {
            unasked.push(pr.clone());
            continue;
        };
        pr.from_node = branches
            .iter()
            .find(|candidate| {
                existed_at(&candidate.node, merged_at)
                    && candidate.branch == head.name
                    && candidate
                        .owner
                        .as_ref()
                        .zip(head.owner.as_ref())
                        .is_some_and(|(owner, head)| owner.eq_ignore_ascii_case(head))
            })
            .map(|candidate| candidate.node.clone());
    }
    unasked.append(&mut failed);
    Ok(unasked)
}

fn merge_branches(source: &dyn RepoSource, nodes: &[AgentNode]) -> Vec<NodeBranch> {
    let (archived, current): (Vec<_>, Vec<_>) = nodes
        .iter()
        .filter(|node| !source.is_cloud(node))
        .partition(|node| node.status == SessionStatus::Archived);
    let mut branches = Vec::new();
    for node in current.into_iter().chain(archived) {
        let is_archived = node.status == SessionStatus::Archived;
        let created = worktree_segment(node);
        if created.is_none() && is_archived {
            continue;
        }
        let Some(live) = source.local_branch(node) else {
            continue;
        };
        let checked_out = (!is_archived).then_some(live.name.as_str());
        for branch in [checked_out, created].into_iter().flatten() {
            if !branch.is_empty() && live.owner.is_some() {
                branches.push(NodeBranch {
                    node: node.clone(),
                    branch: branch.to_string(),
                    owner: live.owner.clone(),
                });
            }
        }
    }
    branches
}

fn existed_at(node: &AgentNode, at_ms: i64) -> bool {
    node.created_at.timestamp_millis() <= at_ms
}

fn open_pulls(
    source: &dyn RepoSource,
    closed: &HashSet<i64>,
) -> Result<Vec<GitHubPullRequest>, String> {
    let mut open = source.pulls("open")?;
    open.retain(|pr| !closed.contains(&pr.number));
    Ok(open)
}

fn has_card_like(mesh_id: i64, prefix: &str) -> Result<bool, String> {
    db::latest_room_message_with_prefix(mesh_id, prefix)
        .map(|card| card.is_some())
        .map_err(|error| error.to_string())
}

fn closed_pull_request(item: &RepoItem) -> Option<ClosedPullRequest> {
    let pull = item.pull_request.as_ref()?;
    item.closed_at.as_ref()?;
    Some(ClosedPullRequest {
        number: item.number,
        url: item.html_url.clone(),
        title: item.title.clone(),
        author: item.author().to_string(),
        merged_at: pull.merged_at.clone(),
        closed_at: item.closed_at.clone(),
        from_node: None,
    })
}

fn closing_words(reason: Option<&str>) -> &'static str {
    match reason {
        Some("not_planned") => "was closed as not planned",
        Some("duplicate") => "was closed as a duplicate",
        _ => "was closed",
    }
}

pub(crate) fn relay_entries(
    mesh_id: i64,
    item: &RepoItem,
    room: &[RoomMessage],
) -> Vec<RelayMessage> {
    let opened = ledger_timestamp_ms(&item.created_at);
    let closed = item.closed_at.as_deref().and_then(ledger_timestamp_ms);
    let entry = |category, step: String, what: String, at| {
        github_entry(mesh_id, item, room, category, &step, &what, at)
    };
    let number = item.number;
    let mut entries = Vec::new();
    match &item.pull_request {
        None => {
            entries.extend(opened.map(|at| {
                entry(
                    RelayCategory::IssueOpened,
                    format!("issue-opened/{number}"),
                    format!("Issue #{number} was opened"),
                    at,
                )
            }));
            entries.extend(closed.map(|at| {
                entry(
                    RelayCategory::IssueClosed,
                    format!("issue-closed/{number}/{at}"),
                    format!(
                        "Issue #{number} {}",
                        closing_words(item.state_reason.as_deref())
                    ),
                    at,
                )
            }));
        }
        Some(pull) => {
            entries.extend(opened.map(|at| {
                entry(
                    RelayCategory::PrOpened,
                    format!("pr-opened/{number}"),
                    format!("Pull request #{number} was opened"),
                    at,
                )
            }));
            entries.extend(closed.filter(|_| pull.merged_at.is_none()).map(|at| {
                entry(
                    RelayCategory::PrClosed,
                    format!("pr-closed/{number}/{at}"),
                    format!("Pull request #{number} was closed without merging"),
                    at,
                )
            }));
        }
    }
    entries
}

fn github_entry(
    mesh_id: i64,
    item: &RepoItem,
    room: &[RoomMessage],
    category: RelayCategory,
    step: &str,
    what: &str,
    at: i64,
) -> RelayMessage {
    let is_pull = item.pull_request.is_some();
    let raised_by = room.iter().find(|message| {
        is_pull
            && message.node_id.is_some()
            && message
                .pr
                .as_ref()
                .is_some_and(|pr| pr.number == item.number)
    });
    let author = match (raised_by, item.author()) {
        (Some(message), _) => message.author.clone(),
        (None, "") => "GitHub".to_string(),
        (None, author) => author.to_string(),
    };
    let kind = if raised_by.is_some() {
        RoomMessageKind::Node
    } else {
        RoomMessageKind::System
    };
    let mut message = relay::line(
        format!("github/{mesh_id}/{step}"),
        &author,
        kind,
        format!("{what}: {} — {}", item.title, item.html_url),
        at,
    );
    message.node_id = raised_by.and_then(|message| message.node_id);
    if is_pull {
        message.event = Some(RoomEvent::Pr);
        message.pr = Some(RoomPullRequest {
            number: item.number,
            url: item.html_url.clone(),
            title: item.title.clone(),
            state: if category == RelayCategory::PrOpened {
                RoomPullRequestState::Open
            } else {
                RoomPullRequestState::Closed
            },
            draft: item.draft.filter(|_| category == RelayCategory::PrOpened),
        });
    }
    RelayMessage {
        issue: (!is_pull).then(|| RelayIssue {
            number: item.number,
            url: item.html_url.clone(),
            title: item.title.clone(),
            state_reason: item
                .state_reason
                .clone()
                .filter(|_| category == RelayCategory::IssueClosed),
        }),
        ..relay::entry(category, Some(mesh_id), message)
    }
}
