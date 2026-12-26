use super::*;
use crate::agent::process::{InputDisposition, PROCESS_REGISTRY};
use crate::agent::session_lifecycle::{self, DbOnlySink, HookSignalDetail};
use crate::db;
use std::cell::{Cell, RefCell};

const NODE: i64 = 7;
const PROMPT: &str = "work on issue 23";

type NodeState = (SessionStatus, Option<LifecycleKind>);

struct WaitingTarget {
    state: Cell<NodeState>,
    state_after_a_read: Cell<Option<NodeState>>,
    backpressured: Cell<bool>,
    writes: RefCell<Vec<(i64, String)>>,
    cleared: RefCell<Vec<i64>>,
}

impl DriveTarget for WaitingTarget {
    fn is_live(&self, _node_id: i64) -> bool {
        true
    }
    fn status(&self, node_id: i64) -> Option<SessionStatus> {
        self.status_and_wait(node_id).map(|(status, _)| status)
    }
    fn status_and_wait(&self, _node_id: i64) -> Option<NodeState> {
        let read = self.state.get();
        if let Some(next) = self.state_after_a_read.take() {
            self.state.set(next);
        }
        Some(read)
    }
    fn is_plain_terminal(&self, _node_id: i64) -> bool {
        false
    }
    fn write_prompt(&self, node_id: i64, payload: &str) -> Result<InputDisposition, String> {
        if self.backpressured.get() {
            return Ok(InputDisposition::Backpressured);
        }
        self.writes
            .borrow_mut()
            .push((node_id, payload.to_string()));
        Ok(InputDisposition::Accepted)
    }
    fn clear_attention(&self, node_id: i64) {
        self.cleared.borrow_mut().push(node_id);
    }
}

fn driver(status: SessionStatus, waiting_on: Option<LifecycleKind>) -> PtyDriver<WaitingTarget> {
    PtyDriver::new(WaitingTarget {
        state: Cell::new((status, waiting_on)),
        state_after_a_read: Cell::new(None),
        backpressured: Cell::new(false),
        writes: RefCell::default(),
        cleared: RefCell::default(),
    })
}

fn drive(driver: &PtyDriver<WaitingTarget>) -> Result<DriveOutcome, DriveError> {
    drive_node_idempotent(&DbIdempotencyStore, driver, NODE, "key", PROMPT)
}

