use super::super::tests::{node_row, wait_for, wait_on};
use super::*;
use crate::agent::session_lifecycle::LifecycleKind;
use crate::models::SessionStatus;
use crate::services::transcript_reader::readers::claude_code;
use std::time::{Duration, SystemTime};

const SESSION: &str = "dismissed-session";

fn record_interruption(node_id: i64) {
    let node = db::get_agent_node_by_id(node_id).unwrap();
    let directory = crate::coordinator::enrichment::transcript_dir(&node);
    let path = claude_code::transcript_path(SESSION, &directory).unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let record = serde_json::json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": [{"type": "text", "text": "[Request interrupted by user for tool use]"}]
        }
    });
    std::fs::write(&path, format!("{record}\n")).unwrap();
    std::fs::File::options()
        .append(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() + Duration::from_secs(1))
        .unwrap();
}

#[test]
fn dismissing_a_permission_request_leaves_the_node_ready() {
    let _serial = db::test_support::shared_global_db();
    let home = tempfile::tempdir().unwrap();
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let home_os = home.path().as_os_str();
    crate::env::with_env_vars(
        &[("HOME", Some(home_os)), ("USERPROFILE", Some(home_os))],
        || {
            let node_id = node_row(
                "anthropic",
                home.path().to_str().unwrap(),
                SessionStatus::Running,
            );
            db::update_cli_session_id(node_id, SESSION).unwrap();
            wait_on(node_id, LifecycleKind::PermissionRequested);

            watch_for_interrupt(node_id, b"\x1b");
            record_interruption(node_id);

            wait_for(
                || db::get_agent_node_by_id(node_id).unwrap().status == SessionStatus::Ready,
                "the dismissed permission request to settle",
            );
            assert_eq!(
                db::get_agent_node_by_id(node_id).unwrap().waiting_on(),
                None
            );
        },
    );
}

fn observed(node_id: i64) -> Option<InterruptibleTurn> {
    interruptible_turn(node_id).map(|(turn, _)| turn)
}

fn status_and_wait(node_id: i64) -> (SessionStatus, Option<LifecycleKind>) {
    let node = db::get_agent_node_by_id(node_id).unwrap();
    (node.status, node.waiting_on())
}

#[test]
fn only_a_running_turn_or_a_permission_request_can_be_interrupted() {
    let _db = db::test_support::isolated();
    let node_id = node_row("anthropic", "/tmp/interrupt", SessionStatus::Running);
    assert_eq!(
        observed(node_id).unwrap().status,
        SessionStatus::Running,
        "a running turn"
    );
    for kind in [
        LifecycleKind::QuestionRequested,
        LifecycleKind::InputRequired,
        LifecycleKind::Error,
    ] {
        a_new_turn(node_id);
        wait_on(node_id, kind);
        assert_eq!(status_and_wait(node_id).1, Some(kind));
        assert_eq!(observed(node_id), None, "{kind:?}");
    }
    a_new_turn(node_id);
    wait_on(node_id, LifecycleKind::PermissionRequested);
    assert_eq!(
        observed(node_id).unwrap().status,
        SessionStatus::AwaitingInput,
        "a permission request"
    );
    for status in [
        SessionStatus::Ready,
        SessionStatus::Idle,
        SessionStatus::AwaitingInput,
    ] {
        db::update_agent_node_status(node_id, status).unwrap();
        assert_eq!(observed(node_id), None, "{status:?} without a request");
    }
}

fn a_second_permission_request(node_id: i64) {
    wait_on(node_id, LifecycleKind::PermissionRequested);
}

fn a_question(node_id: i64) {
    wait_on(node_id, LifecycleKind::QuestionRequested);
}

fn a_new_turn(node_id: i64) {
    session_lifecycle::on_user_submitted(&session_lifecycle::DbOnlySink, node_id).unwrap();
}

#[test]
fn a_dismissal_settles_only_the_permission_request_it_observed() {
    for follow_up in [a_second_permission_request, a_question, a_new_turn] {
        let _db = db::test_support::isolated();
        let node_id = node_row("anthropic", "/tmp/interrupt", SessionStatus::Running);
        wait_on(node_id, LifecycleKind::PermissionRequested);
        let dismissed = observed(node_id).unwrap();
        assert!(matches!(
            probe_interrupt(node_id, &dismissed, |_| false),
            InterruptProbe::NotYet
        ));
        assert!(matches!(
            probe_interrupt(node_id, &dismissed, |_| true),
            InterruptProbe::Recorded
        ));

        follow_up(node_id);
        let current = status_and_wait(node_id);
        assert!(matches!(
            probe_interrupt(node_id, &dismissed, |_| true),
            InterruptProbe::Moved
        ));
        let sink = session_lifecycle::DbOnlySink;
        assert_eq!(settle_interrupt(&sink, node_id, &dismissed), Ok(false));
        assert_eq!(status_and_wait(node_id), current);
    }
}

#[test]
fn settling_a_dismissed_permission_request_clears_it_from_the_row_and_the_clients() {
    let _db = db::test_support::isolated();
    let node_id = node_row("anthropic", "/tmp/interrupt", SessionStatus::Running);
    wait_on(node_id, LifecycleKind::PermissionRequested);
    db::persist_semantic_turn(node_id, Some("{}")).unwrap();
    let dismissed = observed(node_id).unwrap();

    let sink = session_lifecycle::DbOnlySink;
    assert_eq!(settle_interrupt(&sink, node_id, &dismissed), Ok(true));
    assert_eq!(status_and_wait(node_id), (SessionStatus::Ready, None));
    assert!(db::list_semantic_turns().unwrap().is_empty());

    let sink = session_lifecycle::testing::RecordingSink::with_status(SessionStatus::AwaitingInput);
    assert_eq!(settle_interrupt(&sink, node_id, &dismissed), Ok(true));
    assert_eq!(sink.attention_cleared(), [node_id]);
    let events = sink.lifecycle_changed();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].status, SessionStatus::Ready);
    assert_eq!(events[0].kind, LifecycleKind::TurnCompleted);
}
