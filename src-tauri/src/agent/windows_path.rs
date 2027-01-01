use std::path::PathBuf;
use windows_sys::Win32::Foundation::ERROR_SUCCESS;
use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
};

const LONGEST_VARIABLE: usize = 32_767;

pub(super) fn registered_dirs() -> Vec<PathBuf> {
    [
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
        (HKEY_CURRENT_USER, "Environment"),
    ]
    .into_iter()
    .filter_map(|(root, key)| read_path(root, key))
    .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
    .filter(|dir| dir.is_absolute())
    .collect()
}

fn read_path(root: HKEY, key: &str) -> Option<String> {
    let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() };
    let mut value = vec![0u16; LONGEST_VARIABLE + 1];
    let mut bytes = std::mem::size_of_val(value.as_slice()) as u32;
    let status = unsafe {
        RegGetValueW(
            root,
            wide(key).as_ptr(),
            wide("Path").as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            value.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    (status == ERROR_SUCCESS).then(|| {
        let length = value
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(value.len());
        String::from_utf16_lossy(&value[..length])
    })
}

#[cfg(test)]
#[path = "windows_path_tests.rs"]
mod tests;
