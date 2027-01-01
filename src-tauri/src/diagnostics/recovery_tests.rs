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
    assert!(lifecycle.close_acknowledged());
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

    assert_eq!(lifecycle.prompt_answered(false), PromptAction::KeepRunning);
    assert!(matches!(
        lifecycle.close_requested(),
        CloseAction::AwaitAcknowledgement(_)
    ));
}

#[test]
fn a_renderer_that_comes_back_leaves_the_close_to_the_open_prompt() {
    let mut lifecycle = Lifecycle::new();
    let CloseAction::AwaitAcknowledgement(request) = lifecycle.close_requested() else {
        panic!("the first close waits");
    };
    assert!(lifecycle.close_timed_out(request));
    assert!(!lifecycle.close_acknowledged());
    assert_eq!(lifecycle.prompt_answered(true), PromptAction::Exit);
}

#[test]
fn each_close_request_is_decided_once_even_after_a_late_acknowledgement() {
    let mut lifecycle = Lifecycle::new();
    let CloseAction::AwaitAcknowledgement(first) = lifecycle.close_requested() else {
        panic!("the first close waits");
    };
    assert!(lifecycle.close_timed_out(first));
    lifecycle.prompt_answered(false);
    let CloseAction::AwaitAcknowledgement(second) = lifecycle.close_requested() else {
        panic!("a close after the prompt waits");
    };
    assert!(lifecycle.close_acknowledged());
    assert!(!lifecycle.close_timed_out(second));
    assert!(!lifecycle.close_acknowledged());
}

#[test]
fn a_stale_prompt_cannot_take_back_an_exit() {
    for (ending, yes) in [
        (Ending::User, PromptAction::Ignore),
        (Ending::Recovery, PromptAction::Exit),
    ] {
        let mut lifecycle = Lifecycle::new();
        let CloseAction::AwaitAcknowledgement(request) = lifecycle.close_requested() else {
            panic!("the first close waits");
        };
        assert!(lifecycle.close_timed_out(request));
        match ending {
            Ending::User => lifecycle.exit_requested(),
            Ending::Recovery => {
                lifecycle.failed(Failure::BrowserExited, Instant::now());
            }
        }
        assert_eq!(lifecycle.prompt_answered(false), PromptAction::Ignore);
        assert_eq!(lifecycle.prompt_answered(true), yes, "{ending:?}");
        assert!(!lifecycle.recovery_owns_exit(), "{ending:?}");
    }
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
