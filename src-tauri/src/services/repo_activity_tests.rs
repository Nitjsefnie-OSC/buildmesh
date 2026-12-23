use std::cell::RefCell;

use super::*;
use crate::db::test_support::isolated;
use crate::services::mesh_room;

const NOW: &str = "2026-12-14T12:00:00Z";

fn ms(value: &str) -> i64 {
    ledger_timestamp_ms(value).unwrap()
}

struct Stored;

impl RoomWriter for Stored {
    fn post(
        &self,
        mesh_id: i64,
        message: RoomMessage,
        replace: bool,
        drop_ids: Vec<String>,
    ) -> Result<(), RoomError> {
        db::append_room_message(mesh_id, &message, replace, &drop_ids)
            .map_err(mesh_room::db_error)?;
        relay::observe(&relay::ReplyWaiters::default(), mesh_id, &message).map(|_| ())
    }
}

impl RelayWriter for Stored {
    fn relay(&self, entry: RelayMessage) -> Result<(), RoomError> {
        db::record_relay_message(&entry, false)
            .map(|_| ())
            .map_err(mesh_room::db_error)
    }
}

#[derive(Default)]
struct Scripted {
    activity: RefCell<Vec<RepoActivity>>,
    open: Vec<GitHubPullRequest>,
    closed: Vec<GitHubPullRequest>,
    calls: RefCell<Vec<String>>,
    pulls_fail: bool,
    cloud_lags: bool,
    cloud_fails: bool,
    states: HashMap<i64, PullRequestMergeState>,
    heads: HashMap<i64, Branch>,
    branch_reads: RefCell<Vec<i64>>,
}

impl Scripted {
    fn new(activity: Vec<RepoActivity>) -> Self {
        Self {
            activity: RefCell::new(activity),
            ..Self::default()
        }
    }

    fn calls(&self) -> Vec<String> {
        self.calls.take()
    }
}

impl RepoSource for Scripted {
    fn activity(&self, _: &ActivityCursor) -> Result<RepoActivity, String> {
        self.calls.borrow_mut().push("activity".to_string());
        Ok(self.activity.borrow_mut().remove(0))
    }

    fn pulls(&self, state: &str) -> Result<Vec<GitHubPullRequest>, String> {
        self.calls.borrow_mut().push(state.to_string());
        if self.pulls_fail {
            return Err("offline".to_string());
        }
        Ok(if state == "open" {
            self.open.clone()
        } else {
            self.closed.clone()
        })
    }

    fn pull_state(&self, number: i64) -> Result<PullRequestMergeState, String> {
        self.calls.borrow_mut().push(format!("state {number}"));
        self.states
            .get(&number)
            .cloned()
            .ok_or("offline".to_string())
    }

    fn pull_head(&self, number: i64) -> Result<Branch, String> {
        self.calls.borrow_mut().push(format!("head {number}"));
        self.heads
            .get(&number)
            .cloned()
            .ok_or("offline".to_string())
    }

    fn is_cloud(&self, node: &AgentNode) -> bool {
        node.name.starts_with("cloud")
    }

    fn local_branch(&self, node: &AgentNode) -> Option<Branch> {
        self.branch_reads.borrow_mut().push(node.id);
        Some(Branch {
            name: node.name.clone(),
            owner: Some("acme".to_string()),
        })
    }

    fn cloud_started(&self, node: &AgentNode) -> bool {
        node.name != "cloud-new"
    }

    fn cloud_branch(&self, node: &AgentNode) -> Result<Option<Branch>, String> {
        self.calls.borrow_mut().push("cloud".to_string());
        if self.cloud_fails {
            return Err("offline".to_string());
        }
        Ok(self.local_branch(node).filter(|_| !self.cloud_lags))
    }
}

fn item(number: i64, created_at: &str, extra: serde_json::Value) -> RepoItem {
    let mut value = serde_json::json!({
        "number": number,
        "title": format!("Item {number}"),
        "html_url": format!("https://github.com/acme/demo/{number}"),
        "user": { "login": "octocat" },
        "created_at": created_at,
        "updated_at": created_at,
    });
    value
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    serde_json::from_value(value).unwrap()
}

fn changed(fresh: Vec<RepoItem>) -> RepoActivity {
    RepoActivity::Changed {
        fresh,
        next: ActivityCursor::starting_at(ms("2026-12-14T11:00:00Z")),
    }
}

fn open_pull(number: i64, branch: &str) -> GitHubPullRequest {
    GitHubPullRequest {
        number,
        title: format!("Item {number}"),
        body: String::new(),
        url: format!("https://github.com/acme/demo/{number}"),
        state: "open".to_string(),
        draft: false,
        merged_at: None,
        head_ref: branch.to_string(),
        head_repo_owner: "acme".to_string(),
        head_repo_clone_url: String::new(),
        head_sha: String::new(),
        author: "octocat".to_string(),
        mergeable: None,
        mergeable_state: "unknown".to_string(),
        checks_state: None,
        review_decision: None,
    }
}

fn mesh() -> i64 {
    db::create_mesh("demo", "C:/repo-activity").unwrap().id
}

fn running_node(mesh_id: i64, name: &str) -> AgentNode {
    node_with(mesh_id, name, SessionStatus::Running)
}

