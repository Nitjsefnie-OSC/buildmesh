use super::waiting_tests::ledger_statuses;
use super::*;
use crate::agent::process::tests::{capture_writes, node_row, wait_on};
use crate::agent::process::PROCESS_REGISTRY;
use crate::db;
use std::sync::mpsc::Receiver;

struct CapturedAgent {
    node_id: i64,
    writes: Receiver<Vec<u8>>,
}

impl CapturedAgent {
    fn start(node_id: i64) -> Self {
        Self {
            node_id,
            writes: capture_writes(&PROCESS_REGISTRY, node_id, 8),
        }
    }

    fn next_write(&self) -> String {
        let bytes = self.writes.recv_timeout(Duration::from_secs(5)).unwrap();
        String::from_utf8(bytes).unwrap()
    }

    fn written(&self) -> Vec<String> {
        self.writes
            .try_iter()
            .map(|bytes| String::from_utf8(bytes).unwrap())
            .collect()
    }
}

impl Drop for CapturedAgent {
    fn drop(&mut self) {
        PROCESS_REGISTRY.kill_session(self.node_id);
    }
}

fn drive(node_id: i64, prompt: &str) -> Result<DriveOutcome, DriveError> {
    drive_node_idempotent(
        &DbIdempotencyStore,
        &PtyDriver::new(RegistryTarget),
        node_id,
        "key",
        prompt,
    )
}

fn waiting_on(node_id: i64) -> Option<LifecycleKind> {
    db::get_agent_node_by_id(node_id).unwrap().waiting_on()
}

#[test]
fn a_prompt_is_typed_first_and_submitted_with_its_own_enter() {
    for (prompt, typed) in [
        ("work on issue 23", "work on issue 23"),
        ("line one\nline two", "\x1b[200~line one\nline two\x1b[201~"),
    ] {
        let _db = db::test_support::isolated();
        let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Ready);
        let agent = CapturedAgent::start(node_id);
        let outcome = drive(node_id, prompt);
        assert_eq!(agent.written(), [typed, "\r"]);
        assert_eq!(
            outcome,
            Ok(DriveOutcome {
                verdict: Verdict::Delivered,
                replayed: false
            })
        );
        assert_eq!(
            db::get_agent_node_by_id(node_id).unwrap().status,
            SessionStatus::Running
        );
    }
}

#[test]
fn a_permission_request_that_opens_after_the_text_was_typed_stops_the_enter() {
    let database = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Ready);
    let agent = CapturedAgent::start(node_id);
    let handle = database.handle();
    let worker = std::thread::spawn(move || {
        let _db = db::test_support::adopt(&handle);
        drive(node_id, "carry on")
    });
    let typed = agent.next_write();
    wait_on(node_id, LifecycleKind::PermissionRequested);
    let outcome = worker.join().unwrap();

    assert_eq!(typed, "carry on");
    assert!(agent.written().is_empty());
    assert_eq!(
        outcome,
        Ok(DriveOutcome {
            verdict: Verdict::Unverified,
            replayed: false
        })
    );
    assert_eq!(
        waiting_on(node_id),
        Some(LifecycleKind::PermissionRequested)
    );
    assert_eq!(ledger_statuses(), "unverified");

    assert_eq!(
        drive(node_id, "carry on"),
        Ok(DriveOutcome {
            verdict: Verdict::Unverified,
            replayed: true
        })
    );
    assert!(
        agent.written().is_empty(),
        "a retry must not type the text twice"
    );
}
