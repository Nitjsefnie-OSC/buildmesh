use tauri::{command, ipc::Response};

use crate::services::agent_desktop::{
    self,
    state::{self, AgentWindowsState},
    CaptureError,
};

#[command]
pub fn list_agent_windows() -> Vec<AgentWindowsState> {
    state::all()
}

#[command]
pub fn dismiss_agent_page(node_id: i64, url: String) {
    state::update(|states| states.dismiss_page(node_id, &url));
}

#[command]
pub async fn capture_agent_window(node_id: i64, window_id: i64) -> Result<Response, String> {
    super::run_blocking("capture_agent_window", move || {
        agent_desktop::screenshot(node_id, window_id)
            .map(Response::new)
            .map_err(|error| match error {
                CaptureError::NotFound => "This window has closed".into(),
                CaptureError::Minimized => "This window is minimized".into(),
                CaptureError::NotResponding => "This window is not responding".into(),
                CaptureError::Failed(message) => message,
            })
    })
    .await
}
