use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
use windows_sys::Win32::System::Registry::{
    RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
};

use crate::preferences::ConsoleDelegation;

pub const STARTUP_KEY: &str = r"Console\%%Startup";
const CONSOLE_HOST: &str = "{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}";
const CONSOLE: &str = "DelegationConsole";
const TERMINAL: &str = "DelegationTerminal";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn check(status: u32, action: &str) -> Result<(), String> {
    if status == ERROR_SUCCESS {
        return Ok(());
    }
    Err(format!(
        "could not {action} the Windows default terminal: {}",
        std::io::Error::from_raw_os_error(status as i32)
    ))
}

fn read(key: &str, name: &str) -> Result<Option<String>, String> {
    let mut value = [0u16; 128];
    let mut bytes = std::mem::size_of_val(&value) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            wide(key).as_ptr(),
            wide(name).as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            value.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    check(status, "read")?;
    let length = value
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(value.len());
    Ok(Some(String::from_utf16_lossy(&value[..length])))
}

fn write(key: &str, name: &str, value: Option<&str>) -> Result<(), String> {
    let (key, name) = (wide(key), wide(name));
    let status = match value {
        Some(value) => {
            let value = wide(value);
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    key.as_ptr(),
                    name.as_ptr(),
                    REG_SZ,
                    value.as_ptr().cast(),
                    std::mem::size_of_val(value.as_slice()) as u32,
                )
            }
        }
        None => match unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) }
        {
            ERROR_FILE_NOT_FOUND => ERROR_SUCCESS,
            status => status,
        },
    };
    check(status, "change")
}

fn current(key: &str) -> Result<ConsoleDelegation, String> {
    Ok(ConsoleDelegation {
        console: read(key, CONSOLE)?,
        terminal: read(key, TERMINAL)?,
    })
}

fn apply(key: &str, delegation: &ConsoleDelegation) -> Result<(), String> {
    write(key, CONSOLE, delegation.console.as_deref())?;
    write(key, TERMINAL, delegation.terminal.as_deref())
}

fn is_console_host(delegation: &ConsoleDelegation) -> bool {
    delegation
        .console
        .as_deref()
        .is_some_and(|value| value.eq_ignore_ascii_case(CONSOLE_HOST))
}

pub fn select(key: &str) -> Result<Option<ConsoleDelegation>, String> {
    let before = current(key)?;
    if is_console_host(&before) {
        return Ok(None);
    }
    let host = ConsoleDelegation {
        console: Some(CONSOLE_HOST.into()),
        terminal: Some(CONSOLE_HOST.into()),
    };
    if let Err(error) = apply(key, &host) {
        let _ = apply(key, &before);
        return Err(error);
    }
    Ok(Some(before))
}

pub fn restore(key: &str, before: &ConsoleDelegation) -> Result<bool, String> {
    let selected = is_console_host(&current(key)?);
    if selected {
        apply(key, before)?;
    }
    Ok(selected)
}
