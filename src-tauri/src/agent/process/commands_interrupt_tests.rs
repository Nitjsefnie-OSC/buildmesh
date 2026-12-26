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