fn node_with(mesh_id: i64, name: &str, status: SessionStatus) -> AgentNode {
    let node = db::create_agent_node(db::NewAgentNode {
        mesh_id,
        name,
        path: "C:/repo-activity",
        branch: name,
        env: crate::models::EnvType::Windows,
        provider: "claude",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET status = ?1, created_at = ?2 WHERE id = ?3",
            rusqlite::params![status.to_db_str(), "2026-12-14 08:00:00", node.id],
        )
        .unwrap();
    node
}

fn stream() -> Vec<RelayMessage> {
    db::list_relay_messages(0, 100).unwrap().0
}

#[test]
fn issues_and_pull_requests_enter_the_timeline_once_at_the_time_github_gives() {
    let _db = isolated();
    let mesh_id = mesh();
    let fresh = vec![
        item(
            1,
            "2026-12-14T09:00:00Z",
            serde_json::json!({ "closed_at": "2026-12-14T10:30:00Z", "state_reason": "not_planned" }),
        ),
        item(
            2,
            "2026-12-14T09:30:00Z",
            serde_json::json!({ "pull_request": { "merged_at": "2026-12-14T10:00:00Z" }, "closed_at": "2026-12-14T10:00:00Z" }),
        ),
        item(
            3,
            "2026-12-14T09:45:00Z",
            serde_json::json!({ "pull_request": { "merged_at": null }, "closed_at": "2026-12-14T10:15:00Z" }),
        ),
        item(4, "2026-10-01T09:00:00Z", serde_json::json!({})),
    ];
    let source = Scripted::new(vec![changed(fresh.clone()), changed(fresh)]);

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();

    let stored = stream();
    let rows: Vec<_> = stored
        .iter()
        .map(|row| (row.category, row.message.at))
        .collect();
    assert_eq!(
        rows,
        [
            (RelayCategory::IssueOpened, ms("2026-12-14T09:00:00Z")),
            (RelayCategory::PrOpened, ms("2026-12-14T09:30:00Z")),
            (RelayCategory::PrOpened, ms("2026-12-14T09:45:00Z")),
            (RelayCategory::PrMerged, ms("2026-12-14T10:00:00Z")),
            (RelayCategory::PrClosed, ms("2026-12-14T10:15:00Z")),
            (RelayCategory::IssueClosed, ms("2026-12-14T10:30:00Z")),
        ]
    );
    let closed = stored[5].issue.as_ref().unwrap();
    assert_eq!(closed.url, "https://github.com/acme/demo/1");
    assert_eq!(closed.state_reason.as_deref(), Some("not_planned"));
    assert_eq!(stored[0].issue.as_ref().unwrap().state_reason, None);
    assert_eq!(stored[1].message.pr.as_ref().unwrap().number, 2);
    assert_eq!(stored[1].message.author, "octocat");
    assert_eq!(source.calls(), ["activity", "activity"]);
}

#[test]
fn an_issue_closed_again_after_reopening_gets_a_second_row() {
    let ids = |closed_at: &str| -> Vec<String> {
        let issue = item(
            1,
            "2026-12-14T09:00:00Z",
            serde_json::json!({ "closed_at": closed_at }),
        );
        relay_entries(7, &issue, &[])
            .into_iter()
            .map(|entry| entry.message.id)
            .collect()
    };
    let first = ids("2026-12-14T10:00:00Z");
    let second = ids("2026-12-14T11:00:00Z");
    assert_eq!(first[0], second[0]);
    assert_ne!(first[1], second[1]);
}

#[test]
fn a_quiet_repository_costs_one_request_and_a_new_issue_reads_no_pull_request_feed() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = running_node(mesh_id, "fix-login");
    let pull = item(
        5,
        "2026-12-14T11:30:00Z",
        serde_json::json!({ "pull_request": { "merged_at": null } }),
    );
    let issue = item(6, "2026-12-14T11:40:00Z", serde_json::json!({}));
    let mut source = Scripted::new(vec![
        changed(Vec::new()),
        RepoActivity::Unchanged,
        changed(vec![issue]),
        changed(vec![pull]),
        RepoActivity::Unchanged,
    ]);
    let check = |source: &Scripted, known: Option<RepoWatch>| {
        let next = check_repo(&Stored, source, mesh_id, known.as_ref(), false, ms(NOW)).unwrap();
        (source.calls(), next)
    };

    let (calls, watch) = check(&source, None);
    assert_eq!(calls, ["activity", "open"]);
    let (calls, watch) = check(&source, Some(watch));
    assert_eq!(calls, ["activity"]);
    let (calls, watch) = check(&source, Some(watch));
    assert_eq!(calls, ["activity"]);
    source.open = vec![open_pull(5, "fix-login")];
    let (calls, watch) = check(&source, Some(watch));
    assert_eq!(calls, ["activity", "open"]);
    let (calls, _) = check(&source, Some(watch));
    assert_eq!(calls, ["activity"]);

    let opened = stream()
        .into_iter()
        .find(|row| row.category == RelayCategory::PrOpened)
        .unwrap();
    assert_eq!(opened.message.node_id, Some(node.id));
    assert_eq!(opened.message.author, "fix-login");
}

fn new_pull() -> RepoItem {
    item(
        5,
        "2026-12-14T11:30:00Z",
        serde_json::json!({ "pull_request": { "merged_at": null } }),
    )
}

