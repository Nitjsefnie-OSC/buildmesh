use super::*;

fn write_state(namespace: &Path, status: &str) {
    std::fs::create_dir_all(namespace).unwrap();
    std::fs::write(
        namespace.join("auth-state.json"),
        serde_json::json!({
            "schemaVersion": 2, "status": status, "storeKind": "file",
            "clientId": "mcode-public", "scopes": ["agent.default"],
            "audience": "agent-backend", "buildEnv": "prod", "region": "en", "generation": 1
        })
        .to_string(),
    )
    .unwrap();
}

fn write_auth(namespace: &Path, record: serde_json::Value) {
    std::fs::write(
        namespace.join("auth.json"),
        serde_json::json!({"schemaVersion": 1, "records": {"svc\u{0}acct": record}}).to_string(),
    )
    .unwrap();
}

#[test]
fn a_signed_in_directory_reports_its_account_only() {
    let home = tempfile::tempdir().unwrap();
    let namespace = home.path().join("auth/prod/en/mcode-public");
    write_state(&namespace, "authenticated");
    write_auth(
        &namespace,
        serde_json::json!({"accessToken": "at", "refreshToken": "rt",
            "subject": "sub-1", "accountId": "acct-1"}),
    );
    let identity = read_login_identity(home.path());
    assert!(identity.signed_in);
    assert_eq!(identity.subscription.as_deref(), Some("acct-1"));
    assert_eq!((identity.email, identity.plan), (None, None));

    write_state(&namespace, "refreshing");
    assert!(read_login_identity(home.path()).signed_in);
}

#[test]
fn every_other_state_is_signed_out() {
    let home = tempfile::tempdir().unwrap();
    assert!(!read_login_identity(home.path()).signed_in);
    let namespace = home.path().join("auth/prod/en/mcode-public");
    for status in [
        "anonymous",
        "authorizing",
        "scope_upgrade_required",
        "logging_out",
        "logout_pending",
        "expired",
        "error",
    ] {
        write_state(&namespace, status);
        assert!(!read_login_identity(home.path()).signed_in, "{status}");
    }
    std::fs::write(namespace.join("auth-state.json"), "{").unwrap();
    assert!(!read_login_identity(home.path()).signed_in);
}

#[test]
fn the_signed_in_region_is_found_beside_a_signed_out_one() {
    let home = tempfile::tempdir().unwrap();
    write_state(&home.path().join("auth/prod/cn/mcode-public"), "anonymous");
    let en = home.path().join("auth/prod/en/mcode-public");
    write_state(&en, "authenticated");
    write_auth(&en, serde_json::json!({"subject": "sub-1"}));
    let identity = read_login_identity(home.path());
    assert!(identity.signed_in);
    assert_eq!(identity.subscription.as_deref(), Some("sub-1"));
}

#[test]
fn the_selected_region_is_read_when_both_are_signed_in() {
    let home = tempfile::tempdir().unwrap();
    for region in ["cn", "en"] {
        let namespace = home.path().join(format!("auth/prod/{region}/mcode-public"));
        write_state(&namespace, "authenticated");
        std::fs::write(
            namespace.join("auth-state.json"),
            serde_json::json!({"status": "authenticated", "region": region}).to_string(),
        )
        .unwrap();
        write_auth(
            &namespace,
            serde_json::json!({"accessToken": region, "accountId": region}),
        );
    }
    std::fs::create_dir_all(home.path().join("preferences")).unwrap();
    for region in ["en", "cn"] {
        std::fs::write(
            home.path().join("preferences/mcode-region.json"),
            serde_json::json!({"version": 1, "regions": {"prod": region}}).to_string(),
        )
        .unwrap();
        let UsageSignIn::Ready(credential) = read_usage_sign_in(home.path()) else {
            panic!("expected a credential");
        };
        assert_eq!(credential.access_token, region);
        assert_eq!(credential.china, region == "cn");
        let identity = read_login_identity(home.path());
        assert_eq!(identity.subscription.as_deref(), Some(region));
    }
}

#[test]
fn the_older_flat_state_file_counts_only_until_a_region_has_its_own() {
    let home = tempfile::tempdir().unwrap();
    write_state(&home.path().join("auth"), "authenticated");
    assert!(read_login_identity(home.path()).signed_in);
    write_state(&home.path().join("auth/prod/en/mcode-public"), "anonymous");
    assert!(!read_login_identity(home.path()).signed_in);
}

#[cfg(unix)]
fn fake_mcode(home: &Path, logout: &str) -> impl Fn() -> Command {
    let script = home.join("mcode");
    std::fs::write(
        &script,
        format!(
            "cd '{}' || exit 9\necho \"$*\" >> calls\ncase \"$1\" in\nprovider) echo x > config.yaml;;\nlogout) {logout};;\nesac\n",
            home.display(),
        ),
    )
    .unwrap();
    move || {
        let mut command = Command::new("sh");
        command.arg(&script);
        command
    }
}

#[cfg(unix)]
fn calls(home: &Path) -> String {
    std::fs::read_to_string(home.join("calls")).unwrap_or_default()
}

#[cfg(unix)]
#[test]
fn a_new_login_gets_its_config_and_is_not_signed_out() {
    let home = tempfile::tempdir().unwrap();
    prepare_sign_in(home.path(), fake_mcode(home.path(), "exit 1")).unwrap();
    assert!(home.path().join("config.yaml").is_file());
    prepare_sign_in(home.path(), fake_mcode(home.path(), "exit 1")).unwrap();
    assert_eq!(
        calls(home.path()),
        "provider list\n",
        "an existing config is left alone and nothing signs out"
    );
}

#[cfg(unix)]
#[test]
fn a_failed_sign_out_is_reported() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("config.yaml"), "x").unwrap();
    write_state(
        &home.path().join("auth/prod/en/mcode-public"),
        "authenticated",
    );
    let logout = "echo 'network down' >&2; exit 1";
    let error = prepare_sign_in(home.path(), fake_mcode(home.path(), logout)).unwrap_err();
    assert!(error.contains("network down"), "{error}");
}

#[cfg(unix)]
#[test]
fn every_signed_in_region_is_signed_out() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("config.yaml"), "x").unwrap();
    for region in ["cn", "en"] {
        write_state(
            &home.path().join(format!("auth/prod/{region}/mcode-public")),
            "authenticated",
        );
    }
    let logout = "for f in auth/prod/*/mcode-public/auth-state.json; do if grep -q authenticated \"$f\"; then echo '{\"status\":\"anonymous\"}' > \"$f\"; break; fi; done";
    prepare_sign_in(home.path(), fake_mcode(home.path(), logout)).unwrap();
    assert!(!read_login_identity(home.path()).signed_in);
    assert_eq!(calls(home.path()), "logout\nlogout\n");
}

#[cfg(unix)]
#[test]
fn a_state_the_cli_does_not_own_does_not_block_signing_in() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("config.yaml"), "x").unwrap();
    write_state(&home.path().join("auth"), "authenticated");
    let logout = "echo 'Already signed out of MiniMax' >&2";
    prepare_sign_in(home.path(), fake_mcode(home.path(), logout)).unwrap();
    assert_eq!(calls(home.path()), "logout\n");
}
