use super::waiting_tests::ledger_statuses;
use super::*;
use crate::agent::process::testing::insert_standin;
use crate::agent::process::tests::{capture_writes, node_row, wait_on};
use crate::agent::process::{send_prompt_to_agent, PROCESS_REGISTRY};
use crate::agent::session_lifecycle::testing::RecordingSink;
use crate::db;
use std::sync::mpsc::{Receiver, RecvTimeoutError};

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

fn outcome(verdict: Verdict, replayed: bool) -> Result<DriveOutcome, DriveError> {
    Ok(DriveOutcome { verdict, replayed })
}

#[test]
fn unsent_text_refuses_the_prompt_and_the_same_key_submits_once_it_is_cleared() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Running);
    wait_on(node_id, LifecycleKind::QuestionRequested);
    let agent = CapturedAgent::start(node_id);
    PROCESS_REGISTRY.write_input(node_id, b"draft").unwrap();
    assert_eq!(agent.next_write(), "draft");

    let refused = drive(node_id, "carry on");
    assert!(
        matches!(refused, Err(DriveError::UnsentInput(reason)) if reason.contains("unsent text")),
        "got: {refused:?}"
    );
    assert!(agent.written().is_empty());
    assert_eq!(waiting_on(node_id), Some(LifecycleKind::QuestionRequested));
    assert_eq!(ledger_statuses(), "");

    PROCESS_REGISTRY.write_input(node_id, b"\x03").unwrap();
    assert_eq!(agent.next_write(), "\x03");
    assert_eq!(
        drive(node_id, "carry on"),
        outcome(Verdict::Unverified, false)
    );
    assert_eq!(agent.written(), ["carry on", "\r"]);
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().status,
        SessionStatus::Running
    );
}

#[test]
fn a_prompt_is_submitted_after_a_person_pressed_escape() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Ready);
    let agent = CapturedAgent::start(node_id);
    PROCESS_REGISTRY.write_input(node_id, b"\x1b").unwrap();
    assert_eq!(
        drive(node_id, "carry on"),
        outcome(Verdict::Delivered, false)
    );
    assert_eq!(agent.written(), ["\x1b", "carry on", "\r"]);
}

#[test]
fn a_full_queue_refuses_the_prompt_and_the_same_key_submits_once_it_drains() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Ready);
    let agent = CapturedAgent {
        node_id,
        writes: capture_writes(&PROCESS_REGISTRY, node_id, 2),
    };
    let focus_report = "\x1b[I";
    for _ in 0..2 {
        PROCESS_REGISTRY
            .write_input(node_id, focus_report.as_bytes())
            .unwrap();
    }

    assert_eq!(drive(node_id, "carry on"), Err(DriveError::Backpressured));
    assert_eq!(agent.written(), [focus_report, focus_report]);
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().status,
        SessionStatus::Ready
    );
    assert_eq!(ledger_statuses(), "");

    assert_eq!(
        drive(node_id, "carry on"),
        outcome(Verdict::Delivered, false)
    );
    assert_eq!(agent.written(), ["carry on", "\r"]);
}

#[test]
fn a_refusal_found_after_the_first_checks_keeps_its_own_error() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Running);
    assert_eq!(
        RegistryTarget.submit_prompt(node_id, "carry on"),
        Err(DriveError::WriteFailed("Agent not running".to_string()))
    );

    let agent = CapturedAgent::start(node_id);
    wait_on(node_id, LifecycleKind::PermissionRequested);
    assert_eq!(
        RegistryTarget.submit_prompt(node_id, "carry on"),
        Err(DriveError::BlockedOnPermission)
    );
    assert!(agent.written().is_empty());
    assert_eq!(
        waiting_on(node_id),
        Some(LifecycleKind::PermissionRequested)
    );
}

#[test]
fn a_second_request_with_the_same_key_waits_for_the_delivery_and_replays_it() {
    let database = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Ready);
    let agent = CapturedAgent::start(node_id);
    let handle = database.handle();
    let first = std::thread::spawn(move || {
        let _db = db::test_support::adopt(&handle);
        drive(node_id, "carry on")
    });
    assert_eq!(agent.next_write(), "carry on");
    let second = drive(node_id, "carry on");

    assert_eq!(first.join().unwrap(), outcome(Verdict::Delivered, false));
    assert_eq!(second, outcome(Verdict::Delivered, true));
    assert_eq!(agent.written(), ["\r"]);
}

#[test]
fn a_plain_terminal_receives_one_line_and_keeps_its_status() {
    let _db = db::test_support::isolated();
    let node_id = node_row("terminal", "/tmp/drive-submit", SessionStatus::Idle);
    let agent = CapturedAgent::start(node_id);
    assert_eq!(
        drive(node_id, "ls -la"),
        outcome(Verdict::Unverified, false)
    );
    assert_eq!(agent.written(), ["ls -la\n"]);
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().status,
        SessionStatus::Idle
    );
}

fn expect_one_enter_and_nothing_after_it(agent: &CapturedAgent) {
    assert_eq!(agent.next_write(), "carry on");
    assert_eq!(agent.next_write(), "\r");
    assert_eq!(
        agent.writes.recv_timeout(Duration::from_secs(5)),
        Err(RecvTimeoutError::Timeout)
    );
}

#[test]
fn one_enter_submits_the_prompt_and_nothing_follows_it() {
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let _db = db::test_support::isolated();
            let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Running);
            let agent = CapturedAgent::start(node_id);
            drive(node_id, "carry on").unwrap();
            expect_one_enter_and_nothing_after_it(&agent);
        });
        scope.spawn(|| {
            let _db = db::test_support::isolated();
            let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Running);
            let agent = CapturedAgent::start(node_id);
            send_prompt_to_agent(
                &PROCESS_REGISTRY,
                &RecordingSink::new(),
                node_id,
                "carry on",
            )
            .unwrap();
            expect_one_enter_and_nothing_after_it(&agent);
        });
    });
}

#[test]
fn a_prompt_to_an_agent_that_never_reported_its_start_is_unverified() {
    let _db = db::test_support::isolated();
    let node_id = node_row("codex", "/tmp/drive-submit", SessionStatus::Ready);
    insert_standin(&PROCESS_REGISTRY, node_id);
    let first = drive(node_id, "carry on");
    PROCESS_REGISTRY.kill_session(node_id);
    assert_eq!(first, outcome(Verdict::Unverified, false));
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().status,
        SessionStatus::Running
    );
}

#[test]
fn a_start_up_question_refuses_the_prompt_and_asks_for_the_person() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/drive-submit", SessionStatus::Running);
    insert_standin(&PROCESS_REGISTRY, node_id);
    PROCESS_REGISTRY.expect_start(node_id);
    let hold = Duration::from_millis(200);
    let refused = submit_within(&RegistryTarget, node_id, "carry on", hold);
    PROCESS_REGISTRY.kill_session(node_id);
    assert!(
        matches!(refused, Err(DriveError::UnsentInput(reason)) if reason.contains("start-up question")),
        "got: {refused:?}"
    );
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().status,
        SessionStatus::AwaitingInput
    );
}