#[test]
fn an_open_feed_that_lags_is_read_again_even_after_the_node_has_finished() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let mut source = Scripted::new(vec![
        changed(vec![new_pull()]),
        RepoActivity::Unchanged,
        RepoActivity::Unchanged,
    ]);

    let watch = check_repo(&Stored, &source, mesh_id, None, true, ms(NOW)).unwrap();
    source.calls();
    source.open = vec![open_pull(5, "fix-login")];
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "open"]);
    assert_eq!(db::list_room_messages(mesh_id).unwrap().len(), 1);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn a_cloud_node_is_looked_up_again_only_when_a_pull_request_changes() {
    let _db = isolated();
    let mesh_id = mesh();
    running_node(mesh_id, "cloud-fix");
    let mut source = Scripted::new(vec![
        changed(Vec::new()),
        RepoActivity::Unchanged,
        changed(vec![new_pull()]),
    ]);
    source.open = vec![open_pull(5, "cloud-fix")];

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "cloud", "open"]);
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "cloud", "open"]);
}

#[test]
fn a_cloud_lookup_that_lags_behind_the_change_is_made_again() {
    let _db = isolated();
    let mesh_id = mesh();
    running_node(mesh_id, "cloud-fix");
    let mut source = Scripted::new(vec![
        changed(vec![new_pull()]),
        RepoActivity::Unchanged,
        RepoActivity::Unchanged,
    ]);
    source.open = vec![open_pull(5, "cloud-fix")];
    source.cloud_lags = true;

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "cloud"]);
    source.cloud_lags = false;
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "cloud", "open"]);
    assert_eq!(db::list_room_messages(mesh_id).unwrap().len(), 1);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn a_change_in_a_mesh_of_idle_cloud_nodes_starts_no_lookup() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "cloud-fix", SessionStatus::Idle);
    let source = Scripted::new(vec![changed(vec![new_pull()])]);
    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn a_merge_made_while_the_computer_slept_for_days_is_still_recorded() {
    let _db = isolated();
    let mesh_id = mesh();
    let source = Scripted::new(vec![changed(vec![item(
        5,
        "2026-12-09T09:00:00Z",
        serde_json::json!({
            "pull_request": { "merged_at": "2026-12-10T09:00:00Z" },
            "closed_at": "2026-12-10T09:00:00Z"
        }),
    )])]);
    let watch = RepoWatch {
        cursor: ActivityCursor::starting_at(ms("2026-12-09T00:00:00Z")),
        open: None,
        cloud: HashMap::new(),
        awaiting_feed: false,
        cloud_failed: false,
        retries_left: IDLE_RETRIES,
        closed: HashSet::new(),
        unsettled: false,
        answered: HashSet::new(),
        last_looked_up: None,
        unanswered: Vec::new(),
    };

    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();

    let categories: Vec<_> = stream().iter().map(|row| row.category).collect();
    assert_eq!(
        categories,
        [RelayCategory::PrOpened, RelayCategory::PrMerged]
    );
}

#[test]
fn a_failed_feed_keeps_the_change_for_the_next_check() {
    let _db = isolated();
    let mesh_id = mesh();
    running_node(mesh_id, "fix-login");
    let mut source = Scripted::new(vec![changed(vec![item(
        5,
        "2026-12-14T11:30:00Z",
        serde_json::json!({ "pull_request": { "merged_at": null } }),
    )])]);
    source.pulls_fail = true;

    assert!(check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).is_err());
    assert!(stream().is_empty());
}

#[test]
fn a_card_left_open_before_a_restart_is_settled_on_the_first_check_only() {
    let _db = isolated();
    let mesh_id = mesh();
    let mut card = relay::line(
        "pr/3/9".to_string(),
        "fix-login",
        RoomMessageKind::Node,
        "Pull request #9 is open".to_string(),
        1,
    );
    card.node_id = Some(3);
    db::append_room_message(mesh_id, &card, false, &[]).unwrap();
    let mut source = Scripted::new(vec![RepoActivity::Unchanged, RepoActivity::Unchanged]);
    source.closed = vec![GitHubPullRequest {
        state: "closed".to_string(),
        ..open_pull(9, "fix-login")
    }];

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "closed"]);
    let ids: Vec<String> = db::list_room_messages(mesh_id)
        .unwrap()
        .into_iter()
        .map(|message| message.id)
        .collect();
    assert_eq!(ids, ["pr-closed/9"]);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn a_repository_without_an_activity_list_reads_feeds_only_for_active_work() {
    let _db = isolated();
    let mesh_id = mesh();
    let source = Scripted::new(vec![RepoActivity::Unavailable; 3]);

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
    running_node(mesh_id, "fix-login");
    for _ in 0..2 {
        check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
        assert_eq!(source.calls(), ["activity", "closed", "open"]);
    }
}

fn room_ids(mesh_id: i64) -> Vec<String> {
    db::list_room_messages(mesh_id)
        .unwrap()
        .into_iter()
        .map(|message| message.id)
        .collect()
}

