use super::*;
use crate::agent::process::PROCESS_REGISTRY;
use crate::agent::session_lifecycle::{self, DbOnlySink, HookSignalDetail, LifecycleKind};
use crate::commands::coordinator::{generate_coordinator_read_token, set_coordinator_api_enabled};
use crate::http::response::Response;
use crate::http::router::{dispatch, DispatchResult, ParsedRequest};
use tokio::io::AsyncWriteExt;

const PROMPTLY: Duration = Duration::from_secs(5);

struct LiveAgent(i64);

impl LiveAgent {
    fn start(node_id: i64) -> Self {
        crate::agent::process::testing::insert_standin(&PROCESS_REGISTRY, node_id);
        Self(node_id)
    }
}

impl Drop for LiveAgent {
    fn drop(&mut self) {
        PROCESS_REGISTRY.kill_session(self.0);
    }
}

fn read_token() -> String {
    set_coordinator_api_enabled(true).unwrap();
    generate_coordinator_read_token().unwrap()
}

fn working_node(name: &str, provider: &str) -> i64 {
    let path = format!("/tmp/coordinator-wait-{name}");
    let mesh = db::create_mesh(name, &path).unwrap();
    let node = db::create_agent_node(db::NewAgentNode {
        mesh_id: mesh.id,
        name,
        path: &path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider,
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
    let node_id = db::test_support::unique_synthetic_node_id();
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET id = ?1 WHERE id = ?2",
            [node_id, node.id],
        )
        .unwrap();
    db::update_agent_node_status(node_id, SessionStatus::Running).unwrap();
    node_id
}

fn complete_turn(node_id: i64) {
    let detail = HookSignalDetail::default();
    assert!(session_lifecycle::on_turn_completed(&DbOnlySink, node_id, &detail).unwrap());
}

fn announce(node_id: i64) {
    let change = db::get_agent_node_by_id(node_id)
        .unwrap()
        .lifecycle
        .unwrap();
    events::emit(EventMsg::LifecycleChanged(Box::new(change)));
}

async fn request(token: String, node_id: i64, body: String) -> Response {
    let mut req = ParsedRequest::test_post(&format!("/nodes/{node_id}/wait"), body.as_bytes());
    req.headers = format!(
        "Host: localhost\r\nContent-Length: {}\r\nAuthorization: Bearer {token}\r\n",
        body.len()
    );
    match dispatch(req).await {
        DispatchResult::Http(response) => response,
        DispatchResult::Upgrade(_) => panic!("unexpected upgrade"),
    }
}

async fn wait(token: &str, node_id: i64, body: Value) -> (u16, Value) {
    let response = tokio::time::timeout(
        PROMPTLY,
        request(token.to_string(), node_id, body.to_string()),
    )
    .await
    .expect("the wait did not end");
    answer(&response)
}

fn answer(response: &Response) -> (u16, Value) {
    let body = serde_json::from_slice(response.body()).unwrap();
    (response.status_code(), body)
}

async fn open_waits(expected: usize) {
    tokio::time::timeout(PROMPTLY, async {
        while OPEN_WAITS.available_permits() != MAX_OPEN_WAITS - expected {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the number of open waits did not settle");
}

async fn hold(token: &str, node_id: i64) -> tokio::task::JoinHandle<Response> {
    let held = tokio::spawn(request(token.to_string(), node_id, String::new()));
    open_waits(1).await;
    held
}

async fn end_of(held: tokio::task::JoinHandle<Response>) -> (u16, Value) {
    let response = tokio::time::timeout(PROMPTLY, held)
        .await
        .expect("the wait did not end")
        .unwrap();
    open_waits(0).await;
    answer(&response)
}

#[tokio::test]
async fn a_held_wait_ends_when_the_turn_is_announced_and_does_not_poll() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("turn", "claude");
    let held = hold(&token, node_id).await;

    complete_turn(node_id);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!held.is_finished(), "the wait read the database in a loop");

    announce(node_id);
    let (status, body) = end_of(held).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["reason"], "turn_completed");
    assert_eq!(body["timed_out"], false);
    assert_eq!(body["node"]["id"], node_id);
    assert_eq!(body["node"]["status"], "ready");
}

#[tokio::test]
async fn a_wait_that_lost_events_reads_the_node_again() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("lagged", "claude");
    let held = hold(&token, node_id).await;

    complete_turn(node_id);
    for _ in 0..300 {
        events::emit(EventMsg::CircuitRunUpdated { run_id: None });
    }
    let (_, body) = end_of(held).await;
    assert_eq!(body["reason"], "turn_completed", "{body}");
}

