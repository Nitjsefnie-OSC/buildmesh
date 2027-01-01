use super::recovery::{self, Failure};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{take_pwstr, ProcessFailedEventHandler};
use windows_core::{Interface, PWSTR};

static FAILURES: AtomicU64 = AtomicU64::new(0);

pub(super) fn failure_count() -> u64 {
    FAILURES.load(Ordering::Relaxed)
}

pub(crate) fn subscribe(window: &tauri::WebviewWindow) {
    let app = window.app_handle().clone();
    if let Err(error) = window.with_webview(move |webview| {
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| attach(&core, app))
        };
        if let Err(error) = result {
            tracing::warn!(%error, "WebView2 ProcessFailed subscription failed");
        }
    }) {
        tracing::warn!(%error, "Could not access the WebView2 for crash recovery");
    }
}

unsafe fn attach(webview: &ICoreWebView2, app: AppHandle) -> windows_core::Result<()> {
    let record_failures = super::diagnostics_enabled();
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let args = args.as_ref();
        let kind = args.and_then(|args| unsafe { failed_kind(args) });
        let failure = received(kind, record_failures, || unsafe { record(args, kind) });
        recovery::perform(&app, recovery::failed(failure));
        Ok(())
    }));
    let mut token = 0;
    unsafe { webview.add_ProcessFailed(&handler, &mut token) }
}

fn received(
    kind: Option<COREWEBVIEW2_PROCESS_FAILED_KIND>,
    record_failures: bool,
    record: impl FnOnce(),
) -> Failure {
    if record_failures {
        FAILURES.fetch_add(1, Ordering::Relaxed);
        record();
    }
    kind.map_or(Failure::Other, failure)
}

unsafe fn failed_kind(
    args: &ICoreWebView2ProcessFailedEventArgs,
) -> Option<COREWEBVIEW2_PROCESS_FAILED_KIND> {
    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
    unsafe { args.ProcessFailedKind(&mut kind) }.ok()?;
    Some(kind)
}

fn failure(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> Failure {
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => Failure::BrowserExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => Failure::RendererExited,
        _ => Failure::Other,
    }
}

unsafe fn record(
    args: Option<&ICoreWebView2ProcessFailedEventArgs>,
    kind: Option<COREWEBVIEW2_PROCESS_FAILED_KIND>,
) {
    let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
    let mut exit_code = 0;
    let mut description = PWSTR::null();
    let kind = kind.map(kind_name);
    let extended = args.and_then(|args| args.cast::<ICoreWebView2ProcessFailedEventArgs2>().ok());
    let reason = extended
        .as_ref()
        .and_then(|args| unsafe { args.Reason(&mut reason) }.ok())
        .map(|()| reason_name(reason));
    let exit_code = extended
        .as_ref()
        .and_then(|args| unsafe { args.ExitCode(&mut exit_code) }.ok())
        .map(|()| exit_code.to_string());
    let description = extended
        .as_ref()
        .and_then(|args| unsafe { args.ProcessDescription(&mut description) }.ok())
        .map(|()| take_pwstr(description));

    tracing::error!(
        git_sha = env!("GIT_SHA"),
        kind = %kind.as_deref().unwrap_or("unavailable"),
        reason = %reason.as_deref().unwrap_or("unavailable"),
        exit_code = %exit_code.as_deref().unwrap_or("unavailable"),
        process_description = ?description.as_deref().unwrap_or("unavailable"),
        "WebView2 ProcessFailed"
    );
}

fn kind_name(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> String {
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => "BrowserProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "RenderProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "RenderProcessUnresponsive",
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => "FrameRenderProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "GpuProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED => "UtilityProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED => {
            "SandboxHelperProcessExited"
        }
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED => "PpapiPluginProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED => "PpapiBrokerProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED => "UnknownProcessExited",
        _ => return format!("Unknown({})", kind.0),
    }
    .to_owned()
}

fn reason_name(reason: COREWEBVIEW2_PROCESS_FAILED_REASON) -> String {
    match reason {
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED => "Unexpected",
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "Unresponsive",
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "Terminated",
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "Crashed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "LaunchFailed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "OutOfMemory",
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "ProfileDeleted",
        _ => return format!("Unknown({})", reason.0),
    }
    .to_owned()
}

#[cfg(test)]
#[path = "webview2_tests.rs"]
mod webview2_tests;