#[test]
fn a_card_no_feed_names_is_looked_up_until_github_answers_and_then_left_alone() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = running_node(mesh_id, "fix-login");
    open_card(mesh_id, &node, 9);
    let mut source = Scripted::new(vec![RepoActivity::Unchanged; 3]);

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "closed", "open", "state 9"]);
    source.states.insert(
        9,
        PullRequestMergeState {
            merged: true,
            state: "closed".to_string(),
            merged_at: Some("2026-12-01T09:00:00Z".to_string()),
        },
    );
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "state 9"]);
    assert_eq!(room_ids(mesh_id), ["pr-merged/9"]);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn an_open_feed_that_lags_cannot_reopen_a_closed_card_but_a_reopening_does() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = running_node(mesh_id, "fix-login");
    let closing = item(
        5,
        "2026-12-14T11:30:00Z",
        serde_json::json!({ "pull_request": { "merged_at": null }, "closed_at": "2026-12-14T11:50:00Z" }),
    );
    let other = item(
        6,
        "2026-12-14T11:55:00Z",
        serde_json::json!({ "pull_request": { "merged_at": null } }),
    );
    let mut source = Scripted::new(vec![
        changed(vec![new_pull()]),
        changed(vec![closing]),
        RepoActivity::Unchanged,
        changed(vec![other]),
        changed(vec![new_pull()]),
    ]);
    source.open = vec![open_pull(5, "fix-login"), open_pull(6, "elsewhere")];
    let opened = format!("pr/{}/5", node.id);

    let mut watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(room_ids(mesh_id), [opened.as_str()]);
    for _ in 0..3 {
        watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
        assert_eq!(room_ids(mesh_id), ["pr-closed/5"]);
    }
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(room_ids(mesh_id), [opened]);
}

fn open_card(mesh_id: i64, node: &AgentNode, number: i64) {
    let mut card = relay::line(
        format!("pr/{}/{number}", node.id),
        &node.name,
        RoomMessageKind::Node,
        format!("Pull request #{number} is open"),
        1,
    );
    card.node_id = Some(node.id);
    card.pr = Some(RoomPullRequest {
        number,
        url: format!("https://github.com/acme/demo/{number}"),
        title: format!("Item {number}"),
        state: RoomPullRequestState::Open,
        draft: Some(false),
    });
    db::append_room_message(mesh_id, &card, false, &[]).unwrap();
}

#[test]
fn cards_github_says_are_open_are_each_looked_up_once() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = running_node(mesh_id, "fix-login");
    let mut source = Scripted::new(vec![RepoActivity::Unchanged; 3]);
    for number in 11..=17 {
        open_card(mesh_id, &node, number);
        let state = PullRequestMergeState {
            merged: false,
            state: "open".to_string(),
            merged_at: None,
        };
        source.states.insert(number, state);
    }

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls().len(), 8);
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "state 16", "state 17"]);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn five_cards_whose_lookups_keep_failing_do_not_hold_back_the_later_cards() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = running_node(mesh_id, "fix-login");
    let mut source = Scripted::new(vec![RepoActivity::Unchanged; 2]);
    for number in 11..=17 {
        open_card(mesh_id, &node, number);
    }
    for number in 16..=17 {
        let state = PullRequestMergeState {
            merged: true,
            state: "closed".to_string(),
            merged_at: Some("2026-12-01T09:00:00Z".to_string()),
        };
        source.states.insert(number, state);
    }

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    source.calls();
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();

    assert_eq!(
        source.calls(),
        ["activity", "state 16", "state 17", "state 11", "state 12", "state 13"]
    );
    let ids = room_ids(mesh_id);
    assert!(ids.contains(&"pr-merged/16".to_string()));
    assert!(ids.contains(&"pr-merged/17".to_string()));
}

#[test]
fn a_turn_end_whose_check_failed_is_still_asked_for_at_the_next_check() {
    let _db = isolated();
    let mesh_id = mesh();
    let repo = || Some(("acme".to_string(), "demo".to_string()));
    let watch = || RepoWatch {
        cursor: ActivityCursor::starting_at(ms(NOW)),
        open: None,
        cloud: HashMap::new(),
        awaiting_feed: false,
        cloud_failed: false,
        retries_left: IDLE_RETRIES,
        closed: HashSet::new(),
        unsettled: false,
        answered: HashSet::new(),
        last_looked_up: None,
        unanswered: Vec::new(),
    };
    let asked = RefCell::new(Vec::new());
    let seen = |_: Repo, _: Option<&RepoWatch>, was_asked: bool| {
        asked.borrow_mut().push(was_asked);
        Ok(watch())
    };
    let mut watches = RepoWatches::default();
    watches.check_with(mesh_id, |_| Ok(None), seen).unwrap();

    watches.ask(mesh_id);
    let unread = |_: &str| Err("the folder could not be read".to_string());
    assert!(watches.check_with(mesh_id, unread, seen).is_err());
    let offline = |_: Repo, _: Option<&RepoWatch>, _: bool| Err("offline".to_string());
    assert!(watches
        .check_with(mesh_id, |_| Ok(repo()), offline)
        .is_err());
    assert!(asked.borrow().is_empty());

    watches.check_with(mesh_id, |_| Ok(repo()), seen).unwrap();
    let not_again = |_: &str| panic!("an unasked check resolved the folder again");
    watches.check_with(mesh_id, not_again, seen).unwrap();
    assert_eq!(asked.into_inner(), [true, false]);
}

