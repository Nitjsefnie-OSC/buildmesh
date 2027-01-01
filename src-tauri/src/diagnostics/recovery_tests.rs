use super::*;

fn seconds(start: Instant, seconds: u64) -> Instant {
    start + Duration::from_secs(seconds)
}

#[test]
fn only_a_lost_browser_or_renderer_process_starts_an_action() {
    let now = Instant::now();
    for (failure, action) in [
        (Failure::BrowserExited, Action::Relaunch),
        (Failure::RendererExited, Action::Reload),
        (Failure::Other, Action::Ignore),
    ] {
        assert_eq!(Lifecycle::new().failed(failure, now), action, "{failure:?}");
    }
}

#[test]
fn a_renderer_that_exits_again_within_a_minute_relaunches_the_app() {
    let start = Instant::now();
    let mut lifecycle = Lifecycle::new();
    for (at, action) in [
        (0, Action::Reload),
        (60, Action::Reload),
        (119, Action::Relaunch),
    ] {
        assert_eq!(
            lifecycle.failed(Failure::RendererExited, seconds(start, at)),
            action,
            "{at} s"
        );
    }
}

#[test]
fn several_failures_start_one_recovery() {
    let now = Instant::now();
    let mut lifecycle = Lifecycle::new();
    assert_eq!(
        lifecycle.failed(Failure::BrowserExited, now),
        Action::Relaunch
    );
    for failure in [
        Failure::BrowserExited,
        Failure::RendererExited,
        Failure::Other,
    ] {
        assert_eq!(lifecycle.failed(failure, now), Action::Ignore);
    }
    assert_eq!(lifecycle.start_recovery(), Action::Ignore);
    assert!(lifecycle.recovery_owns_exit());
}

#[test]
fn a_process_that_ends_while_the_app_exits_starts_no_recovery() {
    let mut lifecycle = Lifecycle::new();
    lifecycle.exit_requested();
    assert_eq!(
        lifecycle.failed(Failure::BrowserExited, Instant::now()),
        Action::Ignore
    );
    assert!(!lifecycle.recovery_owns_exit());
}

#[test]
fn a_close_without_a_renderer_exits_and_takes_the_exit_from_the_recovery() {
    let mut lifecycle = Lifecycle::new();
    lifecycle.failed(Failure::BrowserExited, Instant::now());
    assert!(lifecycle.recovery_owns_exit());
    assert_eq!(lifecycle.close_requested(), CloseAction::Exit);
    assert!(!lifecycle.recovery_owns_exit());
    assert_eq!(lifecycle.close_requested(), CloseAction::Exit);
}

#[test]
fn an_acknowledged_close_never_prompts() {
    let mut lifecycle = Lifecycle::new();
    let CloseAction::AwaitAcknowledgement(first) = lifecycle.close_requested() else {
        panic!("the first close waits");
    };
    lifecycle.close_acknowledged();
    assert!(!lifecycle.close_timed_out(first));

    let CloseAction::AwaitAcknowledgement(second) = lifecycle.close_requested() else {
        panic!("a close after an acknowledged one waits");
    };
    assert!(!lifecycle.close_timed_out(first));
    assert!(lifecycle.close_timed_out(second));
}

#[test]
fn an_unanswered_close_prompts_once_until_the_user_answers() {
    let mut lifecycle = Lifecycle::new();
    let CloseAction::AwaitAcknowledgement(request) = lifecycle.close_requested() else {
        panic!("the first close waits");
    };
    assert_eq!(lifecycle.close_requested(), CloseAction::Ignore);
    assert!(lifecycle.close_timed_out(request));
    assert!(!lifecycle.close_timed_out(request));
    assert_eq!(lifecycle.close_requested(), CloseAction::Ignore);

    lifecycle.prompt_answered();
    assert!(matches!(
        lifecycle.close_requested(),
        CloseAction::AwaitAcknowledgement(_)
    ));
}

#[test]
fn an_unanswered_close_leaves_a_later_crash_to_the_recovery() {
    let mut lifecycle = Lifecycle::new();
    let CloseAction::AwaitAcknowledgement(request) = lifecycle.close_requested() else {
        panic!("the first close waits");
    };
    assert_eq!(
        lifecycle.failed(Failure::BrowserExited, Instant::now()),
        Action::Relaunch
    );
    assert!(!lifecycle.close_timed_out(request));
    assert!(lifecycle.recovery_owns_exit());
}
