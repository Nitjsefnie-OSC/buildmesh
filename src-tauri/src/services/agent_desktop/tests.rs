use portable_pty::CommandBuilder;

use super::{apply_to_command, token_for, token_matches, wanted, URL_VARIABLE};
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
