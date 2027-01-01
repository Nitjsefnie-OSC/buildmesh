use super::*;

#[test]
fn a_recovery_exit_relaunches_after_it_clears_an_earlier_marker() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("expected.marker");
    write_marker(&marker, ExpectedExitReason::ExitRequested);
    remove_marker(&marker);
    let decision = classify_and_record(dir.path(), &marker, 42, &Ok(70));
    assert_eq!(decision, RelaunchDecision::Relaunch);

    write_marker(&marker, ExpectedExitReason::ExitRequested);
    let decision = classify_and_record(dir.path(), &marker, 42, &Ok(0));
    assert_eq!(decision, RelaunchDecision::ExpectedExit);
}

#[test]
fn the_app_and_its_watchdog_agree_on_the_cooldown() {
    let pid = std::process::id();
    let now_ms = unix_time_ms().unwrap();
    for (what, stamp, committed, decision) in [
        ("no relaunch", None, false, RelaunchDecision::Relaunch),
        (
            "a relaunch by another process",
            Some(pid + 1),
            false,
            RelaunchDecision::Cooldown,
        ),
        (
            "an own relaunch",
            Some(pid),
            true,
            RelaunchDecision::Cooldown,
        ),
        (
            "an own relaunch that started nothing",
            Some(pid),
            false,
            RelaunchDecision::Relaunch,
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        if let Some(owner) = stamp {
            let stamp = dir.path().join("auto_relaunched_at");
            std::fs::write(stamp, format!("{now_ms} reserved {owner}\n")).unwrap();
        }
        if committed {
            mark_relaunch_committed(dir.path(), now_ms, 7).unwrap();
        }
        let blocked = relaunch_blocked(dir.path(), pid);
        let marker = dir.path().join("expected.marker");
        let decided = classify_and_record(dir.path(), &marker, pid, &Ok(70));
        assert_eq!(decided, decision, "{what}");
        assert_eq!(blocked, decided != RelaunchDecision::Relaunch, "{what}");
    }
}

#[cfg(windows)]
#[test]
fn an_app_without_a_watchdog_does_not_expect_a_relaunch() {
    assert!(!will_relaunch());
}