#[test]
fn a_cloud_lookup_that_failed_at_the_turn_end_is_made_again_for_an_idle_node() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "cloud-fix", SessionStatus::Idle);
    let mut source = Scripted::new(vec![
        changed(vec![new_pull()]),
        RepoActivity::Unchanged,
        RepoActivity::Unchanged,
    ]);
    source.open = vec![open_pull(5, "cloud-fix")];
    source.cloud_fails = true;

    let watch = check_repo(&Stored, &source, mesh_id, None, true, ms(NOW)).unwrap();
    assert!(room_ids(mesh_id).is_empty());
    source.calls();
    source.cloud_fails = false;
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "cloud", "open"]);
    assert_eq!(room_ids(mesh_id).len(), 1);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
}

#[test]
fn a_feed_retry_outlasts_a_check_where_the_list_was_unavailable() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "cloud-fix", SessionStatus::Idle);
    let mut source = Scripted::new(vec![
        changed(vec![new_pull()]),
        RepoActivity::Unavailable,
        RepoActivity::Unchanged,
    ]);
    source.open = vec![open_pull(5, "cloud-fix")];
    source.cloud_lags = true;

    let watch = check_repo(&Stored, &source, mesh_id, None, true, ms(NOW)).unwrap();
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    source.cloud_lags = false;
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(room_ids(mesh_id).len(), 1);
}

#[test]
fn an_idle_mesh_stops_retrying_a_cloud_lookup_that_never_answers() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "cloud-fix", SessionStatus::Idle);
    for (fails, activity) in [
        (true, RepoActivity::Unchanged),
        (false, RepoActivity::Unavailable),
    ] {
        let mut replies = vec![changed(vec![new_pull()])];
        replies.extend(vec![activity; 5]);
        let mut source = Scripted::new(replies);
        source.cloud_fails = fails;
        source.cloud_lags = !fails;

        let mut watch = check_repo(&Stored, &source, mesh_id, None, true, ms(NOW)).unwrap();
        assert_eq!(source.calls(), ["activity", "cloud"]);
        for _ in 0..IDLE_RETRIES {
            watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
            assert_eq!(source.calls(), ["activity", "cloud"]);
        }
        for _ in 0..2 {
            watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
            assert_eq!(source.calls(), ["activity"]);
        }
    }
}

#[test]
fn a_cloud_session_that_has_not_started_leaves_nothing_to_retry() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "cloud-new", SessionStatus::Idle);
    let source = Scripted::new(vec![RepoActivity::Unchanged]);
    let watch = check_repo(&Stored, &source, mesh_id, None, true, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
    assert!(!watch.cloud_failed);
}

#[test]
fn an_unreadable_folder_falls_back_to_the_repository_it_had() {
    let _db = isolated();
    let mesh_id = mesh();
    let mut watches = RepoWatches::default();
    let repo = ("acme".to_string(), "demo".to_string());
    let found = watches.repo(mesh_id, true, |_| Ok(Some(repo.clone())));
    assert_eq!(found, Ok(Some(repo.clone())));
    let kept = watches.repo(mesh_id, true, |_| Err("unreadable".to_string()));
    assert_eq!(kept, Ok(Some(repo)));
}

const MERGED_AT: &str = "2026-12-14T10:00:00Z";

fn merge_at(number: i64, merged_at: &str) -> RepoItem {
    item(
        number,
        "2026-12-14T09:00:00Z",
        serde_json::json!({ "pull_request": { "merged_at": merged_at }, "closed_at": merged_at }),
    )
}

fn merge(number: i64) -> RepoItem {
    merge_at(number, MERGED_AT)
}

fn merged_pull(number: i64, branch: &str) -> GitHubPullRequest {
    GitHubPullRequest {
        state: "closed".to_string(),
        merged_at: Some(MERGED_AT.to_string()),
        ..open_pull(number, branch)
    }
}

fn node_in_worktree(
    mesh_id: i64,
    name: &str,
    worktree_name: &str,
    status: SessionStatus,
) -> AgentNode {
    let node = node_with(mesh_id, name, status);
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET use_worktree = 1, worktree_name = ?1 WHERE id = ?2",
            rusqlite::params![worktree_name, node.id],
        )
        .unwrap();
    node
}

fn credits(mesh_id: i64) -> Vec<(String, Option<i64>)> {
    db::list_room_messages(mesh_id)
        .unwrap()
        .into_iter()
        .map(|message| (message.id, message.node_id))
        .collect()
}

fn card(id: &str, node: Option<&AgentNode>, at: i64) -> RoomMessage {
    let author = node.map_or("octocat", |node| node.name.as_str());
    let kind = if node.is_some() {
        RoomMessageKind::Node
    } else {
        RoomMessageKind::System
    };
    let mut card = relay::line(id.to_string(), author, kind, "Pull request".to_string(), at);
    card.node_id = node.map(|node| node.id);
    card
}

