use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use once_cell::sync::{Lazy, OnceCell};
use parking_lot::Mutex;
use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, HANDLE, HWND, INVALID_HANDLE_VALUE, UNICODE_STRING,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, INFINITE,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};
use windows_sys::Win32::System::IO::{
    CreateIoCompletionPort, GetQueuedCompletionStatus, OVERLAPPED,
};
use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
use windows_sys::Win32::UI::Shell::CommandLineToArgvW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, GetWindowThreadProcessId, EVENT_SYSTEM_FOREGROUND, MSG,
    WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
};

use super::{pages, state};
use crate::process_util::JobHandle;

const REFRESH: Duration = Duration::from_secs(1);
const MSG_ACTIVE_PROCESS_ZERO: u32 = 4;
const MSG_NEW_PROCESS: u32 = 6;
const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(
        process: HANDLE,
        class: u32,
        information: *mut core::ffi::c_void,
        length: u32,
        returned: *mut u32,
    ) -> i32;
}

static PORT: OnceCell<isize> = OnceCell::new();
static NEXT_KEY: AtomicUsize = AtomicUsize::new(1);
static WATCHED: Lazy<Mutex<HashMap<usize, i64>>> = Lazy::new(Default::default);
static FOCUS_NODES: Lazy<Mutex<Vec<i64>>> = Lazy::new(Default::default);

fn port() -> Result<isize, String> {
    PORT.get_or_try_init(|| {
        let port =
            unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1) };
        if port.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let port = port as isize;
        std::thread::Builder::new()
            .name("agent-desktop-watch".into())
            .spawn(move || watch_loop(port))
            .map_err(|error| error.to_string())?;
        Ok(port)
    })
    .copied()
}

pub fn watch(node_id: i64, job: &JobHandle) -> Result<(), String> {
    let port = port()?;
    let key = NEXT_KEY.fetch_add(1, Ordering::Relaxed);
    WATCHED.lock().insert(key, node_id);
    if job.report_to(port, key) {
        return Ok(());
    }
    WATCHED.lock().remove(&key);
    Err(std::io::Error::last_os_error().to_string())
}

fn watch_loop(port: isize) {
    let mut refreshed = Instant::now();
    loop {
        let (mut message, mut key) = (0u32, 0usize);
        let mut detail: *mut OVERLAPPED = std::ptr::null_mut();
        let idle = WATCHED.lock().is_empty();
        let timeout = if idle {
            INFINITE
        } else {
            REFRESH.as_millis() as u32
        };
        let received = unsafe {
            GetQueuedCompletionStatus(port as HANDLE, &mut message, &mut key, &mut detail, timeout)
        } != 0;
        if received {
            let node_id = WATCHED.lock().get(&key).copied();
            match (message, node_id) {
                (MSG_NEW_PROCESS, Some(node_id)) => intercept_page(node_id, detail as usize as u32),
                (MSG_ACTIVE_PROCESS_ZERO, Some(node_id)) => {
                    let mut watched = WATCHED.lock();
                    watched.remove(&key);
                    let replaced = watched.values().any(|other| *other == node_id);
                    drop(watched);
                    if !replaced {
                        state::update(|states| states.end(node_id));
                    }
                }
                _ => {}
            }
        }
        if refreshed.elapsed() >= REFRESH {
            refresh_windows();
            refreshed = Instant::now();
        }
    }
}

pub(super) fn refresh_windows() {
    let nodes: Vec<i64> = WATCHED.lock().values().copied().collect();
    if nodes.is_empty() {
        return;
    }
    let Ok(windows) = super::platform::list_windows(super::CAPTURE_TIMEOUT) else {
        return;
    };
    for node_id in nodes {
        let mut own = windows.clone();
        let process = crate::agent::process::PROCESS_REGISTRY.get(&node_id);
        let job = process.as_ref().and_then(|process| process.job.as_ref());
        own.retain(|window| job.is_some_and(|job| job.contains_process(window.process_id)));
        state::update(|states| states.set_windows(node_id, own));
    }
}

