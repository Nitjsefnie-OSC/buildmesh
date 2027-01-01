use std::ffi::OsString;
use std::io::Error as IoError;
use std::sync::mpsc;
use std::time::Duration;

use once_cell::sync::OnceCell;
use portable_pty::CommandBuilder;
use windows_sys::Win32::Foundation::{GENERIC_ALL, HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject,
    BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
};
use windows_sys::Win32::Storage::Xps::PrintWindow;
use windows_sys::Win32::System::StationsAndDesktops::{
    CreateDesktopW, EnumDesktopWindows, SetThreadDesktop, HDESK,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsHungAppWindow, IsIconic,
    IsWindowVisible, PW_RENDERFULLCONTENT,
};

use super::{AgentWindow, SpawnedPty};

pub(super) const DESKTOP_NAME: &str = "BuildmeshAgents";

static DESKTOP: OnceCell<isize> = OnceCell::new();

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn desktop() -> Result<HDESK, String> {
    DESKTOP
        .get_or_try_init(|| {
            let name = wide(DESKTOP_NAME);
            let handle = unsafe {
                CreateDesktopW(
                    name.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    GENERIC_ALL,
                    std::ptr::null(),
                )
            };
            if handle.is_null() {
                Err(format!(
                    "CreateDesktopW failed: {}",
                    IoError::last_os_error()
                ))
            } else {
                Ok(handle as isize)
            }
        })
        .map(|handle| *handle as HDESK)
}

pub struct AgentDesktop;

impl AgentDesktop {
    pub fn open() -> Result<Self, String> {
        desktop().map(|_| Self)
    }

    pub fn spawn(&self, cmd: &CommandBuilder, rows: u16, cols: u16) -> Result<SpawnedPty, String> {
        let argv = resolved_argv(cmd);
        let env: Vec<(String, String)> = cmd
            .iter_full_env_as_str()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect();
        let cwd = cmd
            .get_cwd()
            .map(std::path::PathBuf::from)
            .filter(|dir| dir.is_dir())
            .or_else(|| cmd.get_env("USERPROFILE").map(std::path::PathBuf::from))
            .filter(|dir| dir.is_dir())
            .map(|dir| dir.to_string_lossy().into_owned());
        let (child, pty) = crate::sandbox::conpty::spawn_on_desktop(
            &crate::sandbox::spawn::argv_to_cmdline(&argv),
            cwd.as_deref(),
            &env,
            rows,
            cols,
            DESKTOP_NAME,
        )?;
        Ok((Box::new(child), Box::new(pty)))
    }
}

pub(super) fn resolved_argv(cmd: &CommandBuilder) -> Vec<OsString> {
    let mut argv = cmd.get_argv().clone();
    if let Some(program) = argv.first_mut() {
        let cwd = cmd
            .get_cwd()
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_default();
        if let Ok(path) = which::which_in(&*program, cmd.get_env("PATH"), cwd) {
            *program = path.into_os_string();
        }
    }
    argv
}

fn on_desktop<T: Send + 'static>(
    timeout: Duration,
    work: impl FnOnce(HDESK) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    desktop()?;
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("agent-desktop".into())
        .spawn(move || {
            let result = desktop().and_then(|handle| {
                if unsafe { SetThreadDesktop(handle) } == 0 {
                    return Err(format!(
                        "SetThreadDesktop failed: {}",
                        IoError::last_os_error()
                    ));
                }
                work(handle)
            });
            let _ = sender.send(result);
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(timeout)
        .map_err(|_| "the window did not answer in time".to_string())?
}

pub fn list_windows(timeout: Duration) -> Result<Vec<AgentWindow>, String> {
    on_desktop(timeout, |handle| {
        let mut windows: Vec<AgentWindow> = Vec::new();
        unsafe {
            EnumDesktopWindows(handle, Some(collect), &mut windows as *mut _ as LPARAM);
        }
        Ok(windows)
    })
}

unsafe extern "system" fn collect(hwnd: HWND, out: LPARAM) -> i32 {
    let windows = &mut *(out as *mut Vec<AgentWindow>);
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }
    let mut rect: RECT = std::mem::zeroed();
    GetWindowRect(hwnd, &mut rect);
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    if width <= 1 || height <= 1 {
        return 1;
    }
    let mut process_id = 0;
    GetWindowThreadProcessId(hwnd, &mut process_id);
    let mut title = [0u16; 256];
    let length = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32).max(0) as usize;
    windows.push(AgentWindow {
        id: hwnd as isize as i64,
        process_id,
        title: String::from_utf16_lossy(&title[..length]),
        width,
        height,
        minimized: IsIconic(hwnd) != 0,
        responding: IsHungAppWindow(hwnd) == 0,
    });
    1
}

struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut u8,
}

impl Canvas {
    fn new(width: i32, height: i32) -> Result<Self, String> {
        unsafe {
            let dc = CreateCompatibleDC(std::ptr::null_mut());
            if dc.is_null() {
                return Err("CreateCompatibleDC failed".into());
            }
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..std::mem::zeroed()
            };
            let mut bits = std::ptr::null_mut();
            let bitmap = CreateDIBSection(
                dc,
                &info,
                DIB_RGB_COLORS,
                &mut bits,
                std::ptr::null_mut(),
                0,
            );
            if bitmap.is_null() || bits.is_null() {
                DeleteDC(dc);
                return Err("CreateDIBSection failed".into());
            }
            let previous = SelectObject(dc, bitmap as HGDIOBJ);
            Ok(Self {
                dc,
                bitmap,
                previous,
                bits: bits.cast(),
            })
        }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            DeleteObject(self.bitmap as HGDIOBJ);
            DeleteDC(self.dc);
        }
    }
}

pub fn capture_png(window: i64, timeout: Duration) -> Result<Vec<u8>, String> {
    let (rgb, width, height) = on_desktop(timeout, move |_| {
        let hwnd = window as isize as HWND;
        unsafe {
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return Err("the window has closed".into());
            }
            let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
            if width <= 0 || height <= 0 {
                return Err("the window has no area".into());
            }
            let canvas = Canvas::new(width, height)?;
            if PrintWindow(hwnd, canvas.dc, PW_RENDERFULLCONTENT) == 0 {
                return Err(format!("PrintWindow failed: {}", IoError::last_os_error()));
            }
            GdiFlush();
            let pixels =
                std::slice::from_raw_parts(canvas.bits, width as usize * height as usize * 4);
            let rgb: Vec<u8> = pixels
                .chunks_exact(4)
                .flat_map(|pixel| [pixel[2], pixel[1], pixel[0]])
                .collect();
            Ok((rgb, width as u32, height as u32))
        }
    })?;
    encode_png(&rgb, width, height).map_err(|error| error.to_string())
}

fn encode_png(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, png::EncodingError> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(rgb)?;
    writer.finish()?;
    Ok(out)
}