#[test]
fn a_merge_no_card_announced_is_credited_to_the_node_on_its_branch() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let mut source = Scripted::new(vec![
        changed(vec![merge(5)]),
        changed(vec![merge(5)]),
        RepoActivity::Unchanged,
    ]);
    source.closed = vec![merged_pull(5, "fix-login")];

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    let room = db::list_room_messages(mesh_id).unwrap();
    assert_eq!(room.len(), 1);
    assert_eq!(room[0].id, "pr-merged/5");
    assert_eq!(room[0].node_id, Some(node.id));
    assert_eq!(room[0].author, "fix-login");
    assert_eq!(room[0].kind, RoomMessageKind::Node);
    assert_eq!(room[0].at, ms(MERGED_AT));
    let promoted = stream()
        .into_iter()
        .find(|row| row.category == RelayCategory::PrMerged)
        .unwrap();
    assert_eq!(promoted.message.node_id, Some(node.id));
    assert_eq!(source.calls(), ["activity", "closed", "open"]);

    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "open"]);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
    assert_eq!(db::list_room_messages(mesh_id).unwrap(), room);
}

#[test]
fn a_node_that_left_its_branch_after_the_merge_is_still_credited() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_in_worktree(mesh_id, "main", "fix-login", SessionStatus::Idle);
    let mut source = Scripted::new(vec![changed(vec![merge(5)])]);
    source.closed = vec![merged_pull(5, "fix-login")];

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(
        credits(mesh_id),
        [("pr-merged/5".to_string(), Some(node.id))]
    );
}

#[test]
fn an_archived_node_is_credited_through_its_own_worktree_and_gains_no_open_card() {
    let _db = isolated();
    let mesh_id = mesh();
    let helper = node_in_worktree(mesh_id, "fix-login", "fix-login", SessionStatus::Archived);
    node_with(mesh_id, "main", SessionStatus::Archived);
    running_node(mesh_id, "elsewhere");
    let mut source = Scripted::new(vec![changed(vec![merge(5), merge(6)])]);
    source.closed = vec![merged_pull(5, "fix-login"), merged_pull(6, "main")];
    source.open = vec![open_pull(7, "fix-login")];

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(source.calls(), ["activity", "closed", "open"]);
    assert_eq!(
        credits(mesh_id),
        [
            ("pr-merged/5".to_string(), Some(helper.id)),
            ("pr-merged/6".to_string(), None),
        ]
    );
}

#[test]
fn an_archived_node_is_not_credited_for_the_branch_its_worktree_is_on_now() {
    let _db = isolated();
    let mesh_id = mesh();
    let helper = node_in_worktree(mesh_id, "main", "fix-login", SessionStatus::Archived);
    let mut source = Scripted::new(vec![changed(vec![merge(5), merge(6)])]);
    source.closed = vec![merged_pull(5, "fix-login"), merged_pull(6, "main")];

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(
        credits(mesh_id),
        [
            ("pr-merged/5".to_string(), Some(helper.id)),
            ("pr-merged/6".to_string(), None),
        ]
    );
}

#[test]
fn a_merge_goes_to_the_first_current_node_that_existed_when_it_merged() {
    let _db = isolated();
    let mesh_id = mesh();
    node_in_worktree(mesh_id, "helper", "fix-login", SessionStatus::Archived);
    let later = node_in_worktree(mesh_id, "later", "fix-login", SessionStatus::Idle);
    let first = node_in_worktree(mesh_id, "first", "fix-login", SessionStatus::Idle);
    node_in_worktree(mesh_id, "second", "fix-login", SessionStatus::Idle);
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET created_at = '2026-12-14 10:00:01' WHERE id = ?1",
            [later.id],
        )
        .unwrap();
    let mut source = Scripted::new(vec![changed(vec![merge(5)])]);
    source.closed = vec![merged_pull(5, "fix-login")];

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(
        credits(mesh_id),
        [("pr-merged/5".to_string(), Some(first.id))]
    );
}

#[test]
fn a_merge_from_another_repository_or_a_cloud_branch_is_credited_to_no_node() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    node_with(mesh_id, "cloud-fix", SessionStatus::Idle);
    let from = |number: i64, owner: &str| GitHubPullRequest {
        head_repo_owner: owner.to_string(),
        ..merged_pull(number, "fix-login")
    };
    let mut source = Scripted::new(vec![changed((5..=8).map(merge).collect())]);
    source.closed = vec![
        from(5, ""),
        from(6, "stranger"),
        from(7, "Acme"),
        merged_pull(8, "cloud-fix"),
    ];

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(
        credits(mesh_id),
        [
            ("pr-merged/5".to_string(), None),
            ("pr-merged/6".to_string(), None),
            ("pr-merged/7".to_string(), Some(node.id)),
            ("pr-merged/8".to_string(), None),
        ]
    );
}

#[test]
fn a_card_in_the_room_decides_before_the_branch_does() {
    let _db = isolated();
    let mesh_id = mesh();
    let opener = node_with(mesh_id, "opener", SessionStatus::Idle);
    let on_branch = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    for id in [format!("pr/{}/5", opener.id), "pr-closed/7".to_string()] {
        db::append_room_message(mesh_id, &card(&id, Some(&opener), 1), false, &[]).unwrap();
    }
    let mut source = Scripted::new(vec![changed((5..=7).map(merge).collect())]);
    source.closed = (5..=7)
        .map(|number| merged_pull(number, "fix-login"))
        .collect();

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(source.calls(), ["activity", "closed", "open"]);
    assert_eq!(
        credits(mesh_id),
        [
            ("pr-merged/5".to_string(), Some(opener.id)),
            ("pr-merged/6".to_string(), Some(on_branch.id)),
            ("pr-merged/7".to_string(), Some(opener.id)),
        ]
    );
}

