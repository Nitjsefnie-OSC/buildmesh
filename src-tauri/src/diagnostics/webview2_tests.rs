use super::*;

#[test]
fn a_failure_reaches_the_recovery_whether_or_not_it_is_recorded() {
    for (recorded, count) in [(false, 0), (true, 1)] {
        let before = failure_count();
        let mut records = 0;
        let failure = received(
            Some(COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED),
            recorded,
            || records += 1,
        );
        assert_eq!(failure, Failure::BrowserExited);
        assert_eq!((records, failure_count() - before), (count, count));
    }
}
