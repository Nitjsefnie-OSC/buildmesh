//! MiniMax keyed adapter -- credential comes from the effective account
//! snapshot, never from disk. Card always visible so the key editor stays
//! reachable.
//!
//! Owns the full fetch (ARCH-1): credential gate, live request via the
//! shared [`fetch_usage`](crate::services::usage::adapter::fetch_usage)
//! driver, and response parsing. `usage.rs` keeps orchestration only.

use crate::preferences::ProviderAccount;
use crate::services::mcode_login::{read_usage_sign_in, UsageSignIn};
use crate::services::usage::adapter::{api_key_for, fetch_usage, UsageAdapter};
use crate::services::usage::outcome::{ResponsePolicy, UsageOutcome, UsageReading};
use crate::services::usage::peak_hours::{self, PeakSchedule};
use crate::services::usage::types::UsagePage;
use crate::services::usage::types::{UsageError, UsageWindow};
use serde::Deserialize;
use std::path::Path;

/// Drop-in [`UsageAdapter`] for `minimax`.
pub(crate) struct MinimaxAdapter;

impl UsageAdapter for MinimaxAdapter {
    fn usage_page(&self) -> Option<UsagePage> {
        Some(UsagePage::new(
            "https://platform.minimax.io/console/plan",
            "View usage",
        ))
    }

    fn peak_hours(&self) -> Vec<PeakSchedule> {
        vec![
            peak_hours::minimax_models(),
            peak_hours::deepseek("DeepSeek Flash"),
        ]
    }

    fn id(&self) -> &'static str {
        "minimax"
    }

    // Issue #1745 phase 2 step 1: minimax is the first provider fully
    // migrated to the outcome seam. Empty key -> `NoCredential` (gate
    // drops). Non-empty key -> routes through the shared driver, which
    // classifies 401/403 as `Rejected` (the "Invalid API key"
    // affordance) -- matching MiniMax's keyed siblings
    // (Kimi/OpenRouter/OpenAI/DeepSeek).
    fn fetch(&self, accounts: &[ProviderAccount]) -> UsageOutcome {
        minimax_usage(api_key_for(accounts, "minimax").unwrap_or(""))
    }
}

#[derive(Deserialize, Debug)]
struct MinimaxModelRemain {
    #[serde(default)]
    model_name: String,
    #[serde(default)]
    end_time: i64,
    #[serde(default)]
    current_interval_remaining_percent: Option<f64>,
    #[serde(default)]
    weekly_end_time: i64,
    #[serde(default)]
    current_weekly_remaining_percent: Option<f64>,
}

#[derive(Deserialize, Debug)]
struct MinimaxResp {
    // Required (no #[serde(default)]) so the legacy `category_remains`-shaped
    // response — which the parser used pre-2026-06 — fails loudly instead of
    // silently zero-windowing. See test parse_minimax_response_rejects_legacy_category_remains.
    model_remains: Vec<MinimaxModelRemain>,
}

const NO_QUOTAS: &str = "No active token plan quotas found";

fn quota_windows(model: &MinimaxModelRemain) -> Vec<UsageWindow> {
    [
        (
            "5-hour",
            model.current_interval_remaining_percent,
            model.end_time,
        ),
        (
            "Weekly",
            model.current_weekly_remaining_percent,
            model.weekly_end_time,
        ),
    ]
    .into_iter()
    .filter_map(|(label, remaining, end_ms)| {
        Some(UsageWindow {
            label: label.to_string(),
            used_percent: Some(100.0 - remaining?),
            resets_at: (end_ms > 0)
                .then(|| chrono::DateTime::from_timestamp_millis(end_ms))
                .flatten()
                .map(|at| at.to_rfc3339()),
        })
    })
    .collect()
}

fn parse_minimax_response(body: &str) -> Result<(Vec<UsageWindow>, Option<String>), UsageError> {
    let resp: MinimaxResp =
        serde_json::from_str(body).map_err(|e| UsageError::Shape(e.to_string()))?;

    // Only the text-generation plan ("general") is surfaced — other entries in
    // `model_remains` (e.g. "video") are intentionally hidden, matching the
    // PR #204 simplification that hid MCP Understand Image / Web Search.
    let mut windows = vec![];

    for model in resp.model_remains {
        if model.model_name != "general" {
            continue;
        }
        windows.extend(quota_windows(&model));
    }

    let detail = if windows.is_empty() {
        Some(NO_QUOTAS.to_string())
    } else {
        None
    };
    Ok((windows, detail))
}