#[tokio::test]
async fn the_cursor_of_a_prompt_catches_a_turn_that_ended_before_the_wait() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("cursor", "claude");
    complete_turn(node_id);
    let before = cursor(&db::get_agent_node_by_id(node_id).unwrap());
    let _agent = LiveAgent::start(node_id);

    let prompt = br#"{"prompt":"continue","idempotency_key":"k-wait-cursor"}"#;
    let sent = crate::http::routes::coordinator::prompt_body(node_id, prompt).await;
    let (status, sent) = answer(&sent);
    assert_eq!(status, 200, "{sent}");
    assert_eq!(sent["cursor"], before);
    let replay = crate::http::routes::coordinator::prompt_body(node_id, prompt).await;
    let (_, replay) = answer(&replay);
    assert_eq!(replay["replayed"], true);
    assert!(replay["cursor"].is_null(), "{replay}");

    session_lifecycle::on_user_submitted(&DbOnlySink, node_id).unwrap();
    complete_turn(node_id);
    let (_, ended) = wait(&token, node_id, json!({ "after": before })).await;
    assert_eq!(ended["reason"], "turn_completed", "{ended}");
    assert_eq!(ended["timed_out"], false);

    let again = json!({ "after": ended["cursor"], "timeout_seconds": 1 });
    let (status, late) = wait(&token, node_id, again).await;
    assert_eq!(status, 200);
    assert_eq!(late["reason"], "timeout", "{late}");
    assert_eq!(late["timed_out"], true);
    assert_eq!(late["cursor"], ended["cursor"]);
}

#[tokio::test]
async fn a_prompt_whose_cursor_cannot_be_read_is_a_503_and_sends_nothing() {
    let _serial = db::test_support::shared_global_db();
    let node_id = working_node("unread", "claude");
    complete_turn(node_id);
    let before = cursor(&db::get_agent_node_by_id(node_id).unwrap());
    let _agent = LiveAgent::start(node_id);
    let prompt = br#"{"prompt":"continue","idempotency_key":"k-wait-unread"}"#;

    let busy = {
        let _db = db::test_support::isolated();
        let _held = db::test_support::saturate_readers();
        crate::http::routes::coordinator::prompt_body(node_id, prompt).await
    };
    assert_eq!(busy.status_code(), 503, "{:?}", answer(&busy));

    let sent = crate::http::routes::coordinator::prompt_body(node_id, prompt).await;
    let (status, sent) = answer(&sent);
    assert_eq!(status, 200, "{sent}");
    assert_eq!(sent["replayed"], false, "the refused request was recorded");
    assert_eq!(sent["cursor"], before);

    db::write_conn()
        .execute("DELETE FROM agent_nodes WHERE id = ?1", [node_id])
        .unwrap();
    let replay = crate::http::routes::coordinator::prompt_body(node_id, prompt).await;
    let (status, replay) = answer(&replay);
    assert_eq!(status, 200, "{replay}");
    assert_eq!(replay["replayed"], true);
    assert!(replay["cursor"].is_null(), "{replay}");
}

#[tokio::test]
async fn access_is_checked_off_the_runtime_on_entry_and_on_every_wake() {
    let _serial = db::test_support::shared_global_db();
    let node_id = working_node("threads", "claude");
    let checks = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = Arc::clone(&checks);
    let denied = move || {
        seen.lock().unwrap().push(std::thread::current().id());
        None::<()>
    };
    let gone = Arc::new(Notify::new());
    let held = tokio::spawn(for_node(node_id, Wait::default(), gone, denied));
    open_waits(1).await;
    complete_turn(node_id);
    wake();
    let ended = tokio::time::timeout(PROMPTLY, held).await.unwrap().unwrap();
    assert!(!ended.unwrap().timed_out);

    let checks = checks.lock().unwrap();
    assert!(checks.len() >= 2, "{checks:?}");
    let runtime = std::thread::current().id();
    assert!(!checks.contains(&runtime), "a check ran on the runtime");
}