#[test]
fn the_closed_feed_is_read_only_for_a_new_merge_a_node_could_have_made() {
    let _db = isolated();
    let mesh_id = mesh();
    let abandoned = item(
        8,
        "2026-12-14T09:00:00Z",
        serde_json::json!({ "pull_request": { "merged_at": null }, "closed_at": MERGED_AT }),
    );
    let old = merge_at(7, "2026-12-01T09:00:00Z");
    let mut source = Scripted::new(vec![
        changed(vec![merge(5)]),
        changed(vec![merge(5)]),
        changed(vec![merge(6)]),
        changed(vec![merge(6)]),
        changed(vec![old, abandoned]),
        RepoActivity::Unchanged,
    ]);
    source.closed = vec![merged_pull(6, "elsewhere")];
    let check = |known: Option<RepoWatch>| {
        let next = check_repo(&Stored, &source, mesh_id, known.as_ref(), false, ms(NOW)).unwrap();
        (source.calls(), next)
    };

    let (calls, watch) = check(None);
    assert_eq!(calls, ["activity"]);
    running_node(mesh_id, "fix-login");
    let (calls, watch) = check(Some(watch));
    assert_eq!(calls, ["activity", "open"]);
    let (calls, watch) = check(Some(watch));
    assert_eq!(calls, ["activity", "closed", "open"]);
    let (calls, watch) = check(Some(watch));
    assert_eq!(calls, ["activity", "open"]);
    let (calls, watch) = check(Some(watch));
    assert_eq!(calls, ["activity", "open"]);
    let (calls, _) = check(Some(watch));
    assert_eq!(calls, ["activity"]);
    assert_eq!(
        credits(mesh_id),
        [
            ("pr-merged/5".to_string(), None),
            ("pr-merged/6".to_string(), None),
        ]
    );
}

#[test]
fn a_merge_recorded_without_a_node_is_credited_in_place_on_the_first_check() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let recorded_at = ms(MERGED_AT) + 30_000;
    let recorded = |number: i64| {
        let mut row = card(&format!("pr-merged/{number}"), None, recorded_at);
        row.event = Some(RoomEvent::Pr);
        row.pr = Some(RoomPullRequest {
            number,
            url: format!("https://github.com/acme/demo/{number}"),
            title: format!("Item {number}"),
            state: RoomPullRequestState::Merged,
            draft: None,
        });
        row
    };
    let promoted = |number: i64| -> Vec<RelayMessage> {
        let id = format!("pr-merged/{number}");
        stream()
            .into_iter()
            .filter(|row| row.category == RelayCategory::PrMerged)
            .filter(|row| row.source_message_id.as_deref() == Some(id.as_str()))
            .collect()
    };
    for number in [5, 6] {
        Stored
            .post(mesh_id, recorded(number), false, Vec::new())
            .unwrap();
        let rows = promoted(number);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].message.node_id, None);
    }
    let uncredited = promoted(6);
    let mut source = Scripted::new(vec![
        changed(vec![merge(5), merge(6)]),
        changed(vec![merge(5), merge(6)]),
    ]);
    source.closed = vec![merged_pull(5, "fix-login"), merged_pull(6, "elsewhere")];

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(source.calls(), ["activity", "closed", "open"]);
    let room = db::list_room_messages(mesh_id).unwrap();
    assert_eq!(room.len(), 2);
    let credited = room.iter().find(|row| row.id == "pr-merged/5").unwrap();
    assert_eq!(credited.node_id, Some(node.id));
    assert_eq!(credited.author, "fix-login");
    assert_eq!(credited.kind, RoomMessageKind::Node);
    assert_eq!(credited.at, recorded_at);
    let other = room.iter().find(|row| row.id == "pr-merged/6").unwrap();
    assert_eq!(other, &recorded(6));
    let rows = promoted(5);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].message.node_id, Some(node.id));
    assert_eq!(rows[0].message.author, "fix-login");
    assert_eq!(rows[0].message.kind, RoomMessageKind::Node);
    assert_eq!(rows[0].message.at, recorded_at);
    assert_eq!(promoted(6), uncredited);
    let credited_stream = stream();
    relay::observe(&relay::ReplyWaiters::default(), mesh_id, &recorded(5)).unwrap();
    assert_eq!(stream(), credited_stream);

    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "open"]);
    assert_eq!(db::list_room_messages(mesh_id).unwrap(), room);
}

#[test]
fn a_merge_whose_closed_feed_failed_is_credited_at_the_next_check() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let mut source = Scripted::new(vec![changed(vec![merge(5)]), changed(vec![merge(5)])]);
    source.closed = vec![merged_pull(5, "fix-login")];
    source.pulls_fail = true;

    assert!(check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).is_err());
    assert!(credits(mesh_id).is_empty());
    source.pulls_fail = false;
    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(
        credits(mesh_id),
        [("pr-merged/5".to_string(), Some(node.id))]
    );
}

