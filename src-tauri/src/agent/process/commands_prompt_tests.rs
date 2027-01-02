use super::super::tests::{capture_writes, node_row, wait_on};
use super::*;
use crate::agent::prompt_delivery::DeliveryStop;
use crate::agent::session_lifecycle::testing::RecordingSink;
use crate::agent::session_lifecycle::LifecycleKind;
use crate::models::SessionStatus;
use std::sync::mpsc::Receiver;

fn written(writes: &Receiver<Vec<u8>>) -> Vec<String> {
    writes
        .try_iter()
        .map(|bytes| String::from_utf8(bytes).unwrap())
        .collect()
}

fn accepted(submitted: bool) -> Result<InputOutcome, String> {
    Ok(InputOutcome::accepted(InputActivity {
        user_input: true,
        submitted,
    }))
}

fn waiting_on(node_id: i64) -> Option<LifecycleKind> {
    db::get_agent_node_by_id(node_id).unwrap().waiting_on()
}

#[test]
fn a_shell_and_a_person_driven_harness_receive_one_typed_line() {
    for provider in ["terminal", "freebuff"] {
        let _db = db::test_support::isolated();
        let node_id = node_row(provider, "/tmp/send-to-agent", SessionStatus::Ready);
        let registry = AgentProcessRegistry::new();
        let writes = capture_writes(&registry, node_id, 8);
        let line = typed_line(node_id, "carry on").unwrap().expect(provider);
        let outcome = registry.write_input(node_id, line.as_bytes());
        registry.kill_session(node_id);
        assert_eq!(outcome, accepted(true), "{provider}");
        assert_eq!(written(&writes), ["carry on\n"], "{provider}");
    }
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/send-to-agent", SessionStatus::Ready);
    assert_eq!(typed_line(node_id, "carry on"), Ok(None));
}

#[test]
fn an_agent_prompt_is_submitted_with_its_own_enter_and_resumes_the_node() {
    for (prompt, typed) in [
        ("split this", "split this"),
        ("split\nthis", "\x1b[200~split\nthis\x1b[201~"),
    ] {
        let _db = db::test_support::isolated();
        let node_id = node_row("claude", "/tmp/send-to-agent", SessionStatus::Running);
        wait_on(node_id, LifecycleKind::QuestionRequested);
        let registry = AgentProcessRegistry::new();
        let writes = capture_writes(&registry, node_id, 8);
        let sink = RecordingSink::new();
        let outcome = send_prompt_to_agent(&registry, &sink, node_id, prompt);
        registry.kill_session(node_id);

        assert_eq!(written(&writes), [typed, "\r"]);
        assert_eq!(outcome, accepted(true));
        assert_eq!(sink.attention_cleared(), [node_id]);
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].status, SessionStatus::Running);
        assert_eq!(
            db::get_agent_node_by_id(node_id).unwrap().status,
            SessionStatus::Running
        );
    }
}

#[test]
fn text_that_was_typed_but_not_submitted_is_reported_and_resumes_nothing() {
    let database = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/send-to-agent", SessionStatus::Ready);
    let registry = Arc::new(AgentProcessRegistry::new());
    let writes = capture_writes(&registry, node_id, 8);
    let handle = database.handle();
    let target = Arc::clone(&registry);
    let worker = std::thread::spawn(move || {
        let _db = db::test_support::adopt(&handle);
        let sink = RecordingSink::new();
        let outcome = send_prompt_to_agent(&target, &sink, node_id, "split this");
        (outcome, sink.effects())
    });
    let typed = writes
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    wait_on(node_id, LifecycleKind::PermissionRequested);
    let (outcome, effects) = worker.join().unwrap();
    registry.kill_session(node_id);

    assert_eq!(typed, b"split this");
    assert!(written(&writes).is_empty());
    assert_eq!(outcome, accepted(false));
    assert!(effects.is_empty(), "got: {effects:?}");
    assert_eq!(
        waiting_on(node_id),
        Some(LifecycleKind::PermissionRequested)
    );
}

