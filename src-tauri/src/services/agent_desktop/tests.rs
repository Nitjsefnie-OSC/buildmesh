use portable_pty::CommandBuilder;

use super::state::States;
use super::{
    apply_to_command, insert_before_prompt, pages, token_for, token_matches,
    user_sets_instructions, wanted, AgentWindow, CHROMIUM_VARIABLE, INSTRUCTIONS, URL_VARIABLE,
};
use crate::models::EnvType;

#[test]
fn only_an_enabled_unsandboxed_agent_leaves_the_user_desktop() {
    assert_eq!(wanted(true, false, false), cfg!(windows));
    assert!(!wanted(false, false, false));
    assert!(!wanted(true, true, false));
    assert!(!wanted(true, false, true));
}

#[test]
fn a_token_opens_only_its_own_node() {
    assert!(token_matches(7, &token_for(7)));
    assert!(!token_matches(8, &token_for(7)));
    assert!(!token_matches(7, ""));
}

#[test]
fn a_wsl_agent_receives_the_url_through_wslenv() {
    let mut wsl = CommandBuilder::new("agent");
    wsl.env("WSLENV", "KEEP/u");
    apply_to_command(&mut wsl, EnvType::Wsl, 7);
    let forwarded = wsl
        .get_env("WSLENV")
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert!(forwarded.contains("KEEP/u"), "{forwarded}");
    assert!(
        forwarded.contains(&format!("{URL_VARIABLE}/u")),
        "{forwarded}"
    );

    let mut native = CommandBuilder::new("agent");
    native.env("WSLENV", "KEEP/u");
    apply_to_command(&mut native, EnvType::Windows, 7);
    assert_eq!(native.get_env("WSLENV").unwrap(), "KEEP/u");
    let url = native.get_env(URL_VARIABLE).unwrap().to_string_lossy();
    assert!(url.contains(&format!("/7/{}", token_for(7))), "{url}");
}

fn page(image: &str, args: &[&str]) -> Option<String> {
    let args: Vec<String> = std::iter::once(&image)
        .chain(args)
        .map(|arg| arg.to_string())
        .collect();
    pages::requested(image, &args.join(" "), &args)
}

#[test]
fn a_page_for_the_users_browser_is_offered_to_the_user() {
    let chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe";
    let url = "https://example.com/login?a=1&b=2";
    for (image, args) in [
        (chrome, &["--single-argument", url][..]),
        (chrome, &[url]),
        (r"C:\Edge\MSEdge.exe", &["--single-argument", url]),
        (r"C:\ff\firefox.exe", &["-osint", "-url", url]),
        (chrome, &["--app=https://example.com/login?a=1&b=2"]),
        (chrome, &["--profile-directory=Default", url]),
        (chrome, &["--remote-debugging-port=9222", url]),
    ] {
        assert_eq!(page(image, args).as_deref(), Some(url), "{image} {args:?}");
    }
}

#[test]
fn a_browser_the_agent_controls_is_left_alone() {
    let url = "http://localhost:5173/";
    for (image, args) in [
        ("chrome.exe", &["--user-data-dir=C:\\t", url][..]),
        (
            "chrome.exe",
            &["--user-data-dir=C:\\t", "--app=http://localhost/"],
        ),
        ("chrome.exe", &["--headless=new", url]),
        ("chrome.exe", &["--type=renderer", url]),
        ("firefox.exe", &["-profile", "C:\\t", url]),
        (
            "firefox.exe",
            &["-contentproc", "-appdir", "C:\\ff\\browser", "tab"],
        ),
        ("firefox.exe", &["-appdir", "C:\\ff\\browser"]),
        ("chrome.exe", &["--version"]),
        ("game.exe", &[url]),
    ] {
        assert_eq!(page(image, args), None, "{image} {args:?}");
    }
}

