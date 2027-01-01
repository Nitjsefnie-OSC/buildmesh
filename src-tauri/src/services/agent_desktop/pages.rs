use std::path::Path;

const BROWSERS: [&str; 7] = [
    "chrome.exe",
    "msedge.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "vivaldi.exe",
    "chromium.exe",
];

const SINGLE_ARGUMENT: &str = "--single-argument";

pub fn is_browser(image: &str) -> bool {
    let name = image.rsplit(['\\', '/']).next().unwrap_or_default();
    BROWSERS
        .iter()
        .any(|browser| browser.eq_ignore_ascii_case(name))
}

fn has_own_profile(image: &str, arg: &str) -> bool {
    let firefox = image.to_ascii_lowercase().ends_with("firefox.exe");
    let flags: &[&str] = if firefox {
        &[
            "-profile",
            "--profile",
            "-headless",
            "--headless",
            "-contentproc",
        ]
    } else {
        &["--user-data-dir", "--headless", "--type"]
    };
    let name = arg.split('=').next().unwrap_or_default();
    flags.contains(&name)
}

pub fn requested(image: &str, line: &str, args: &[String]) -> Option<String> {
    if !is_browser(image) {
        return None;
    }
    let single = args.iter().position(|arg| arg == SINGLE_ARGUMENT);
    let flags = &args[..single.unwrap_or(args.len())];
    if flags.iter().any(|arg| has_own_profile(image, arg)) {
        return None;
    }
    if single.is_some() {
        let (_, page) = line.split_once(SINGLE_ARGUMENT)?;
        let page = page.trim().trim_matches('"');
        return web_page(page).or_else(|| local_file(page));
    }
    flags.iter().skip(1).rev().find_map(|arg| {
        let page = arg.strip_prefix("--app=").unwrap_or(arg);
        web_page(page).or_else(|| html_file(page))
    })
}

fn web_page(arg: &str) -> Option<String> {
    let lower = arg.to_ascii_lowercase();
    ["http://", "https://", "file://"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
        .then(|| tauri::Url::parse(arg).ok())
        .flatten()
        .map(|url| url.to_string())
}

fn local_file(arg: &str) -> Option<String> {
    tauri::Url::from_file_path(Path::new(arg))
        .ok()
        .map(|url| url.to_string())
}

fn html_file(arg: &str) -> Option<String> {
    let lower = arg.to_ascii_lowercase();
    (lower.ends_with(".html") || lower.ends_with(".htm"))
        .then(|| local_file(arg))
        .flatten()
}
