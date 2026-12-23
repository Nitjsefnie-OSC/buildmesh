//! Per-login Usage Meter rows for a provider with more than one Harness Login.
//!
//! The provider account (`codex`) still produces exactly one row through the
//! ordinary catalog path: the default login. Each additional login is the same
//! provider and the same billing relationship *kind*, but a different
//! subscription, so it is read from its own home and shown as its own row,
//! labelled with the login. "Usage follows the credential": two logins are two
//! credentials, so they are two meters.
//!
//! Assembly here is pure. The command owns the preference read, the fetch
//! fan-out and the last-known store; this module only decides which rows exist
//! and in what order, applying the same keep/drop and last-known rules
//! [`crate::commands::usage`] applies to the default row.

use std::collections::{HashMap, HashSet};

use super::last_known::LastKnown;
use super::outcome::UsageOutcome;
use super::types::{MeterLogin, ProviderMeters, ProviderUsage};

pub(crate) const CODEX_PROVIDER: &str = "codex";
pub(crate) const MINIMAX_PROVIDER: &str = "minimax";

/// Label of the implicit default login on a meter row.
pub(crate) const DEFAULT_LOGIN_LABEL: &str = "Default";

const API_KEY_ROW_ID: &str = "api:key";

pub(crate) fn last_known_key(provider: &str, login_id: &str) -> String {
    format!("{provider}@{login_id}")
}

pub(crate) fn row_key(row: &ProviderMeters) -> String {
    match &row.login {
        Some(login)
            if login.id != API_KEY_ROW_ID
                && (row.provider == MINIMAX_PROVIDER
                    || login.id != crate::preferences::harness_logins::DEFAULT_LOGIN_ID) =>
        {
            last_known_key(&row.provider, &login.id)
        }
        _ => row.provider.clone(),
    }
}

pub(crate) struct LoginReading {
    pub provider: &'static str,
    pub login: MeterLogin,
    pub outcome: UsageOutcome,
    pub usage: ProviderUsage,
    pub read_at: i64,
}

/// The row for one additional login, or `None` when it has nothing to show.
///
/// Mirrors the default row's rules: a usable outcome is shown live; a
/// transient failure prefers a remembered reading; a login with no usable
/// credential (never signed in, or signed out) shows its remembered reading,
/// else no row. A native login has no configured key, so a rejected token is
/// treated like a missing one — Settings shows the sign-in state.
pub(crate) fn login_row(
    reading: LoginReading,
    previous: &HashMap<String, LastKnown>,
) -> Option<ProviderMeters> {
    let remembered = previous.get(&last_known_key(reading.provider, &reading.login.id));
    let row = |usage: ProviderUsage, cached_at: Option<i64>| ProviderMeters {
        provider: reading.provider.to_string(),
        usage_page: super::catalog::usage_page(reading.provider, Some(&usage)),
        peak_hours: super::catalog::peak_hours(reading.provider),
        usage_tracked: true,
        usage: Some(usage),
        cached_at,
        login: Some(reading.login.clone()),
        history: Vec::new(),
        read_at: None,
    };
    if reading.outcome.keep(&HashSet::new(), reading.provider) {
        if reading.outcome.is_transient() {
            if let Some(last) = remembered {
                return Some(row(last.usage.clone(), Some(last.cached_at)));
            }
        }
        return Some(row(reading.usage, None));
    }
    remembered.map(|last| row(last.usage.clone(), Some(last.cached_at)))
}

/// Merge the additional-login rows into the assembled list.
///
/// With no additional rows the list is returned untouched — a single login
/// renders exactly as it did before logins existed. Otherwise the default
/// Codex row (when present) is labelled with `default_login` and the
/// additional rows follow it; when the default row was dropped they go where
/// it would have been, at the end of the list.
pub(crate) fn merge_login_rows(
    mut rows: Vec<ProviderMeters>,
    provider: &str,
    default_login: MeterLogin,
    additional: Vec<ProviderMeters>,
) -> Vec<ProviderMeters> {
    if additional.is_empty() {
        return rows;
    }
    match rows.iter().position(|row| row.provider == provider) {
        Some(index) => {
            rows[index].login = Some(default_login);
            let tail = rows.split_off(index + 1);
            rows.extend(additional);
            rows.extend(tail);
        }
        None => rows.extend(additional),
    }
    rows
}

pub(crate) fn merge_minimax_login_rows(
    mut rows: Vec<ProviderMeters>,
    default_row: Option<ProviderMeters>,
    additional: Vec<ProviderMeters>,
) -> Vec<ProviderMeters> {
    let mut account_login = MeterLogin {
        id: API_KEY_ROW_ID.to_string(),
        label: "API key".to_string(),
        email: None,
    };
    let account = rows.iter().position(|row| row.provider == MINIMAX_PROVIDER);
    if let Some(row) = default_row {
        let replaces_account = account.is_none_or(|index| {
            shows_quota(&row) && (row.cached_at.is_none() || !is_live(&rows[index]))
        });
        if replaces_account {
            account_login = row.login.clone().unwrap_or(account_login);
            match account {
                Some(index) => rows[index] = row,
                None => rows.push(row),
            }
        }
    }
    merge_login_rows(rows, MINIMAX_PROVIDER, account_login, additional)
}

fn shows_quota(row: &ProviderMeters) -> bool {
    row.usage
        .as_ref()
        .is_some_and(|usage| usage.error.is_none() && !usage.windows.is_empty())
}

fn is_live(row: &ProviderMeters) -> bool {
    shows_quota(row) && row.cached_at.is_none()
}

#[cfg(test)]
#[path = "logins_tests.rs"]
mod tests;
