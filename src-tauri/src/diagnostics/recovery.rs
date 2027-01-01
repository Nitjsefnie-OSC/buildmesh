use std::time::{Duration, Instant};

const RENDERER_RETRY_WINDOW: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Failure {
    BrowserExited,
    RendererExited,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Ignore,
    Reload,
    Relaunch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseAction {
    Ignore,
    Exit,
    AwaitAcknowledgement(u64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PromptAction {
    Ignore,
    Exit,
    KeepRunning,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    User,
    Recovery,
}

#[derive(Debug)]
struct Lifecycle {
    renderer_lost: bool,
    last_renderer_exit: Option<Instant>,
    close_requests: u64,
    pending_close: Option<u64>,
    prompting: bool,
    ending: Option<Ending>,
}

impl Lifecycle {
    const fn new() -> Self {
        Self {
            renderer_lost: false,
            last_renderer_exit: None,
            close_requests: 0,
            pending_close: None,
            prompting: false,
            ending: None,
        }
    }

    fn failed(&mut self, failure: Failure, now: Instant) -> Action {
        if self.ending.is_some() {
            return Action::Ignore;
        }
        match failure {
            Failure::Other => Action::Ignore,
            Failure::BrowserExited => self.start_recovery(),
            Failure::RendererExited => {
                let repeated = self
                    .last_renderer_exit
                    .replace(now)
                    .is_some_and(|last| now.duration_since(last) < RENDERER_RETRY_WINDOW);
                if repeated {
                    self.start_recovery()
                } else {
                    Action::Reload
                }
            }
        }
    }

    fn start_recovery(&mut self) -> Action {
        if self.ending.is_some() {
            return Action::Ignore;
        }
        self.renderer_lost = true;
        self.ending = Some(Ending::Recovery);
        Action::Relaunch
    }

    fn recovery_owns_exit(&self) -> bool {
        self.ending == Some(Ending::Recovery)
    }

    fn exit_requested(&mut self) {
        self.ending = Some(Ending::User);
    }

    fn close_requested(&mut self) -> CloseAction {
        if self.renderer_lost {
            self.ending = Some(Ending::User);
            return CloseAction::Exit;
        }
        if self.ending.is_some() || self.pending_close.is_some() || self.prompting {
            return CloseAction::Ignore;
        }
        self.close_requests += 1;
        self.pending_close = Some(self.close_requests);
        CloseAction::AwaitAcknowledgement(self.close_requests)
    }

    fn awaits_acknowledgement(&self, request: u64) -> bool {
        self.ending.is_none() && self.pending_close == Some(request)
    }

    fn close_acknowledged(&mut self) -> bool {
        self.pending_close.take().is_some()
    }

    fn close_timed_out(&mut self, request: u64) -> bool {
        if !self.awaits_acknowledgement(request) {
            return false;
        }
        self.pending_close = None;
        self.prompting = true;
        true
    }

    fn prompt_answered(&mut self, exit: bool) -> PromptAction {
        self.prompting = false;
        match (exit, self.ending) {
            (true, Some(Ending::User)) | (false, Some(_)) => PromptAction::Ignore,
            (true, _) => {
                self.ending = Some(Ending::User);
                PromptAction::Exit
            }
            (false, None) => PromptAction::KeepRunning,
        }
    }
}

#[cfg(windows)]
pub(crate) use native::{close_acknowledged, close_requested, exit_requested, recovery_owns_exit};
#[cfg(windows)]
pub(super) use native::{failed, perform};

#[cfg(windows)]
mod native {
    use super::{Action, CloseAction, Failure, Lifecycle, PromptAction};
    use crate::diagnostics::{
        clear_expected_exit, mark_expected_exit, watchdog, ExpectedExitReason,
    };
    use crate::instance_guard::wide;
    use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_ICONERROR, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND, MB_YESNO,
        MESSAGEBOX_RESULT, MESSAGEBOX_STYLE,
    };

    const CLOSE_ACKNOWLEDGEMENT_TIMEOUT: Duration = Duration::from_secs(5);
    const RECOVERY_EXIT_CODE: i32 = 70;

    static LIFECYCLE: Mutex<Lifecycle> = Mutex::new(Lifecycle::new());
    static CLOSE_ACKNOWLEDGED: Condvar = Condvar::new();

    fn lifecycle() -> MutexGuard<'static, Lifecycle> {
        LIFECYCLE.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn recovery_owns_exit() -> bool {
        lifecycle().recovery_owns_exit()
    }

    pub(crate) fn exit_requested() {
        lifecycle().exit_requested();
    }

    pub(crate) fn close_acknowledged() -> bool {
        let renderer_decides = lifecycle().close_acknowledged();
        CLOSE_ACKNOWLEDGED.notify_all();
        renderer_decides
    }

    pub(in crate::diagnostics) fn failed(failure: Failure) -> Action {
        lifecycle().failed(failure, Instant::now())
    }

    pub(in crate::diagnostics) fn perform(app: &AppHandle, action: Action) {
        let app = app.clone();
        let started = match action {
            Action::Ignore => return,
            Action::Reload => spawn("webview2-reload", move || reload(&app)),
            Action::Relaunch => spawn("webview2-recovery", relaunch),
        };
        if let Err(error) = started {
            tracing::error!(%error, ?action, "Could not start the WebView2 recovery");
        }
    }

    fn spawn(name: &str, work: impl FnOnce() + Send + 'static) -> std::io::Result<()> {
        std::thread::Builder::new()
            .name(name.into())
            .spawn(work)
            .map(|_| ())
    }

    fn reload(app: &AppHandle) {
        tracing::warn!("WebView2 renderer process exited: reloading the window");
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let handle = app.clone();
        let asked = window.with_webview(move |webview| {
            let result = unsafe {
                webview
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.Reload())
            };
            if let Err(error) = result {
                reload_failed(&handle, &error);
            }
        });
        if let Err(error) = asked {
            reload_failed(app, &error);
        }
    }

    fn reload_failed(app: &AppHandle, error: &dyn std::fmt::Display) {
        tracing::error!(%error, "The WebView2 reload failed");
        let action = lifecycle().start_recovery();
        perform(app, action);
    }

    fn relaunch() {
        let restarts = watchdog::will_relaunch();
        tracing::error!(restarts, "WebView2 is lost: closing Buildmesh to recover");
        if !restarts {
            message_box(
                "The window of Buildmesh stopped working, and Buildmesh can't restart itself \
                 right now.\n\nChoose OK to close it, then start Buildmesh again. Agents that \
                 support it resume where they stopped.",
                MB_OK | MB_ICONERROR,
            );
        }
        if !recovery_owns_exit() {
            return;
        }
        crate::suspend_and_stop_agents();

        let lifecycle = lifecycle();
        if !lifecycle.recovery_owns_exit() {
            return;
        }
        crate::finish_logs_and_unpublish();
        if restarts {
            clear_expected_exit();
        } else {
            mark_expected_exit(ExpectedExitReason::RecoveryUnavailable);
        }
        std::process::exit(RECOVERY_EXIT_CODE);
    }

    pub(crate) fn close_requested(app: &AppHandle) {
        let action = lifecycle().close_requested();
        match action {
            CloseAction::Ignore => {}
            CloseAction::Exit => app.exit(0),
            CloseAction::AwaitAcknowledgement(request) => {
                let app = app.clone();
                let waiting = spawn("window-close", move || {
                    let (mut lifecycle, _) = CLOSE_ACKNOWLEDGED
                        .wait_timeout_while(
                            lifecycle(),
                            CLOSE_ACKNOWLEDGEMENT_TIMEOUT,
                            |lifecycle| lifecycle.awaits_acknowledgement(request),
                        )
                        .unwrap_or_else(PoisonError::into_inner);
                    let unanswered = lifecycle.close_timed_out(request);
                    drop(lifecycle);
                    if unanswered {
                        ask_to_exit(&app);
                    }
                });
                if let Err(error) = waiting {
                    tracing::error!(%error, "Could not watch the window close request");
                }
            }
        }
    }

    fn ask_to_exit(app: &AppHandle) {
        tracing::warn!("The window did not answer a close request: asking the user");
        let answer = message_box(
            "Buildmesh isn't responding. Exit anyway?",
            MB_YESNO | MB_ICONWARNING,
        );
        let mut lifecycle = lifecycle();
        match lifecycle.prompt_answered(answer == IDYES) {
            PromptAction::Ignore => {}
            PromptAction::Exit => {
                drop(lifecycle);
                app.exit(0);
            }
            PromptAction::KeepRunning => crate::cancel_close_request(),
        }
    }

    fn message_box(text: &str, style: MESSAGEBOX_STYLE) -> MESSAGEBOX_RESULT {
        let text = wide(text);
        let caption = wide("Buildmesh");
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                style | MB_SETFOREGROUND,
            )
        }
    }
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod recovery_tests;