pub(super) fn ledger_statuses() -> String {
    db::write_conn()
        .query_row(
            "SELECT COALESCE(GROUP_CONCAT(status), '') FROM coordinator_drive_prompts",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn a_permission_request_refuses_the_prompt_and_keeps_attention() {
    let driver = driver(
        SessionStatus::AwaitingInput,
        Some(LifecycleKind::PermissionRequested),
    );
    assert_eq!(
        driver.send_prompt(NODE, PROMPT),
        Err(DriveError::BlockedOnPermission)
    );
    assert!(driver.target.writes.borrow().is_empty());
    assert!(driver.target.cleared.borrow().is_empty());
}

#[test]
fn one_read_decides_even_when_the_node_changes_right_after_it() {
    let driver = driver(
        SessionStatus::AwaitingInput,
        Some(LifecycleKind::PermissionRequested),
    );
    driver
        .target
        .state_after_a_read
        .set(Some((SessionStatus::AwaitingInput, None)));
    assert_eq!(
        driver.send_prompt(NODE, PROMPT),
        Err(DriveError::BlockedOnPermission)
    );
    assert!(driver.target.writes.borrow().is_empty());
}

#[test]
fn a_key_refused_at_a_permission_request_delivers_once_it_is_answered() {
    let _db = db::test_support::isolated();
    let driver = driver(
        SessionStatus::AwaitingInput,
        Some(LifecycleKind::PermissionRequested),
    );
    assert_eq!(drive(&driver), Err(DriveError::BlockedOnPermission));
    assert_eq!(ledger_statuses(), "", "the refused claim is released");

    driver.target.state.set((SessionStatus::Ready, None));
    assert_eq!(
        drive(&driver),
        Ok(DriveOutcome {
            verdict: Verdict::Delivered,
            replayed: false
        })
    );
    assert_eq!(driver.target.writes.borrow().len(), 1);
}

#[test]
fn a_ready_node_is_delivered_and_written() {
    let driver = driver(SessionStatus::Ready, None);
    let prior = driver.send_prompt(NODE, PROMPT).unwrap();
    assert_eq!(prior, SessionStatus::Ready);
    assert_eq!(driver.verify_delivery(prior), Verdict::Delivered);
    assert_eq!(
        *driver.target.writes.borrow(),
        vec![(NODE, "work on issue 23\n".to_string())],
        "the prompt is submitted with a trailing newline"
    );
    assert_eq!(*driver.target.cleared.borrow(), vec![NODE]);
}

#[test]
fn a_wait_that_is_not_a_permission_request_is_written_but_unverified() {
    for waiting_on in [
        Some(LifecycleKind::QuestionRequested),
        Some(LifecycleKind::InputRequired),
        Some(LifecycleKind::Error),
        Some(LifecycleKind::SignalUnavailable),
        None,
    ] {
        let driver = driver(SessionStatus::AwaitingInput, waiting_on);
        let prior = driver.send_prompt(NODE, PROMPT).unwrap();
        assert_eq!(driver.target.writes.borrow().len(), 1, "{waiting_on:?}");
        assert_eq!(*driver.target.cleared.borrow(), vec![NODE]);
        assert_eq!(
            driver.verify_delivery(prior),
            Verdict::Unverified,
            "{waiting_on:?}"
        );
    }
}

#[test]
fn only_a_ready_node_maps_to_delivered() {
    let driver = driver(SessionStatus::Ready, None);
    for (prior, verdict) in [
        (SessionStatus::Ready, Verdict::Delivered),
        (SessionStatus::AwaitingInput, Verdict::Unverified),
        (SessionStatus::Running, Verdict::Unverified),
        (SessionStatus::Idle, Verdict::Unverified),
    ] {
        assert_eq!(driver.verify_delivery(prior), verdict, "{prior:?}");
    }
}

#[test]
fn the_same_key_twice_writes_once_and_replays_the_verdict() {
    let _db = db::test_support::isolated();
    let driver = driver(SessionStatus::Ready, None);
    for replayed in [false, true] {
        assert_eq!(
            drive(&driver),
            Ok(DriveOutcome {
                verdict: Verdict::Delivered,
                replayed
            })
        );
    }
    assert_eq!(
        driver.target.writes.borrow().len(),
        1,
        "a duplicate key must not send the prompt a second time"
    );
}

#[test]
fn a_backpressured_drive_releases_its_claim_and_the_retry_delivers() {
    let _db = db::test_support::isolated();
    let driver = driver(SessionStatus::Ready, None);
    driver.target.backpressured.set(true);
    assert_eq!(drive(&driver), Err(DriveError::Backpressured));
    assert!(
        driver.target.cleared.borrow().is_empty(),
        "a prompt that was never queued must not clear the node's attention"
    );
    assert_eq!(ledger_statuses(), "", "the pending claim is released");

    driver.target.backpressured.set(false);
    assert_eq!(
        drive(&driver),
        Ok(DriveOutcome {
            verdict: Verdict::Delivered,
            replayed: false
        })
    );
    assert_eq!(driver.target.writes.borrow().len(), 1);
}

#[test]
fn releasing_a_claim_leaves_a_finalized_row() {
    let _db = db::test_support::isolated();
    drive(&driver(SessionStatus::Ready, None)).unwrap();
    assert_eq!(ledger_statuses(), "delivered");

    DbIdempotencyStore.release_claim(NODE, "key");
    assert_eq!(ledger_statuses(), "delivered");
}

struct RendezvousStore {
    ticker_done: std::sync::mpsc::Receiver<()>,
}

impl IdempotencyStore for RendezvousStore {
    fn claim(&self, _node_id: i64, _key: &str, _hash: &str) -> Result<ClaimOutcome, DriveError> {
        self.ticker_done
            .recv_timeout(Duration::from_secs(5))
            .map(|()| ClaimOutcome::Claimed)
            .map_err(|_| {
                DriveError::LedgerUnavailable(
                    "runtime never polled the concurrent task".to_string(),
                )
            })
    }
    fn finalize(&self, _node_id: i64, _key: &str, _verdict: Verdict) {}
    fn release_claim(&self, _node_id: i64, _key: &str) {}
}

struct ReadyDriver;

impl AgentDriver for ReadyDriver {
    fn send_prompt(&self, _node_id: i64, _prompt: &str) -> Result<SessionStatus, DriveError> {
        Ok(SessionStatus::Ready)
    }
}

#[test]
fn a_parked_drive_does_not_stall_the_async_runtime() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (tx, ticker_done) = std::sync::mpsc::channel();

    let (outcome, ticks) = rt.block_on(async {
        let drive = drive_off_runtime(
            RendezvousStore { ticker_done },
            ReadyDriver,
            1,
            "k".to_string(),
            "hi".to_string(),
        );
        let ticker = async {
            let mut ticks = 0;
            for _ in 0..100 {
                tokio::task::yield_now().await;
                ticks += 1;
            }
            let _ = tx.send(());
            ticks
        };
        tokio::join!(drive, ticker)
    });

    assert_eq!(ticks, 100, "the concurrent task did not run to completion");
    assert_eq!(
        outcome.expect("the runtime worker was pinned by the drive"),
        DriveOutcome {
            verdict: Verdict::Delivered,
            replayed: false
        }
    );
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

fn node_at_a_permission_request() -> i64 {
    let mesh = db::create_mesh("drive-waiting", "/tmp/drive-waiting").unwrap();
    let node = db::create_agent_node(db::NewAgentNode {
        mesh_id: mesh.id,
        name: "drive-waiting",
        path: "/tmp/drive-waiting",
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
    db::update_agent_node_status(node.id, SessionStatus::Running).unwrap();
    let detail = HookSignalDetail {
        kind: Some(LifecycleKind::PermissionRequested),
        ..Default::default()
    };
    assert!(
        session_lifecycle::on_attention_with_signal(&DbOnlySink, node.id, None, &detail).unwrap()
    );
    node.id
}

#[test]
fn a_recorded_permission_request_blocks_until_the_person_submits() {
    let _db = db::test_support::isolated();
    let node_id = node_at_a_permission_request();
    let _agent = LiveAgent::start(node_id);
    let driver = PtyDriver::new(RegistryTarget);
    let untouched = PROCESS_REGISTRY.input_stamp(node_id);
    assert!(untouched.is_some());

    assert_eq!(
        driver.send_prompt(node_id, PROMPT),
        Err(DriveError::BlockedOnPermission)
    );
    assert_eq!(PROCESS_REGISTRY.input_stamp(node_id), untouched);
    assert_eq!(
        db::get_agent_node_by_id(node_id).unwrap().waiting_on(),
        Some(LifecycleKind::PermissionRequested)
    );

    session_lifecycle::on_user_submitted(&DbOnlySink, node_id).unwrap();
    assert_eq!(
        driver.send_prompt(node_id, PROMPT),
        Ok(SessionStatus::Running)
    );
    assert_ne!(PROCESS_REGISTRY.input_stamp(node_id), untouched);
}

#[test]
fn a_permission_request_left_behind_by_a_status_write_does_not_block() {
    let _db = db::test_support::isolated();
    let node_id = node_at_a_permission_request();
    let _agent = LiveAgent::start(node_id);
    db::update_agent_node_status(node_id, SessionStatus::AwaitingInput).unwrap();
    let stored: String = db::write_conn()
        .query_row(
            "SELECT lifecycle_snapshot FROM agent_nodes WHERE id = ?1",
            [node_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(stored.contains("permission_requested"), "got: {stored}");

    assert_eq!(
        PtyDriver::new(RegistryTarget).send_prompt(node_id, PROMPT),
        Ok(SessionStatus::AwaitingInput)
    );
}