#[test]
fn instructions_stay_out_of_the_users_prompt() {
    let mut args: Vec<String> = ["--model", "x", "--", "fix -- this"].map(Into::into).into();
    insert_before_prompt(&mut args, vec!["--flag".into(), "text".into()]);
    assert_eq!(
        args,
        ["--model", "x", "--flag", "text", "--", "fix -- this"]
    );

    let mut args: Vec<String> = vec!["--resume".into()];
    insert_before_prompt(&mut args, vec!["--flag".into()]);
    assert_eq!(args, ["--resume", "--flag"]);
}

#[test]
fn instructions_survive_every_launch_shell_unquoted() {
    let safe = |c: char| c.is_ascii_alphanumeric() || " .,-_=".contains(c);
    assert!(INSTRUCTIONS.chars().all(safe), "{INSTRUCTIONS}");
}

#[test]
fn webview_apps_keep_painting_without_losing_the_users_arguments() {
    let painted = |existing: Option<&str>| {
        let mut cmd = CommandBuilder::new("agent");
        cmd.env_remove(CHROMIUM_VARIABLE);
        if let Some(existing) = existing {
            cmd.env(CHROMIUM_VARIABLE, existing);
        }
        apply_to_command(&mut cmd, EnvType::Windows, 7);
        let value = cmd.get_env(CHROMIUM_VARIABLE).unwrap();
        value.to_string_lossy().into_owned()
    };
    let flag = "--disable-features=CalculateNativeWinOcclusion";
    assert_eq!(painted(None), flag);
    assert_eq!(
        painted(Some("--mute-audio")),
        format!("--mute-audio {flag}")
    );
    assert_eq!(
        painted(Some("--disable-features=A")),
        "--disable-features=A"
    );
}

fn window(id: i64, width: i32) -> AgentWindow {
    AgentWindow {
        id,
        process_id: 1,
        title: format!("w{id}"),
        width,
        height: 10,
        minimized: false,
        responding: true,
    }
}

#[test]
fn a_node_reports_only_changes_and_shows_its_largest_window_first() {
    let mut states = States::default();
    let state = states
        .set_windows(7, vec![window(1, 10), window(2, 90)])
        .unwrap();
    let ids: Vec<i64> = state.windows.iter().map(|window| window.id).collect();
    assert_eq!(ids, [2, 1]);
    assert_eq!(
        states.set_windows(7, vec![window(1, 10), window(2, 90)]),
        None
    );
    assert!(states.end(7).unwrap().windows.is_empty());
    assert!(states.set_took_focus(7, true).unwrap().took_focus);
    assert_eq!(states.set_took_focus(7, true), None);
}

#[test]
fn pages_wait_until_dismissed_and_a_restart_clears_them() {
    let mut states = States::default();
    for n in [0, 1, 2, 3, 4, 5, 1] {
        states.add_page(7, format!("https://example.com/{n}"));
    }
    assert_eq!(states.end(7), None);
    let state = states.dismiss_page(7, "https://example.com/2").unwrap();
    assert_eq!(
        state.pages,
        [3, 4, 5, 1].map(|n| format!("https://example.com/{n}"))
    );
    assert!(states.start(7, true).unwrap().pages.is_empty());
    assert!(states.all()[0].instructed);
}

#[test]
fn the_users_own_instruction_arguments_win() {
    assert!(user_sets_instructions(Some(
        "--append-system-prompt-file a.md"
    )));
    assert!(user_sets_instructions(Some(
        "-c developer_instructions='x'"
    )));
    assert!(!user_sets_instructions(Some("--verbose")));
    assert!(!user_sets_instructions(None));
}

#[cfg(windows)]
#[test]
fn a_local_page_path_may_hold_spaces() {
    let args = ["--single-argument", r"C:\Jane", "Doe\\a", "b.html"];
    let found = page("msedge.exe", &args).unwrap();
    assert_eq!(found, "file:///C:/Jane%20Doe/a%20b.html");
    let found = page("msedge.exe", &["--single-argument", r"C:\a\report.pdf"]);
    assert_eq!(found.unwrap(), "file:///C:/a/report.pdf");
}
