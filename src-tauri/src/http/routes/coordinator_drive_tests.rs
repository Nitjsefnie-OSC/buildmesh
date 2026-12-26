use crate::agent::process::PROCESS_REGISTRY;
use crate::agent::session_lifecycle::{self, DbOnlySink, HookSignalDetail, LifecycleKind};
use crate::db;
use crate::http::response::Response;
use crate::models::SessionStatus;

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

fn node_at_a_permission_request(path: &str) -> i64 {
    let mesh = db::create_mesh("coordinator-drive", path).unwrap();
    let node = db::create_agent_node(db::NewAgentNode {
        mesh_id: mesh.id,
        name: "coordinator-drive",
        path,
        branch: "main",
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
    let node_id = db::test_support::unique_synthetic_node_id();
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET id = ?1 WHERE id = ?2",
            [node_id, node.id],
        )
        .unwrap();
    db::update_agent_node_status(node_id, SessionStatus::Running).unwrap();
    let detail = HookSignalDetail {
        kind: Some(LifecycleKind::PermissionRequested),
        ..Default::default()
    };
    assert!(
        session_lifecycle::on_attention_with_signal(&DbOnlySink, node_id, None, &detail).unwrap()
    );
    node_id
}

async fn send(node_id: i64) -> (Response, serde_json::Value) {
    let body = br#"{"prompt":"continue","idempotency_key":"k-permission"}"#;
    let response = super::prompt_body(node_id, body).await;
    let json = serde_json::from_slice(response.body()).unwrap();
    (response, json)
}

#[tokio::test]
async fn a_node_at_a_permission_request_answers_409_and_the_same_key_works_afterwards() {
    let _serial = db::test_support::shared_global_db();
    let node_id = node_at_a_permission_request("/tmp/coordinator-drive");
    let _agent = LiveAgent::start(node_id);
    let untouched = PROCESS_REGISTRY.input_stamp(node_id);
    assert!(untouched.is_some());

    let (refused, body) = send(node_id).await;
    assert_eq!(refused.status_code(), 409, "got: {body}");
    let error = body["error"].as_str().unwrap();
    assert!(error.starts_with("blocked_on_permission: "), "got: {error}");
    assert_eq!(refused.header("Retry-After"), None);
    assert_eq!(PROCESS_REGISTRY.input_stamp(node_id), untouched);
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().status,
        SessionStatus::AwaitingInput
    );

    session_lifecycle::on_user_submitted(&DbOnlySink, node_id).unwrap();
    let (sent, body) = send(node_id).await;
    assert_eq!(sent.status_code(), 200, "got: {body}");
    assert_eq!(body["verdict"], "unverified");
    assert_eq!(body["replayed"], false);
    assert_ne!(PROCESS_REGISTRY.input_stamp(node_id), untouched);
}

#[tokio::test]
async fn a_node_with_unsent_text_answers_409_and_the_same_key_works_afterwards() {
    let _serial = db::test_support::shared_global_db();
    let node_id = node_at_a_permission_request("/tmp/coordinator-unsent-text");
    session_lifecycle::on_user_submitted(&DbOnlySink, node_id).unwrap();
    let _agent = LiveAgent::start(node_id);
    PROCESS_REGISTRY.write_input(node_id, b"draft").unwrap();

    let (refused, body) = send(node_id).await;
    assert_eq!(refused.status_code(), 409, "got: {body}");
    let error = body["error"].as_str().unwrap();
    assert!(
        error.starts_with("unsent_input: nothing was written; "),
        "got: {error}"
    );
    assert!(error.contains("may hold unsent text"), "got: {error}");
    assert_eq!(refused.header("Retry-After"), None);

    PROCESS_REGISTRY.write_input(node_id, b"\x03").unwrap();
    let (sent, body) = send(node_id).await;
    assert_eq!(sent.status_code(), 200, "got: {body}");
    assert_eq!(body["replayed"], false);
}