fn intercept_page(node_id: i64, process_id: u32) {
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            process_id,
        )
    };
    if process.is_null() {
        return;
    }
    let page = image_path(process)
        .filter(|image| pages::is_browser(image) && belongs_to(node_id, process_id))
        .and_then(|image| {
            let (line, args) = command_line(process)?;
            pages::requested(&image, &line, &args)
        });
    if let Some(page) = page {
        state::update(|states| states.add_page(node_id, page));
        unsafe { TerminateProcess(process, 0) };
    }
    unsafe { CloseHandle(process) };
}

fn belongs_to(node_id: i64, process_id: u32) -> bool {
    crate::agent::process::PROCESS_REGISTRY
        .get(&node_id)
        .and_then(|process| {
            process
                .job
                .as_ref()
                .map(|job| job.contains_process(process_id))
        })
        .unwrap_or(false)
}

fn image_path(process: HANDLE) -> Option<String> {
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    let found = unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) };
    (found != 0).then(|| String::from_utf16_lossy(&path[..length as usize]))
}

fn command_line(process: HANDLE) -> Option<(String, Vec<String>)> {
    let mut buffer = vec![0u64; 8 * 1024];
    let status = unsafe {
        NtQueryInformationProcess(
            process,
            PROCESS_COMMAND_LINE_INFORMATION,
            buffer.as_mut_ptr().cast(),
            (buffer.len() * 8) as u32,
            &mut 0,
        )
    };
    if status < 0 {
        return None;
    }
    unsafe {
        let text = &*(buffer.as_ptr() as *const UNICODE_STRING);
        if text.Buffer.is_null() || text.Length == 0 {
            return None;
        }
        let mut line = std::slice::from_raw_parts(text.Buffer, text.Length as usize / 2).to_vec();
        let text = String::from_utf16_lossy(&line);
        line.push(0);
        let mut count = 0;
        let argv = CommandLineToArgvW(line.as_ptr(), &mut count);
        if argv.is_null() {
            return None;
        }
        let args = std::slice::from_raw_parts(argv, count as usize)
            .iter()
            .map(|&arg| {
                let length = (0..).take_while(|&at| *arg.add(at) != 0).count();
                String::from_utf16_lossy(std::slice::from_raw_parts(arg, length))
            })
            .collect();
        LocalFree(argv.cast());
        Some((text, args))
    }
}

pub fn watch_focus(node_id: i64) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    let mut nodes = FOCUS_NODES.lock();
    if !nodes.contains(&node_id) {
        nodes.push(node_id);
    }
    drop(nodes);
    STARTED.call_once(|| {
        let _ = std::thread::Builder::new()
            .name("agent-focus-watch".into())
            .spawn(|| unsafe {
                let hook = SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    std::ptr::null_mut(),
                    Some(foreground_changed),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                );
                if hook.is_null() {
                    tracing::warn!("cannot watch for agent windows taking focus");
                    return;
                }
                let mut message: MSG = std::mem::zeroed();
                while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                    DispatchMessageW(&message);
                }
            });
    });
}

pub fn stop_watching_focus(node_id: i64) {
    FOCUS_NODES.lock().retain(|node| *node != node_id);
}

pub(super) unsafe extern "system" fn foreground_changed(
    _hook: HWINEVENTHOOK,
    _event: u32,
    window: HWND,
    _object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    let mut process_id = 0;
    GetWindowThreadProcessId(window, &mut process_id);
    let nodes = FOCUS_NODES.lock().clone();
    let owner = nodes
        .into_iter()
        .find(|node_id| belongs_to(*node_id, process_id));
    if let Some(node_id) = owner {
        if crate::preferences::load().is_ok_and(|prefs| prefs.background_agent_windows) {
            return;
        }
        state::update(|states| states.set_took_focus(node_id, true));
    }
}