#[test]
fn a_full_queue_refuses_the_text_or_leaves_it_unsubmitted() {
    let focus_report = "\x1b[I";
    for (queued, expected, sent) in [
        (true, Ok(InputOutcome::backpressured()), focus_report),
        (false, accepted(false), "split this"),
    ] {
        let _db = db::test_support::isolated();
        let node_id = node_row("claude", "/tmp/send-to-agent", SessionStatus::Ready);
        let registry = AgentProcessRegistry::new();
        let writes = capture_writes(&registry, node_id, 1);
        if queued {
            registry
                .write_input(node_id, focus_report.as_bytes())
                .unwrap();
        }
        let sink = RecordingSink::new();
        let outcome = send_prompt_to_agent(&registry, &sink, node_id, "split this");
        registry.kill_session(node_id);

        assert_eq!(outcome, expected);
        assert_eq!(written(&writes), [sent]);
        assert!(sink.effects().is_empty());
        assert_eq!(
            db::get_agent_node_by_id(node_id).unwrap().status,
            SessionStatus::Ready
        );
    }
}

#[test]
fn a_refused_prompt_names_its_reason_and_writes_nothing() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/send-to-agent", SessionStatus::Running);
    let registry = AgentProcessRegistry::new();
    let sink = RecordingSink::new();
    let send = || send_prompt_to_agent(&registry, &sink, node_id, "split this").unwrap_err();
    assert_eq!(send(), "Agent not running");

    let writes = capture_writes(&registry, node_id, 8);
    wait_on(node_id, LifecycleKind::PermissionRequested);
    let blocked = send();
    assert!(blocked.contains("permission request"), "got: {blocked}");
    assert!(written(&writes).is_empty());

    registry.write_input(node_id, b"draft").unwrap();
    let unsent = send();
    registry.kill_session(node_id);
    assert!(unsent.contains("unsent text"), "got: {unsent}");
    assert_eq!(written(&writes), ["draft"]);
    assert!(sink.effects().is_empty());
    assert_eq!(
        waiting_on(node_id),
        Some(LifecycleKind::PermissionRequested)
    );
}

#[test]
fn every_reason_for_typing_nothing_keeps_its_own_refusal() {
    let failed = |reason: &str| UnsentPrompt::Failed(reason.to_string());
    for (stop, permission_requested, expected) in [
        (
            Some(DeliveryStop::Superseded),
            true,
            UnsentPrompt::PermissionRequested,
        ),
        (
            Some(DeliveryStop::Superseded),
            false,
            UnsentPrompt::InputUnavailable(InputUnavailable::UnknownInput),
        ),
        (
            Some(DeliveryStop::TransportFailure(
                InputWriteError::Backpressured,
            )),
            false,
            UnsentPrompt::Backpressured,
        ),
        (
            Some(DeliveryStop::TransportFailure(InputWriteError::Closed)),
            false,
            failed("Agent not running"),
        ),
        (
            Some(DeliveryStop::ProcessExited),
            false,
            failed("Agent not running"),
        ),
        (
            Some(DeliveryStop::Unverified("database is locked".to_string())),
            false,
            failed("database is locked"),
        ),
        (None, false, failed("The prompt was not staged")),
    ] {
        let case = format!("{stop:?}, permission requested: {permission_requested}");
        assert_eq!(
            unsent_prompt(stop, permission_requested),
            expected,
            "{case}"
        );
    }
}

#[test]
fn a_prompt_to_an_agent_that_never_reported_its_start_is_sent_as_unverified() {
    let _db = db::test_support::isolated();
    let node_id = node_row("codex", "/tmp/send-to-agent", SessionStatus::Ready);
    let (registry, writes) = testing::capturing_registry(node_id);
    let sink = RecordingSink::new();
    let outcome = send_prompt_to_agent(&registry, &sink, node_id, "split this").unwrap();
    registry.kill_session(node_id);

    assert_eq!(written(&writes), ["split this", "\r"]);
    assert!(outcome.activity.submitted);
    assert!(outcome.unverified);
}

#[test]
fn a_prompt_to_an_agent_at_a_start_up_question_is_refused_and_asks_for_the_person() {
    let _db = db::test_support::isolated();
    let node_id = node_row("claude", "/tmp/send-to-agent", SessionStatus::Running);
    let (registry, writes) = testing::capturing_registry(node_id);
    registry.expect_start(node_id);
    let sink = RecordingSink::new();
    let hold = std::time::Duration::from_millis(200);
    let refused = send_prompt_within(&registry, &sink, node_id, "split this", hold);
    registry.kill_session(node_id);

    let reason = refused.unwrap_err();
    assert!(reason.contains("start-up question"), "got: {reason}");
    assert!(written(&writes).is_empty());
    assert_eq!(sink.attention_needed(), [node_id]);
}
