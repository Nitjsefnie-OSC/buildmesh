use std::sync::{Arc, LazyLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{broadcast, watch, Notify, Semaphore};
use tokio::time::Instant;

use crate::agent::session_lifecycle::{harness_is_plain_terminal, SignalHealth};
use crate::db;
use crate::http::events::{self, EventMsg};
use crate::models::{AgentNode, SessionStatus};
use crate::read_outcome::{ReadOutcome, Unavailable};

pub const DEFAULT_TIMEOUT_SECONDS: u64 = 30;
pub const MAX_TIMEOUT_SECONDS: u64 = 60;
pub const MAX_OPEN_WAITS: usize = 16;

pub const SETTLED: [SessionStatus; 7] = [
    SessionStatus::Ready,
    SessionStatus::AwaitingInput,
    SessionStatus::Completed,
    SessionStatus::Idle,
    SessionStatus::Suspended,
    SessionStatus::Error,
    SessionStatus::Lost,
];
pub const WORKING: [SessionStatus; 3] = [
    SessionStatus::Running,
    SessionStatus::Spawning,
    SessionStatus::Pending,
];

static OPEN_WAITS: Semaphore = Semaphore::const_new(MAX_OPEN_WAITS);
static WAKE: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

pub type NodeRow = (AgentNode, String, DateTime<Utc>);

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Wait {
    until: Option<Vec<SessionStatus>>,
    after: Option<String>,
    timeout_seconds: Option<u64>,
}

#[derive(Debug)]
pub struct Ended {
    pub row: NodeRow,
    pub reason: Value,
    pub timed_out: bool,
}

#[derive(Debug)]
pub enum WaitError<D> {
    Denied(D),
    Read(Unavailable),
    TooManyWaits,
    ClientGone,
}

pub fn wake() {
    WAKE.send_replace(());
}

pub fn node_row(node_id: i64) -> Result<NodeRow, Unavailable> {
    ReadOutcome::ok_or_unavailable(db::list_coordinator_node_rows())
        .into_result()?
        .into_iter()
        .find(|(node, _, _)| node.id == node_id)
        .ok_or(Unavailable::Absent)
}

pub fn cursor(node: &AgentNode) -> String {
    let changed = node.status_changed_at.unwrap_or(node.created_at);
    format!("{}@{}", node.status.to_db_str(), changed.to_rfc3339())
}

pub async fn current_cursor(node_id: i64) -> Option<String> {
    crate::commands::run_blocking_typed::<_, Unavailable, _>("http_coordinator_cursor", move || {
        ReadOutcome::absent_or_unavailable(db::get_agent_node_by_id(node_id)).into_result()
    })
    .await
    .ok()
    .map(|node| cursor(&node))
}

fn reached(node: &AgentNode, wait: &Wait) -> Option<Value> {
    let until = wait.until.as_deref().unwrap_or(&SETTLED);
    if until.contains(&node.status) && wait.after.as_deref() != Some(cursor(node).as_str()) {
        return Some(match &node.lifecycle {
            Some(event) => json!(event.kind),
            None if node.status == SessionStatus::AwaitingInput => json!("input_required"),
            None => json!(node.status),
        });
    }
    let unseen = node.signal_health == Some(SignalHealth::Unavailable)
        || harness_is_plain_terminal(&node.provider);
    unseen.then(|| json!("no_lifecycle_signal"))
}

pub async fn for_node<D>(
    node_id: i64,
    wait: Wait,
    client_gone: Arc<Notify>,
    denied: impl Fn() -> Option<D>,
) -> Result<Ended, WaitError<D>> {
    let mut changes = events::subscribe();
    let mut woken = WAKE.subscribe();
    let seconds = wait.timeout_seconds.unwrap_or(DEFAULT_TIMEOUT_SECONDS);
    let deadline = Instant::now() + Duration::from_secs(seconds.min(MAX_TIMEOUT_SECONDS));
    let wait = Arc::new(wait);
    let mut place = None;
    loop {
        if let Some(denial) = denied() {
            return Err(WaitError::Denied(denial));
        }
        let expired = Instant::now() >= deadline;
        let wanted = Arc::clone(&wait);
        let (row, reason) = crate::commands::run_blocking_typed::<_, Unavailable, _>(
            "http_coordinator_wait",
            move || {
                let row = node_row(node_id)?;
                let reason = reached(&row.0, &wanted);
                Ok((row, reason))
            },
        )
        .await
        .map_err(WaitError::Read)?;
        if reason.is_some() || expired {
            return Ok(Ended {
                row,
                timed_out: reason.is_none(),
                reason: reason.unwrap_or_else(|| json!("timeout")),
            });
        }
        if place.is_none() {
            place = Some(
                OPEN_WAITS
                    .try_acquire()
                    .map_err(|_| WaitError::TooManyWaits)?,
            );
        }
        tokio::select! {
            () = node_changed(&mut changes, node_id) => {}
            _ = woken.changed() => {}
            () = tokio::time::sleep_until(deadline) => {}
            () = client_gone.notified() => return Err(WaitError::ClientGone),
        }
    }
}

async fn node_changed(changes: &mut broadcast::Receiver<EventMsg>, node_id: i64) {
    loop {
        match changes.recv().await {
            Ok(EventMsg::LifecycleChanged(change)) if change.session_id == node_id => return,
            Ok(EventMsg::AttentionCleared { session_id }) if session_id == node_id => return,
            Ok(EventMsg::Resync) | Err(broadcast::error::RecvError::Lagged(_)) => return,
            Ok(_) => {}
            Err(broadcast::error::RecvError::Closed) => std::future::pending().await,
        }
    }
}

#[cfg(test)]
#[path = "wait_tests.rs"]
mod tests;
