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
