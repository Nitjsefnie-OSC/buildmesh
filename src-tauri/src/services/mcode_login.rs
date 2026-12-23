use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::harness_logins::LoginIdentity;

const PREPARE_TIMEOUT: Duration = Duration::from_secs(30);
const SIGN_OUT_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_SIGN_OUTS: usize = 4;

pub(crate) fn read_login_identity(home: &Path) -> LoginIdentity {
    match current_namespace(home) {
        Some(namespace) => LoginIdentity {
            signed_in: true,
            subscription: read_json(&namespace.join("auth.json"))
                .as_ref()
                .and_then(account_key),
            ..Default::default()
        },
        None => LoginIdentity::default(),
    }
}

fn current_namespace(home: &Path) -> Option<PathBuf> {
    let mut namespaces = signed_in_namespaces(home);
    let selected = read_json(&home.join("preferences/mcode-region.json"))
        .and_then(|saved| Some(saved.get("regions")?.get("prod")?.as_str()?.to_owned()));
    let index = namespaces
        .iter()
        .position(|namespace| selected.is_some() && namespace_region(namespace) == selected)
        .unwrap_or(0);
    (index < namespaces.len()).then(|| namespaces.swap_remove(index))
}

fn namespace_region(namespace: &Path) -> Option<String> {
    let state = read_json(&namespace.join("auth-state.json"))?;
    Some(state.get("region")?.as_str()?.to_owned())
}

fn signed_in_namespaces(home: &Path) -> Vec<PathBuf> {
    state_namespaces(&home.join("auth"))
        .into_iter()
        .filter(|namespace| {
            read_json(&namespace.join("auth-state.json")).is_some_and(|state| {
                matches!(
                    state.get("status").and_then(|status| status.as_str()),
                    Some("authenticated" | "refreshing")
                )
            })
        })
        .collect()
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct UsageCredential {
    pub access_token: String,
    pub expires_at_ms: Option<i64>,
    pub china: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum UsageSignIn {
    SignedOut,
    Unreadable,
    Ready(UsageCredential),
}

pub(crate) fn read_usage_sign_in(home: &Path) -> UsageSignIn {
    let Some(namespace) = current_namespace(home) else {
        return UsageSignIn::SignedOut;
    };
    let china = namespace_region(&namespace).as_deref() == Some("cn");
    read_json(&namespace.join("auth.json"))
        .as_ref()
        .and_then(|auth| usage_credential(auth, china))
        .map_or(UsageSignIn::Unreadable, UsageSignIn::Ready)
}

fn usage_credential(auth: &serde_json::Value, china: bool) -> Option<UsageCredential> {
    auth.get("records")?
        .as_object()?
        .values()
        .filter_map(|record| {
            let access_token = record.get("accessToken")?.as_str()?.trim();
            let generation = record.get("generation").and_then(|g| g.as_i64());
            (!access_token.is_empty()).then(|| {
                let credential = UsageCredential {
                    access_token: access_token.to_owned(),
                    expires_at_ms: record.get("expiresAtMs").and_then(|at| at.as_i64()),
                    china,
                };
                (generation, credential)
            })
        })
        .max_by_key(|(generation, _)| *generation)
        .map(|(_, credential)| credential)
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn account_key(auth: &serde_json::Value) -> Option<String> {
    auth.get("records")?
        .as_object()?
        .values()
        .find_map(|record| {
            ["accountId", "subject"].iter().find_map(|field| {
                record
                    .get(field)?
                    .as_str()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
            })
        })
}

fn state_namespaces(auth: &Path) -> Vec<PathBuf> {
    let children = |dirs: Vec<PathBuf>| -> Vec<PathBuf> {
        let mut found: Vec<PathBuf> = dirs
            .iter()
            .filter_map(|dir| std::fs::read_dir(dir).ok())
            .flat_map(|entries| entries.flatten())
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        found.sort();
        found
    };
    let mut current = children(children(children(vec![auth.to_path_buf()])));
    current.retain(|namespace| namespace.join("auth-state.json").is_file());
    if current.is_empty() {
        current.push(auth.to_path_buf());
    }
    current
}

pub(crate) fn prepare_sign_in(home: &Path, command: impl Fn() -> Command) -> Result<(), String> {
    if !home.join("config.yaml").exists() {
        let mut list = command();
        list.args(["provider", "list"]);
        if let Err(error) = crate::process_util::run_command_with_timeout(
            list,
            "mcode provider list",
            PREPARE_TIMEOUT,
        ) {
            tracing::warn!("MiniMax Code login: could not write the first config: {error}");
        }
    }
    sign_out(home, command)
}

fn sign_out(home: &Path, command: impl Fn() -> Command) -> Result<(), String> {
    let mut signed_in = signed_in_namespaces(home);
    for _ in 0..MAX_SIGN_OUTS {
        if signed_in.is_empty() {
            return Ok(());
        }
        let mut logout = command();
        logout.arg("logout");
        let output =
            crate::process_util::run_command_with_timeout(logout, "mcode logout", SIGN_OUT_TIMEOUT)
                .map_err(|error| {
                    format!("Could not sign out of the current MiniMax account: {error}")
                })?;
        let remaining = signed_in_namespaces(home);
        if remaining == signed_in {
            if output.status.success() {
                return Ok(());
            }
            return Err(format!(
                "Could not sign out of the current MiniMax account: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        signed_in = remaining;
    }
    Ok(())
}

#[cfg(test)]
#[path = "mcode_login_tests.rs"]
mod tests;