#[tokio::test]
async fn the_reason_is_what_the_harness_reported_and_never_a_guess() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("reason", "claude");
    for (kind, reason) in [
        (LifecycleKind::PermissionRequested, "permission_requested"),
        (LifecycleKind::QuestionRequested, "question_requested"),
        (LifecycleKind::InputRequired, "input_required"),
    ] {
        let detail = HookSignalDetail {
            kind: Some(kind),
            ..Default::default()
        };
        session_lifecycle::on_attention_with_signal(&DbOnlySink, node_id, None, &detail).unwrap();
        let (_, body) = wait(&token, node_id, json!({})).await;
        assert_eq!(body["reason"], reason, "{body}");
    }
    for (status, reason) in [
        (SessionStatus::AwaitingInput, "input_required"),
        (SessionStatus::Error, "error"),
    ] {
        db::update_agent_node_status(node_id, status).unwrap();
        let (_, body) = wait(&token, node_id, json!({})).await;
        assert_eq!(body["reason"], reason, "{body}");
    }
    let until = json!({ "until": ["ready"], "timeout_seconds": 1 });
    let (_, body) = wait(&token, node_id, until).await;
    assert_eq!(body["reason"], "timeout", "{body}");
}

#[tokio::test]
async fn a_node_without_a_lifecycle_signal_answers_at_once() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let shell = working_node("shell", "terminal");
    let unseen = working_node("unseen", "claude");
    db::update_agent_node_signal_health(unseen, Some(SignalHealth::Unavailable)).unwrap();
    for node_id in [shell, unseen] {
        let (status, body) = wait(&token, node_id, json!({})).await;
        assert_eq!(status, 200);
        assert_eq!(body["reason"], "no_lifecycle_signal", "{body}");
        assert_eq!(body["timed_out"], false);
    }
}

#[tokio::test]
async fn at_the_limit_a_further_wait_is_refused_and_other_requests_succeed() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let working = working_node("limit", "claude");
    let ready = working_node("limit-ready", "claude");
    complete_turn(ready);
    let _all = OPEN_WAITS
        .acquire_many(MAX_OPEN_WAITS as u32)
        .await
        .unwrap();

    let refused = request(token.clone(), working, String::new()).await;
    assert_eq!(refused.header("Retry-After"), Some("5"));
    let (status, body) = answer(&refused);
    assert_eq!(status, 429);
    let error = body["error"].as_str().unwrap();
    assert!(error.starts_with("too_many_waits: "), "{error}");

    let (status, _) = wait(&token, ready, json!({})).await;
    assert_eq!(status, 200, "an answer that is there needs no place");
    let listed = crate::http::routes::coordinator::list_nodes_json().await;
    assert_eq!(listed.unwrap().status_code(), 200);
}

#[tokio::test]
async fn a_revoked_token_and_a_closed_node_end_their_waits() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("revoked", "claude");
    let held = hold(&token, node_id).await;
    let token = generate_coordinator_read_token().unwrap();
    assert_eq!(end_of(held).await.0, 401);

    let held = hold(&token, node_id).await;
    crate::services::agent_node::delete(node_id, false).unwrap();
    assert_eq!(end_of(held).await.0, 404);
}

#[tokio::test]
async fn a_client_that_disconnects_frees_its_place() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("gone", "claude");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, peer)) = listener.accept().await {
            crate::http::server::handle_connection(crate::http::MaybeTls::Plain(stream), peer)
                .await;
        }
    });
    for trailing in ["", "\r\n"] {
        let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
        let head = format!(
            "POST /nodes/{node_id}/wait HTTP/1.1\r\nHost: localhost\r\n\
             Authorization: Bearer {token}\r\nContent-Length: 2\r\n\r\n{{}}{trailing}"
        );
        client.write_all(head.as_bytes()).await.unwrap();
        open_waits(1).await;
        drop(client);
        open_waits(0).await;
    }
}

#[tokio::test]
async fn a_malformed_wait_is_a_400_and_an_unknown_node_a_404() {
    let _serial = db::test_support::shared_global_db();
    let token = read_token();
    let node_id = working_node("malformed", "claude");
    for body in [
        r#"{"until":["finished"]}"#,
        r#"{"until":[]}"#,
        r#"{"timeout_seconds":-1}"#,
        r#"{"timeout_seconds":0}"#,
        "wait",
    ] {
        let refused = request(token.clone(), node_id, body.to_string()).await;
        assert_eq!(refused.status_code(), 400, "{body}");
    }
    let unknown = db::test_support::unique_synthetic_node_id();
    assert_eq!(wait(&token, unknown, json!({})).await.0, 404);
}
