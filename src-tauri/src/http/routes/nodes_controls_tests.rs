use super::*;
use crate::agent::session_lifecycle::{self, DbOnlySink, HookSignalDetail, LifecycleKind};
use crate::models::SessionStatus;

fn request(id: i64, body: &str) -> ParsedRequest {
    ParsedRequest::test_post(&format!("/api/nodes/{id}/rename"), body.as_bytes())
        .with_ids(Some(id), None)
}

fn restart_request(id: i64) -> ParsedRequest {
    ParsedRequest::test_post(&format!("/api/nodes/{id}/restart"), b"{}").with_ids(Some(id), None)
}

fn make_node(mesh_id: i64, name: &str, provider: &str) -> crate::models::AgentNode {
    db::create_agent_node(db::NewAgentNode {
        mesh_id,
        name,
        path: "/tmp/mobile-controls",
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
    .unwrap()
}

fn body_text(response: &Response) -> String {
    String::from_utf8_lossy(response.body()).to_string()
}

#[tokio::test]
async fn rename_validates_with_the_desktop_sentences_and_returns_the_updated_node() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("rename-mesh", "/tmp/mobile-controls").unwrap();
    let node = make_node(mesh.id, "Old name", "claude");

    assert_eq!(
        rename(&request(0, r#"{"name":"New name"}"#))
            .await
            .status_code(),
        400
    );
    assert_eq!(
        rename(&request(node.id, "not json")).await.status_code(),
        400
    );

    let empty = rename(&request(node.id, r#"{"name":"   "}"#)).await;
    assert_eq!(empty.status_code(), 400);
    assert!(
        body_text(&empty).contains("name cannot be empty"),
        "expected the desktop validation sentence; got: {}",
        body_text(&empty)
    );

    let long = format!(r#"{{"name":"{}"}}"#, "x".repeat(81));
    let too_long = rename(&request(node.id, &long)).await;
    assert_eq!(too_long.status_code(), 400);
    assert!(
        body_text(&too_long).contains("name too long (max 80 chars)"),
        "expected the desktop validation sentence; got: {}",
        body_text(&too_long)
    );

    let renamed = rename(&request(node.id, r#"{"name":"  New name  "}"#)).await;
    assert_eq!(renamed.status_code(), 200);
    let parsed: serde_json::Value =
        serde_json::from_str(&body_text(&renamed)).expect("rename returns the updated node");
    assert_eq!(parsed["name"], "New name");
    assert_eq!(parsed["id"], node.id);
    assert_eq!(
        db::get_agent_node_by_id(node.id).unwrap().name,
        "New name",
        "the trimmed name is persisted"
    );

    let missing = rename(&request(9_999_999, r#"{"name":"Any"}"#)).await;
    assert_eq!(missing.status_code(), 404);
    assert!(body_text(&missing).contains("Node not found"));
}

#[tokio::test]
async fn restart_refuses_non_resumable_harnesses_with_the_desktop_sentence() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("restart-mesh", "/tmp/mobile-controls").unwrap();
    let terminal = make_node(mesh.id, "Terminal node", "terminal");

    assert_eq!(restart(&restart_request(0)).await.status_code(), 400);

    let missing = restart(&restart_request(9_999_999)).await;
    assert_eq!(missing.status_code(), 404);
    assert!(body_text(&missing).contains("Node not found"));

    let refused = restart(&restart_request(terminal.id)).await;
    assert_eq!(refused.status_code(), 409);
    assert!(
        body_text(&refused).contains("Terminal cannot resume an archived conversation."),
        "expected the desktop sentence; got: {}",
        body_text(&refused)
    );

    let unknown = make_node(mesh.id, "Future node", "harness-from-the-future");
    let refused = restart(&restart_request(unknown.id)).await;
    assert_eq!(refused.status_code(), 409);
    assert!(
        body_text(&refused).contains("does not know which agent harness"),
        "expected the desktop sentence; got: {}",
        body_text(&refused)
    );

    let claude = make_node(mesh.id, "Claude node", "claude");
    let unready = restart(&restart_request(claude.id)).await;
    assert_eq!(unready.status_code(), 503);
    assert!(body_text(&unready).contains("App not ready"));
}

#[tokio::test]
async fn restart_reports_a_failed_node_read_as_unavailable() {
    let _db = db::test_support::isolated();
    db::write_conn()
        .execute_batch("DROP TABLE agent_nodes")
        .unwrap();
    assert_eq!(restart(&restart_request(1)).await.status_code(), 503);
}

fn stored_node(name: &str, status: SessionStatus) -> i64 {
    let mesh = db::create_mesh(name, "/tmp/mobile-controls").unwrap();
    let node = make_node(mesh.id, name, "claude");
    db::update_agent_node_status(node.id, status).unwrap();
    node.id
}

async fn listed_row(node_id: i64) -> serde_json::Value {
    let response = list(&ParsedRequest::test_get("/api/nodes")).await;
    assert_eq!(response.status_code(), 200);
    let rows: Vec<serde_json::Value> = serde_json::from_str(&body_text(&response)).unwrap();
    rows.into_iter()
        .find(|row| row["id"] == node_id)
        .expect("the node list has the node")
}

async fn assert_the_phone_sees_an_ended_agent(node_id: i64, kind: &str) {
    let row = listed_row(node_id).await;
    assert_eq!(row["status"], "idle");
    assert_eq!(row["lifecycle"]["status"], "idle");
    assert_eq!(row["lifecycle"]["kind"], kind);

    let input = ParsedRequest::test_post(
        &format!("/api/nodes/{node_id}/input"),
        br#"{"seq":"continue\r"}"#,
    )
    .with_ids(Some(node_id), None);
    let refused = post_input(&input).await;
    assert_eq!(refused.status_code(), 503);
    assert!(
        body_text(&refused).contains("Agent not running"),
        "got: {}",
        body_text(&refused)
    );
}

#[tokio::test]
async fn an_agent_that_exited_cleanly_is_listed_as_ended_and_refuses_input() {
    let _db = db::test_support::isolated();
    let node_id = stored_node("exited-agent", SessionStatus::Ready);

    session_lifecycle::on_pty_eof(&DbOnlySink, node_id).unwrap();

    assert_the_phone_sees_an_ended_agent(node_id, "session_exited").await;
}

#[tokio::test]
async fn a_killed_agent_is_listed_as_ended_and_refuses_input() {
    let _db = db::test_support::isolated();
    let node_id = stored_node("killed-agent", SessionStatus::Running);

    crate::agent::process::kill_agent_blocking(node_id).unwrap();

    assert_the_phone_sees_an_ended_agent(node_id, "process_idle").await;
}

#[tokio::test]
async fn an_agent_a_circuit_step_set_to_idle_is_listed_without_a_lifecycle() {
    let _db = db::test_support::isolated();
    let node_id = stored_node("circuit-agent", SessionStatus::Running);
    let turn = HookSignalDetail::default();
    assert!(session_lifecycle::on_turn_completed(&DbOnlySink, node_id, &turn).unwrap());
    assert_eq!(
        listed_row(node_id).await["lifecycle"]["kind"],
        "turn_completed"
    );

    db::update_agent_node_status_inner(&db::write_conn(), node_id, SessionStatus::Idle).unwrap();

    let row = listed_row(node_id).await;
    assert_eq!(row["status"], "idle");
    assert!(row.get("lifecycle").is_none(), "got: {row}");
}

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

async fn assert_the_exit_is_listed_after(report: LifecycleKind, name: &str) {
    let node_id = stored_node(name, SessionStatus::Running);
    let detail = HookSignalDetail {
        kind: Some(report),
        ..Default::default()
    };
    let reported = match report {
        LifecycleKind::BackgroundRunning => {
            session_lifecycle::on_background_running(&DbOnlySink, node_id, &detail)
        }
        _ => session_lifecycle::on_attention_with_signal(&DbOnlySink, node_id, None, &detail),
    };
    assert!(reported.unwrap());
    assert_eq!(listed_row(node_id).await["lifecycle"]["kind"], name);

    session_lifecycle::on_pty_eof(&DbOnlySink, node_id).unwrap();

    let row = listed_row(node_id).await;
    assert_eq!(row["status"], "idle");
    assert!(row.get("lifecycle").is_none(), "got: {row}");
    assert_eq!(row["process_running"], false, "got: {row}");
}

#[tokio::test]
async fn an_agent_that_ended_at_a_question_is_listed_without_a_running_process() {
    let _db = db::test_support::isolated();
    assert_the_exit_is_listed_after(LifecycleKind::QuestionRequested, "question_requested").await;
}

#[tokio::test]
async fn an_agent_that_ended_at_a_permission_request_is_listed_without_a_running_process() {
    let _db = db::test_support::isolated();
    assert_the_exit_is_listed_after(LifecycleKind::PermissionRequested, "permission_requested")
        .await;
}

#[tokio::test]
async fn an_agent_that_ended_during_background_work_is_listed_without_a_running_process() {
    let _db = db::test_support::isolated();
    assert_the_exit_is_listed_after(LifecycleKind::BackgroundRunning, "background_running").await;
}

#[tokio::test]
async fn a_running_agent_a_circuit_step_set_to_idle_is_listed_with_its_process() {
    let _db = db::test_support::isolated();
    let node_id = stored_node("live-idle-agent", SessionStatus::Running);
    let _agent = LiveAgent::start(node_id);

    db::update_agent_node_status_inner(&db::write_conn(), node_id, SessionStatus::Idle).unwrap();

    let row = listed_row(node_id).await;
    assert_eq!(row["status"], "idle");
    assert_eq!(row["process_running"], true, "got: {row}");
}

#[tokio::test]
async fn the_rename_answer_says_whether_the_process_is_running() {
    let _db = db::test_support::isolated();
    let node_id = stored_node("renamed-agent", SessionStatus::Idle);
    let renamed = || async {
        let response = rename(&request(node_id, r#"{"name":"New name"}"#)).await;
        assert_eq!(response.status_code(), 200);
        serde_json::from_str::<serde_json::Value>(&body_text(&response)).unwrap()
    };

    assert_eq!(renamed().await["process_running"], false);

    let _agent = LiveAgent::start(node_id);
    assert_eq!(renamed().await["process_running"], true);
}