pub(crate) fn minimax_usage(api_key: &str) -> UsageOutcome {
    // Issue #1745 phase 2 step 1: minimax is the first provider migrated to
    // the outcome seam. Empty key → `NoCredential` (gate drops). Non-empty
    // key routes through the shared driver, which classifies 401/403 as
    // `Rejected` (the "Invalid API key" affordance) — matching MiniMax's
    // keyed siblings (Kimi/OpenRouter/OpenAI/DeepSeek).
    if api_key.is_empty() {
        return UsageOutcome::NoCredential {
            hint: "No API key configured".to_string(),
        };
    }
    let auth = format!("Bearer {}", api_key);
    fetch_usage(
        ResponsePolicy::default(),
        |c| {
            c.get("https://api.minimax.io/v1/token_plan/remains")
                .header("Authorization", auth)
        },
        |body| {
            let (windows, detail) = parse_minimax_response(body)?;
            Ok(UsageReading {
                windows,
                balance: None,
                meters: Vec::new(),
                detail,
            })
        },
    )
}

const LOGIN_NEEDS_REFRESH: &str =
    "This login's MiniMax sign-in has expired. Start MiniMax Code with this login to renew it, or sign in again in Settings.";
const LOGIN_UNREADABLE: &str =
    "Could not read this login's MiniMax sign-in. Sign in again in Settings.";
const UNLIMITED_STATUS: i64 = 3;

#[derive(Deserialize)]
struct LoginQuotaResp {
    #[serde(default)]
    base_resp: Option<BaseResp>,
    #[serde(default)]
    model_remains: Option<Vec<LoginRemain>>,
}

#[derive(Deserialize)]
struct BaseResp {
    #[serde(default)]
    status_code: i64,
    #[serde(default)]
    status_msg: String,
}

#[derive(Deserialize)]
struct LoginRemain {
    #[serde(default)]
    current_interval_status: Option<i64>,
    #[serde(default)]
    current_weekly_status: Option<i64>,
    #[serde(flatten)]
    remain: MinimaxModelRemain,
}

pub(crate) fn minimax_usage_for_home(home: &Path) -> UsageOutcome {
    login_usage(home, chrono::Utc::now().timestamp_millis(), |china| {
        if china {
            "https://www.minimaxi.com".to_string()
        } else {
            "https://platform.minimax.io".to_string()
        }
    })
}

fn login_usage(home: &Path, now_ms: i64, host: impl Fn(bool) -> String) -> UsageOutcome {
    let unavailable = |reason: &str| UsageOutcome::Unavailable {
        reason: reason.to_string(),
    };
    let credential = match read_usage_sign_in(home) {
        UsageSignIn::SignedOut => {
            return UsageOutcome::NoCredential {
                hint: "Not signed in to MiniMax Code".to_string(),
            }
        }
        UsageSignIn::Unreadable => return unavailable(LOGIN_UNREADABLE),
        UsageSignIn::Ready(credential) => credential,
    };
    if credential.expires_at_ms.is_some_and(|at| at <= now_ms) {
        return unavailable(LOGIN_NEEDS_REFRESH);
    }
    let mut refusal = None;
    let outcome = fetch_usage(
        ResponsePolicy::default(),
        |client| {
            client
                .get(format!(
                    "{}/v1/api/openplatform/coding_plan/remains?business=Agent",
                    host(credential.china)
                ))
                .bearer_auth(&credential.access_token)
        },
        |body| {
            parse_login_response(body)
                .inspect_err(|error| refusal = Some(error.clone()))
                .map_err(UsageError::Shape)
        },
    );
    match (outcome, refusal) {
        (_, Some(reason)) => UsageOutcome::Unavailable { reason },
        (UsageOutcome::Rejected { .. }, None) => unavailable(LOGIN_NEEDS_REFRESH),
        (outcome, None) => outcome,
    }
}

fn parse_login_response(body: &str) -> Result<UsageReading, String> {
    let resp: LoginQuotaResp = serde_json::from_str(body)
        .map_err(|error| format!("Unexpected MiniMax usage response: {error}"))?;
    match resp.base_resp {
        Some(base) if base.status_code == 1004 => return Err(LOGIN_NEEDS_REFRESH.to_string()),
        Some(base) if base.status_code != 0 => {
            return Err(format!(
                "MiniMax could not report usage for this login: {} ({})",
                base.status_msg, base.status_code
            ))
        }
        _ => {}
    }
    let mut remains = resp
        .model_remains
        .ok_or("MiniMax returned no plan usage for this login")?;
    let index = remains
        .iter()
        .position(|entry| entry.remain.model_name == "general")
        .unwrap_or(0);
    let mut windows = Vec::new();
    if index < remains.len() {
        let mut entry = remains.swap_remove(index);
        if entry.current_interval_status == Some(UNLIMITED_STATUS) {
            entry.remain.current_interval_remaining_percent = None;
        }
        if entry.current_weekly_status == Some(UNLIMITED_STATUS) {
            entry.remain.current_weekly_remaining_percent = None;
        }
        windows = quota_windows(&entry.remain);
    }
    let detail = windows.is_empty().then(|| NO_QUOTAS.to_string());
    Ok(UsageReading {
        windows,
        balance: None,
        meters: Vec::new(),
        detail,
    })
}

#[cfg(test)]
#[path = "minimax_tests.rs"]
mod tests;
