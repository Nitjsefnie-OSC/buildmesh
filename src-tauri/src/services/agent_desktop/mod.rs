use std::time::Duration;

use once_cell::sync::Lazy;
use portable_pty::{Child, CommandBuilder, MasterPty};
use serde::Serialize;

#[cfg(any(windows, test))]
mod pages;
pub mod state;

#[cfg(windows)]
pub mod console_host;
#[cfg(windows)]
mod watch;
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
const CHROMIUM_VARIABLE: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
const KEEP_PAINTING: &str = "--disable-features=CalculateNativeWinOcclusion";
pub const INSTRUCTIONS: &str = "Windows you open are on a hidden desktop that the user cannot see. To look at them, GET the URL in the BUILDMESH_WINDOWS_URL environment variable, then GET the screenshot URL of a window. Inside WSL use curl.exe for that. The note in the response explains the limits. Start Chrome, Edge and Electron apps with --disable-features=CalculateNativeWinOcclusion, and give test browsers their own --user-data-dir. A page opened in the default browser does not open at once. Buildmesh offers it to the user instead. Tell the user to press Run when they should try the app.";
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

#[cfg(windows)]
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    use console_host::{restore, select, STARTUP_KEY};
    let save = |before| {
        crate::preferences::update(|prefs| {
            prefs.background_agent_windows = enabled;
            prefs.console_delegation_before = before;
        })
    };
    let saved = crate::preferences::load()?.console_delegation_before;
    if enabled {
        let changed = select(STARTUP_KEY)?;
        if let Err(error) = save(changed.clone().or(saved)) {
            if let Some(before) = &changed {
                let _ = restore(STARTUP_KEY, before);
            }
            return Err(error);
        }
        state::clear_focus_notices();
        return Ok(());
    }
    let restored = match &saved {
        Some(before) => restore(STARTUP_KEY, before)?,
        None => false,
    };
    save(None).map(drop).inspect_err(|_| {
        if restored {
            let _ = select(STARTUP_KEY);
        }
    })
}

#[cfg(not(windows))]
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    crate::preferences::update(|prefs| prefs.background_agent_windows = enabled).map(drop)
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
    keep_webviews_painting(cmd);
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

fn keep_webviews_painting(cmd: &mut CommandBuilder) {
    let existing = cmd
        .get_env(CHROMIUM_VARIABLE)
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    if existing.contains("--disable-features") {
        return;
    }
    cmd.env(
        CHROMIUM_VARIABLE,
        format!("{existing} {KEEP_PAINTING}").trim(),
    );
}

pub fn user_sets_instructions(extra_args: Option<&str>) -> bool {
    extra_args.is_some_and(|args| {
        args.contains("append-system-prompt") || args.contains("developer_instructions")
    })
}

pub fn insert_before_prompt(args: &mut Vec<String>, instructions: Vec<String>) {
    let at = args
        .iter()
        .position(|arg| arg == "--")
        .unwrap_or(args.len());
    args.splice(at..at, instructions);
}

pub fn started(
    node_id: i64,
    job: Option<&crate::process_util::JobHandle>,
    hidden: bool,
    can_hide: bool,
    instructed: bool,
) {
    state::update(|states| states.start(node_id, hidden && instructed));
    #[cfg(windows)]
    {
        if hidden || !can_hide {
            watch::stop_watching_focus(node_id);
        } else {
            watch::watch_focus(node_id);
        }
        if let (true, Some(job)) = (hidden, job) {
            if let Err(error) = watch::watch(node_id, job) {
                tracing::warn!("cannot watch the windows of node {node_id}: {error}");
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (job, can_hide);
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
