use std::time::Duration;

use once_cell::sync::Lazy;
use portable_pty::{Child, CommandBuilder, MasterPty};
use serde::Serialize;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;
#[cfg(not(windows))]
mod unsupported;
#[cfg(not(windows))]
use unsupported as platform;

#[cfg(test)]
mod tests;
#[cfg(all(test, windows))]
mod windows_tests;

pub const URL_VARIABLE: &str = "BUILDMESH_WINDOWS_URL";
pub const ROUTE_PREFIX: &str = "/api/agent-windows/";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(5);

pub use platform::AgentDesktop;

pub type SpawnedPty = (Box<dyn Child + Send + Sync>, Box<dyn MasterPty + Send>);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentWindow {
    pub id: i64,
    pub process_id: u32,
    pub title: String,
    pub width: i32,
    pub height: i32,
    pub minimized: bool,
    pub responding: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureError {
    NotFound,
    Minimized,
    NotResponding,
    Failed(String),
}

#[derive(Serialize)]
pub struct WindowEntry {
    title: String,
    process_id: u32,
    width: i32,
    height: i32,
    minimized: bool,
    responding: bool,
    screenshot: String,
}

static URL_SECRET: Lazy<[u8; 32]> = Lazy::new(|| {
    use rand::RngExt;
    let mut rng = rand::rng();
    std::array::from_fn(|_| rng.random())
});

pub fn wanted(enabled: bool, plain_terminal: bool, sandboxed: bool) -> bool {
    cfg!(windows) && enabled && !plain_terminal && !sandboxed
}

pub fn open_for_launch(plain_terminal: bool, sandboxed: bool) -> Option<AgentDesktop> {
    let enabled = crate::preferences::load()
        .map(|prefs| prefs.background_agent_windows)
        .unwrap_or(false);
    if !wanted(enabled, plain_terminal, sandboxed) {
        return None;
    }
    AgentDesktop::open()
        .inspect_err(|error| tracing::warn!("agent desktop unavailable: {error}"))
        .ok()
}

pub fn token_for(node_id: i64) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(*URL_SECRET);
    hasher.update(node_id.to_le_bytes());
    hex::encode(hasher.finalize())
}

pub fn token_matches(node_id: i64, presented: &str) -> bool {
    bool::from(subtle::ConstantTimeEq::ct_eq(
        token_for(node_id).as_bytes(),
        presented.as_bytes(),
    ))
}

pub fn endpoint_url(node_id: i64) -> String {
    format!(
        "http://localhost:{}{ROUTE_PREFIX}{node_id}/{}",
        crate::http_server::current_http_port(),
        token_for(node_id)
    )
}

pub fn apply_to_command(cmd: &mut CommandBuilder, env_type: crate::models::EnvType, node_id: i64) {
    use crate::models::EnvType;
    cmd.env(URL_VARIABLE, endpoint_url(node_id));
    let direction = match env_type {
        EnvType::Wsl => "/u",
        EnvType::WindowsInterop => "/w",
        _ => return,
    };
    let mut wslenv = cmd
        .get_env("WSLENV")
        .map(|value| value.to_string_lossy().into_owned())
        .or_else(|| std::env::var("WSLENV").ok())
        .unwrap_or_default();
    crate::agent::spawn_environment::append_to_wslenv(&mut wslenv, URL_VARIABLE, direction);
    cmd.env("WSLENV", wslenv);
}

fn node_windows(node_id: i64) -> Result<Vec<AgentWindow>, CaptureError> {
    let agent = crate::agent::process::PROCESS_REGISTRY
        .get(&node_id)
        .ok_or(CaptureError::NotFound)?;
    let job = agent.job.as_ref().ok_or_else(|| {
        CaptureError::Failed("Buildmesh could not track this agent's processes".into())
    })?;
    windows_in_job(job).map_err(CaptureError::Failed)
}

fn windows_in_job(job: &crate::process_util::JobHandle) -> Result<Vec<AgentWindow>, String> {
    let mut windows = platform::list_windows(CAPTURE_TIMEOUT)?;
    windows.retain(|window| job.contains_process(window.process_id));
    Ok(windows)
}

pub fn list(node_id: i64) -> Result<Vec<WindowEntry>, CaptureError> {
    let base = endpoint_url(node_id);
    Ok(node_windows(node_id)?
        .into_iter()
        .map(|window| WindowEntry {
            screenshot: format!("{base}/{}.png", window.id),
            title: window.title,
            process_id: window.process_id,
            width: window.width,
            height: window.height,
            minimized: window.minimized,
            responding: window.responding,
        })
        .collect())
}

pub fn screenshot(node_id: i64, window_id: i64) -> Result<Vec<u8>, CaptureError> {
    let window = node_windows(node_id)?
        .into_iter()
        .find(|window| window.id == window_id)
        .ok_or(CaptureError::NotFound)?;
    if window.minimized {
        return Err(CaptureError::Minimized);
    }
    if !window.responding {
        return Err(CaptureError::NotResponding);
    }
    platform::capture_png(window.id, CAPTURE_TIMEOUT).map_err(CaptureError::Failed)
}
