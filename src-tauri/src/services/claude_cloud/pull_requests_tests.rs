use super::*;
use crate::services::github::tests::{fake_server, Scripted};

const ID: &str = "session_01AbCdEfGhJkLmNpQrStUvWx";

pub(crate) fn pull(
    number: i64,
    head_repo: &str,
    branch: &str,
    sha: &str,
    body: &str,
) -> serde_json::Value {
    serde_json::json!({
        "number": number,
        "html_url": format!("https://github.com/acme/demo/pull/{number}"),
        "title": "Add a thing",
        "body": body,
        "draft": false,
        "state": "open",
        "user": { "login": "owner" },
        "head": {
            "ref": branch,
            "sha": sha,
            "repo": {
                "clone_url": format!("https://github.com/{head_repo}.git"),
                "owner": { "login": head_repo.split('/').next() }
            }
        }
    })
}

fn parsed(value: serde_json::Value) -> PullRequest {
    serde_json::from_value(value).unwrap()
}

fn linked(branch: &str) -> PullRequest {
    let body = crate::services::claude_cloud::session_url(ID);
    parsed(pull(7, "acme/demo", branch, "abc", &body))
}

fn offline() -> GitHubClient {
    GitHubClient::for_test("http://127.0.0.1:1", "fake-token").unwrap()
}

fn session(pr: &PullRequest, sessions: &MeshSessions) -> Option<String> {
    session_for_pr(&offline(), "acme", "demo", pr, sessions).unwrap()
}

#[test]
fn a_cloud_branch_with_a_link_is_a_cloud_pull_request() {
    let pr = linked("claude/thing");
    assert_eq!(session(&pr, &MeshSessions::default()).as_deref(), Some(ID));
}

#[test]
fn forks_drafts_and_local_branches_are_not_cloud_pull_requests() {
    let mut fork = linked("claude/thing");
    fork.head_repo_clone_url = "https://github.com/stranger/demo.git".into();
    assert_eq!(session(&fork, &MeshSessions::default()), None);

    let mut draft = linked("claude/thing");
    draft.draft = true;
    assert_eq!(session(&draft, &MeshSessions::default()), None);

    let local = MeshSessions {
        local_branches: HashSet::from(["claude/thing".to_string()]),
        ..Default::default()
    };
    assert_eq!(session(&linked("claude/thing"), &local), None);
}

#[test]
fn another_branch_name_counts_only_for_a_session_this_mesh_opened() {
    let pr = linked("feature/thing");
    assert_eq!(session(&pr, &MeshSessions::default()), None);
    let known = MeshSessions {
        cloud_ids: HashSet::from([ID.to_string()]),
        ..Default::default()
    };
    assert_eq!(session(&pr, &known).as_deref(), Some(ID));
}

#[test]
fn a_link_only_in_a_commit_message_is_found_and_read_once_per_head() {
    let commits = Box::leak(
        serde_json::json!([
            { "sha": "a1", "commit": { "message": "first" } },
            { "sha": "a2", "commit": { "message": format!("second\n\nClaude-Session: https://claude.ai/code/{ID}") } },
            { "sha": "a3", "commit": { "message": "third" } }
        ])
        .to_string()
        .into_boxed_str(),
    );
    let (base, count, server) = fake_server(vec![Scripted::Status(200, commits)]);
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();
    let pr = parsed(pull(8, "acme/demo", "claude/x", "commit-link-sha", ""));
    for _ in 0..2 {
        let found = session_for_pr(&client, "acme", "demo", &pr, &MeshSessions::default());
        assert_eq!(found.unwrap().as_deref(), Some(ID));
    }
    server.join().unwrap();
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn a_known_session_finds_its_own_open_pull_request() {
    let other = "https://claude.ai/code/session_01AAAAAAAAAAAAAAAAAAAAAA";
    let open = Box::leak(
        serde_json::json!([
            pull(1, "acme/demo", "claude/a", "s1", other),
            pull(
                2,
                "acme/demo",
                "claude/b",
                "s2",
                &crate::services::claude_cloud::session_url(ID)
            ),
        ])
        .to_string()
        .into_boxed_str(),
    );
    let (base, _, server) = fake_server(vec![Scripted::Status(200, open)]);
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();
    let found = find_open_pr_of_session(&client, "acme", "demo", ID).unwrap();
    server.join().unwrap();
    assert_eq!(found.map(|pr| pr.number), Some(2));
}

fn run(id: i64, sha: &str, finished: bool) -> EarlierRun {
    EarlierRun {
        id,
        identity: identity(7, sha),
        finished,
    }
}

#[test]
fn each_new_head_is_the_next_round_until_the_limit() {
    assert_eq!(
        next_round(7, "a", 2, &[]),
        Some(NextRound {
            round: 1,
            previous_run: None
        })
    );
    let first = [run(10, "a", true)];
    assert_eq!(next_round(7, "a", 2, &first), None, "same head");
    assert_eq!(
        next_round(7, "b", 2, &first),
        Some(NextRound {
            round: 2,
            previous_run: Some(10)
        })
    );
    let both = [run(10, "a", true), run(11, "b", true)];
    assert_eq!(next_round(7, "c", 2, &both), None, "limit reached");
}

#[test]
fn a_live_run_holds_back_the_next_and_other_pull_requests_do_not_count() {
    assert_eq!(next_round(7, "b", 3, &[run(10, "a", false)]), None);
    let other = EarlierRun {
        id: 3,
        identity: identity(77, "a"),
        finished: false,
    };
    assert_eq!(
        next_round(7, "a", 1, &[other]).map(|next| next.round),
        Some(1)
    );
}

#[test]
fn a_head_settles_only_after_it_stops_moving() {
    let mut seen = HashMap::new();
    let start = Instant::now();
    let key = (1, 7);
    assert!(!settle(&mut seen, key, "a", start));
    assert!(!settle(&mut seen, key, "b", start + SETTLE_TIME));
    assert!(!settle(&mut seen, key, "b", start + SETTLE_TIME));
    assert!(settle(&mut seen, key, "b", start + SETTLE_TIME * 2));
}

#[test]
fn a_local_node_opened_from_the_pull_request_takes_its_branch() {
    let mut node = AgentNode {
        branch: "claude/thing".into(),
        source_pr: Some(7),
        ..Default::default()
    };
    let taken = MeshSessions::from_nodes(std::slice::from_ref(&node));
    assert_eq!(session(&linked("claude/thing"), &taken), None);
    node.status = crate::models::SessionStatus::Archived;
    let released = MeshSessions::from_nodes(&[node]);
    assert!(session(&linked("claude/thing"), &released).is_some());
}
