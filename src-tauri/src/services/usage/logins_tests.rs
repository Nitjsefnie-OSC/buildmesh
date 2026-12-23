//! Per-login Codex meter rows: which rows exist, their labels, their order,
//! and the same last-known rules the default row follows.

use super::*;
use crate::services::usage::types::UsageWindow;

fn meter_login(id: &str, label: &str) -> MeterLogin {
    MeterLogin {
        id: id.into(),
        label: label.into(),
        email: Some(format!("{id}@example.com")),
    }
}

fn usage(percent: f64) -> ProviderUsage {
    UsageOutcome::Reading {
        windows: vec![UsageWindow {
            label: "5-hour".into(),
            used_percent: Some(percent),
            resets_at: None,
        }],
        balance: None,
        meters: Vec::new(),
        detail: None,
    }
    .into_usage(CODEX_PROVIDER)
}

fn reading(id: &str, outcome: UsageOutcome) -> LoginReading {
    let usage = outcome.clone().into_usage(CODEX_PROVIDER);
    LoginReading {
        provider: CODEX_PROVIDER,
        login: meter_login(id, id),
        outcome,
        usage,
        read_at: 0,
    }
}

fn live(percent: f64) -> UsageOutcome {
    UsageOutcome::Reading {
        windows: vec![UsageWindow {
            label: "5-hour".into(),
            used_percent: Some(percent),
            resets_at: None,
        }],
        balance: None,
        meters: Vec::new(),
        detail: None,
    }
}

fn row(provider: &str, login: Option<MeterLogin>) -> ProviderMeters {
    ProviderMeters {
        provider: provider.into(),
        usage_page: None,
        peak_hours: Vec::new(),
        usage_tracked: true,
        usage: Some(usage(1.0)),
        cached_at: None,
        login,
        history: Vec::new(),
        read_at: None,
    }
}

fn window_percent(meter: &ProviderMeters) -> Option<f64> {
    meter.usage.as_ref()?.windows.first()?.used_percent
}

#[test]
fn a_signed_in_login_shows_its_own_live_reading_labelled_with_the_login() {
    let meter = login_row(reading("work", live(42.0)), &HashMap::new()).unwrap();
    assert_eq!(meter.provider, "codex");
    assert_eq!(meter.login, Some(meter_login("work", "work")));
    assert_eq!(window_percent(&meter), Some(42.0));
    assert_eq!(meter.cached_at, None);
    assert!(
        meter.usage_page.is_some(),
        "the Codex usage page link still applies"
    );
}

#[test]
fn a_login_that_never_signed_in_has_no_row_unless_one_was_remembered() {
    let missing = UsageOutcome::NoCredential {
        hint: "no auth.json".into(),
    };
    assert!(login_row(reading("work", missing.clone()), &HashMap::new()).is_none());

    let previous = HashMap::from([(
        last_known_key(CODEX_PROVIDER, "work"),
        LastKnown {
            usage: usage(7.0),
            cached_at: 1_700_000_000,
        },
    )]);
    let meter = login_row(reading("work", missing), &previous).unwrap();
    assert_eq!(window_percent(&meter), Some(7.0));
    assert_eq!(meter.cached_at, Some(1_700_000_000));
}

#[test]
fn a_transient_failure_prefers_this_logins_remembered_reading_not_the_default() {
    let unavailable = UsageOutcome::Unavailable {
        reason: "timeout".into(),
    };
    let previous = HashMap::from([
        (
            "codex".to_string(),
            LastKnown {
                usage: usage(99.0),
                cached_at: 1,
            },
        ),
        (
            last_known_key(CODEX_PROVIDER, "work"),
            LastKnown {
                usage: usage(11.0),
                cached_at: 2,
            },
        ),
    ]);
    let meter = login_row(reading("work", unavailable.clone()), &previous).unwrap();
    assert_eq!(window_percent(&meter), Some(11.0));
    assert_eq!(meter.cached_at, Some(2));

    // With nothing remembered for this login the live error shows.
    let meter = login_row(reading("home", unavailable), &previous).unwrap();
    assert_eq!(meter.cached_at, None);
}

#[test]
fn last_known_keys_keep_the_default_login_on_the_bare_provider_id() {
    assert_eq!(last_known_key(CODEX_PROVIDER, "work"), "codex@work");
    assert_ne!(last_known_key(CODEX_PROVIDER, "work"), CODEX_PROVIDER);
}

#[test]
fn with_one_login_the_list_is_unchanged() {
    let rows = vec![row("anthropic", None), row("codex", None)];
    let merged = merge_login_rows(
        rows.clone(),
        CODEX_PROVIDER,
        meter_login("default", "Default"),
        Vec::new(),
    );
    assert_eq!(merged.len(), 2);
    assert!(merged.iter().all(|meter| meter.login.is_none()));
}

