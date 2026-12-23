//! Each command validates its input, calls one function in
//! [`crate::services::harness_logins`] on the blocking pool, and announces a
//! change to the login list through `provider-list-changed` so the spawn menu
//! and the Usage tab re-read it.

use crate::diagnostics::ipc::IpcEmitter;
use tauri::command;

use crate::preferences::harness_logins::HarnessLogin;
use crate::services::harness_logins::{self as service, HarnessLoginStatus, SignInState};

fn announce(app: &tauri::AppHandle) {
    let _ = app.emit_ipc("provider-list-changed", ());
}

fn required(value: &str, what: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(format!("{what} is required"));
    }
    Ok(value.to_string())
}

#[command]
pub async fn list_harness_logins() -> Result<Vec<HarnessLoginStatus>, String> {
    crate::commands::run_blocking("list_harness_logins", service::list_blocking).await
}

#[command]
pub async fn add_harness_login(
    app: tauri::AppHandle,
    harness_id: String,
    label: String,
) -> Result<HarnessLogin, String> {
    let harness_id = required(&harness_id, "Harness id")?;
    let login = crate::commands::run_blocking("add_harness_login", move || {
        service::add_blocking(&harness_id, &label)
    })
    .await?;
    announce(&app);
    Ok(login)
}

#[command]
pub async fn rename_harness_login(
    app: tauri::AppHandle,
    id: String,
    label: String,
) -> Result<HarnessLogin, String> {
    let id = required(&id, "Login id")?;
    let login = crate::commands::run_blocking("rename_harness_login", move || {
        service::rename_blocking(&id, &label)
    })
    .await?;
    announce(&app);
    Ok(login)
}

#[command]
pub async fn remove_harness_login(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let id = required(&id, "Login id")?;
    crate::commands::run_blocking("remove_harness_login", move || {
        service::remove_blocking(&id)
    })
    .await?;
    announce(&app);
    Ok(())
}

#[command]
pub async fn start_harness_login_sign_in(
    harness_id: String,
    id: String,
) -> Result<SignInState, String> {
    let harness_id = required(&harness_id, "Harness id")?;
    let id = required(&id, "Login id")?;
    crate::commands::run_blocking("start_harness_login_sign_in", move || {
        service::start_sign_in_blocking(&harness_id, &id)
    })
    .await
}

/// Stop a running sign-in, or dismiss a finished one (and its error).
#[command]
pub async fn cancel_harness_login_sign_in(harness_id: String, id: String) -> Result<(), String> {
    let harness_id = required(&harness_id, "Harness id")?;
    let id = required(&id, "Login id")?;
    crate::commands::run_blocking("cancel_harness_login_sign_in", move || {
        service::cancel_sign_in_blocking(&harness_id, &id)
    })
    .await
}

#[cfg(test)]
#[path = "harness_logins_tests.rs"]
mod tests;