#[test]
fn a_repository_without_an_activity_list_credits_merges_from_the_feed_it_reads_anyway() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = running_node(mesh_id, "fix-login");
    let mut source = Scripted::new(vec![RepoActivity::Unavailable; 2]);
    source.closed = vec![merged_pull(5, "fix-login")];

    let mut known = None;
    for _ in 0..2 {
        let watch = check_repo(&Stored, &source, mesh_id, known.as_ref(), false, ms(NOW)).unwrap();
        known = Some(watch);
        assert_eq!(source.calls(), ["activity", "closed", "open"]);
        assert_eq!(
            credits(mesh_id),
            [("pr-merged/5".to_string(), Some(node.id))]
        );
    }
}

#[test]
fn a_repository_without_an_activity_list_reads_an_archived_node_only_for_a_new_merge() {
    let _db = isolated();
    let mesh_id = mesh();
    running_node(mesh_id, "fix-login");
    let archived = node_in_worktree(mesh_id, "helper", "helper", SessionStatus::Archived);
    let mut source = Scripted::new(vec![RepoActivity::Unavailable; 2]);
    source.closed = vec![merged_pull(5, "elsewhere")];
    let check = |known: Option<&RepoWatch>| {
        let next = check_repo(&Stored, &source, mesh_id, known, false, ms(NOW)).unwrap();
        let reads = source.branch_reads.take();
        let archived_reads = reads.iter().filter(|id| **id == archived.id).count();
        (archived_reads, next)
    };

    let (archived_reads, watch) = check(None);
    assert_eq!(archived_reads, 1);
    let (archived_reads, _) = check(Some(&watch));
    assert_eq!(archived_reads, 0);
}

#[test]
fn merges_missing_from_the_closed_feed_are_looked_up_five_at_a_time_until_github_answers() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let mut replies = vec![changed((11..=17).map(merge).collect())];
    replies.extend(vec![RepoActivity::Unchanged; 3]);
    let mut source = Scripted::new(replies);
    let head = |name: &str| Branch {
        name: name.to_string(),
        owner: Some("acme".to_string()),
    };
    source.heads = (12..=17)
        .map(|number| (number, head("elsewhere")))
        .collect();
    source.heads.insert(12, head("fix-login"));
    source.heads.insert(17, head("fix-login"));
    let credited = || -> Vec<String> {
        credits(mesh_id)
            .into_iter()
            .filter(|(_, credit)| *credit == Some(node.id))
            .map(|(id, _)| id)
            .collect()
    };

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(
        source.calls(),
        ["activity", "closed", "head 11", "head 12", "head 13", "head 14", "head 15", "open"]
    );
    assert_eq!(room_ids(mesh_id).len(), 7);
    assert_eq!(credited(), ["pr-merged/12"]);
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(
        source.calls(),
        ["activity", "closed", "head 16", "head 17", "head 11"]
    );
    assert_eq!(credited(), ["pr-merged/12", "pr-merged/17"]);
    source.heads.insert(11, head("fix-login"));
    let watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "closed", "head 11"]);
    assert_eq!(credited(), ["pr-merged/12", "pr-merged/17", "pr-merged/11"]);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
    assert_eq!(room_ids(mesh_id).len(), 7);
}

#[test]
fn a_merge_lookup_that_keeps_failing_stops_once_the_merge_is_three_days_old() {
    let _db = isolated();
    let mesh_id = mesh();
    node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let merged_at = "2026-12-14T11:30:00Z";
    let mut replies = vec![changed(vec![merge_at(5, merged_at)])];
    replies.extend(vec![RepoActivity::Unchanged; 4]);
    let source = Scripted::new(replies);
    let last_retry = ms(merged_at) + ACTIVITY_BACKFILL_MS;

    let mut watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity", "closed", "head 5", "open"]);
    for at in [ms(NOW), last_retry] {
        watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, at).unwrap();
        assert_eq!(source.calls(), ["activity", "closed", "head 5"]);
    }
    for at in [last_retry + 1, last_retry + 600_000] {
        watch = check_repo(&Stored, &source, mesh_id, Some(&watch), false, at).unwrap();
        assert_eq!(source.calls(), ["activity"]);
    }
    assert_eq!(credits(mesh_id), [("pr-merged/5".to_string(), None)]);
}

#[test]
fn an_old_merge_that_changed_again_does_not_read_the_closed_feed() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET created_at = '2026-11-01 08:00:00' WHERE id = ?1",
            [node.id],
        )
        .unwrap();
    let old = merge_at(5, "2026-12-01T09:00:00Z");
    let source = Scripted::new(vec![changed(vec![old])]);

    check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();

    assert_eq!(source.calls(), ["activity", "open"]);
}

#[test]
fn a_later_merge_whose_card_is_in_the_room_does_not_read_the_closed_feed() {
    let _db = isolated();
    let mesh_id = mesh();
    let node = node_with(mesh_id, "fix-login", SessionStatus::Idle);
    let source = Scripted::new(vec![RepoActivity::Unchanged, changed(vec![merge(5)])]);

    let watch = check_repo(&Stored, &source, mesh_id, None, false, ms(NOW)).unwrap();
    assert_eq!(source.calls(), ["activity"]);
    open_card(mesh_id, &node, 5);
    check_repo(&Stored, &source, mesh_id, Some(&watch), false, ms(NOW)).unwrap();

    assert_eq!(source.calls(), ["activity", "open"]);
    assert_eq!(
        credits(mesh_id),
        [("pr-merged/5".to_string(), Some(node.id))]
    );
}