#[test]
fn additional_logins_follow_the_labelled_default_row() {
    let rows = vec![
        row("anthropic", None),
        row("codex", None),
        row("minimax", None),
    ];
    let merged = merge_login_rows(
        rows,
        CODEX_PROVIDER,
        meter_login("default", "Default"),
        vec![
            row("codex", Some(meter_login("work", "Work"))),
            row("codex", Some(meter_login("home", "Home"))),
        ],
    );
    let order: Vec<(String, Option<String>)> = merged
        .iter()
        .map(|meter| {
            (
                meter.provider.clone(),
                meter.login.as_ref().map(|l| l.label.clone()),
            )
        })
        .collect();
    assert_eq!(
        order,
        vec![
            ("anthropic".into(), None),
            ("codex".into(), Some("Default".into())),
            ("codex".into(), Some("Work".into())),
            ("codex".into(), Some("Home".into())),
            ("minimax".into(), None),
        ]
    );
}

#[test]
fn additional_logins_still_show_when_the_default_row_was_dropped() {
    let merged = merge_login_rows(
        vec![row("anthropic", None)],
        CODEX_PROVIDER,
        meter_login("default", "Default"),
        vec![row("codex", Some(meter_login("work", "Work")))],
    );
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[1].login.as_ref().unwrap().id, "work");
}

fn minimax_key_row() -> Vec<ProviderMeters> {
    vec![row("minimax", None), row("codex", None)]
}

fn minimax_login_row(id: &str, outcome: UsageOutcome) -> ProviderMeters {
    let mut reading = reading(id, outcome);
    reading.provider = MINIMAX_PROVIDER;
    login_row(reading, &HashMap::new()).unwrap()
}

fn shown(rows: &[ProviderMeters]) -> Vec<(&str, Option<&str>, Option<f64>)> {
    rows.iter()
        .map(|row| {
            let login = row.login.as_ref().map(|login| login.id.as_str());
            (row.provider.as_str(), login, window_percent(row))
        })
        .collect()
}

#[test]
fn two_minimax_logins_show_two_meters_in_place_of_the_api_key_one() {
    let merged = merge_minimax_login_rows(
        minimax_key_row(),
        Some(minimax_login_row("default", live(20.0))),
        vec![minimax_login_row("work", live(42.0))],
    );
    assert_eq!(
        shown(&merged),
        vec![
            ("minimax", Some("default"), Some(20.0)),
            ("minimax", Some("work"), Some(42.0)),
            ("codex", None, Some(1.0)),
        ]
    );
    assert_eq!(row_key(&merged[0]), "minimax@default");
    assert_eq!(row_key(&merged[1]), "minimax@work");
}

#[test]
fn the_minimax_api_key_meter_stays_when_the_default_login_has_no_reading() {
    let failed = minimax_login_row(
        "default",
        UsageOutcome::Unavailable {
            reason: "expired".into(),
        },
    );
    let no_plan = minimax_login_row(
        "default",
        UsageOutcome::Reading {
            windows: Vec::new(),
            balance: None,
            meters: Vec::new(),
            detail: Some("No active token plan quotas found".into()),
        },
    );
    for default_row in [None, Some(failed.clone()), Some(no_plan)] {
        let work = vec![minimax_login_row("work", live(42.0))];
        let merged = merge_minimax_login_rows(minimax_key_row(), default_row, work);
        assert_eq!(merged[0].login.as_ref().unwrap().label, "API key");
        assert_eq!(window_percent(&merged[0]), Some(1.0));
        assert_eq!(row_key(&merged[0]), "minimax", "keeps the key's history");
        assert_eq!(merged.len(), 3);
    }

    let work = vec![minimax_login_row("work", live(42.0))];
    let merged = merge_minimax_login_rows(Vec::new(), Some(failed), work);
    let error = merged[0].usage.as_ref().unwrap().error.as_deref();
    assert_eq!((merged.len(), error), (2, Some("expired")));
}

#[test]
fn a_remembered_default_reading_does_not_hide_a_live_api_key_meter() {
    let mut remembered = minimax_login_row("default", live(20.0));
    remembered.cached_at = Some(5);
    let merge = |rows| {
        let work = vec![minimax_login_row("work", live(42.0))];
        merge_minimax_login_rows(rows, Some(remembered.clone()), work)
    };
    let merged = merge(minimax_key_row());
    assert_eq!(row_key(&merged[0]), "minimax");

    let mut old_key = minimax_key_row();
    old_key[0].cached_at = Some(3);
    assert_eq!(row_key(&merge(old_key)[0]), "minimax@default");
}

#[test]
fn a_signed_in_default_login_has_a_meter_while_the_other_is_signed_out() {
    let default_row = minimax_login_row("default", live(20.0));
    for rows in [Vec::new(), vec![row("minimax", None)]] {
        let merged = merge_minimax_login_rows(rows, Some(default_row.clone()), Vec::new());
        assert_eq!(
            shown(&merged),
            vec![("minimax", Some("default"), Some(20.0))]
        );
    }
}

#[test]
fn without_minimax_logins_the_api_key_meter_is_unchanged() {
    let merged = merge_minimax_login_rows(minimax_key_row(), None, Vec::new());
    assert_eq!(
        shown(&merged),
        vec![("minimax", None, Some(1.0)), ("codex", None, Some(1.0))]
    );
}
