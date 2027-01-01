use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::services::agent_desktop::{self, CaptureError};

const NOTE: &str = "These windows are on Buildmesh's background desktop, so they never appear on the user's screen. GET a screenshot URL to see one. Screen capture and SendInput do not work here: post window messages, or use the app's own automation. Start Chromium, Edge and Electron apps with --disable-features=CalculateNativeWinOcclusion or they stop painting. WebView2 apps get it from the environment, but do not start from an elevated agent. Give test browsers their own --user-data-dir: a page opened in the user's own browser is offered to the user instead and that browser process exits. Exclusive fullscreen is refused: run games windowed or borderless. A blank picture from a Direct3D 9 or blt-model Direct3D 11 app means Windows did not present the frame: use the app's own screenshot.";

enum Target {
    List(i64),
    Screenshot(i64, i64),
}

fn authorized_target(path: &str) -> Option<Target> {
    let mut parts = path
        .strip_prefix(agent_desktop::ROUTE_PREFIX)?
        .splitn(3, '/');
    let node_id = parts.next()?.parse().ok()?;
    if !agent_desktop::token_matches(node_id, parts.next()?) {
        return None;
    }
    match parts.next() {
        None => Some(Target::List(node_id)),
        Some(file) => Some(Target::Screenshot(
            node_id,
            file.strip_suffix(".png")?.parse().ok()?,
        )),
    }
}

fn capture_error(error: CaptureError) -> Response {
    match error {
        CaptureError::NotFound => Response::json_error("404 Not Found", "no such agent window"),
        CaptureError::Minimized => {
            Response::json_error("409 Conflict", "the window is minimized; restore it first")
        }
        CaptureError::NotResponding => {
            Response::json_error("409 Conflict", "the window is not responding")
        }
        CaptureError::Failed(message) => {
            Response::json_error("500 Internal Server Error", &message)
        }
    }
}

pub async fn handle_get(req: &ParsedRequest) -> Response {
    if !req.peer.ip().is_loopback() {
        return Response::empty("403 Forbidden");
    }
    let Some(target) = authorized_target(&req.path) else {
        return Response::empty("403 Forbidden");
    };
    let outcome = crate::blocking::run_blocking("agent_windows", move || {
        Ok(match target {
            Target::List(node_id) => match agent_desktop::list(node_id) {
                Ok(windows) => Response::json(
                    "200 OK",
                    serde_json::json!({ "windows": windows, "note": NOTE }).to_string(),
                ),
                Err(error) => capture_error(error),
            },
            Target::Screenshot(node_id, window) => {
                match agent_desktop::screenshot(node_id, window) {
                    Ok(png) => Response::bytes("200 OK", "image/png", png),
                    Err(error) => capture_error(error),
                }
            }
        })
    })
    .await;
    outcome
        .unwrap_or_else(|error: String| Response::json_error("500 Internal Server Error", &error))
}

#[cfg(test)]
#[path = "agent_windows_tests.rs"]
mod tests;
