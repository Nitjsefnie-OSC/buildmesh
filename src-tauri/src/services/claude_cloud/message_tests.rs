use super::*;

const ID: &str = "session_01AbCdEfGhJkLmNpQrStUvWx";

#[test]
fn a_message_can_never_be_read_as_an_option() {
    let args = send_args(ID, "--dangerous");
    assert_eq!(args[args.len() - 2..], ["--", "--dangerous"]);
    assert_eq!(args[1..3], ["--cloud", ID]);
}

#[test]
fn only_an_explicit_ok_counts_as_sent() {
    let ok = format!(r#"{{"ok":true,"session_id":"{ID}","url":"https://claude.ai/code/{ID}"}}"#);
    assert_eq!(read_reply(true, &ok, ""), Delivery::Sent);
    assert_eq!(
        read_reply(false, r#"{"ok":false,"error":"not signed in"}"#, ""),
        Delivery::Refused("not signed in".into())
    );
    assert!(matches!(read_reply(true, "done", ""), Delivery::Unknown(_)));
    assert!(matches!(read_reply(false, "", ""), Delivery::Unknown(_)));
    let dropped = r#"{"ok":false,"error":"connection reset"}"#;
    assert!(matches!(
        read_reply(false, dropped, ""),
        Delivery::Unknown(_)
    ));
    assert_eq!(
        read_reply(false, "", "unknown option '--cloud'"),
        Delivery::Refused("unknown option '--cloud'".into())
    );
}

#[test]
fn a_timeout_is_unknown_but_a_missing_cli_is_a_refusal() {
    assert!(matches!(
        read_output(Err("Claude cloud message timed out after 60s".into())),
        Delivery::Unknown(_)
    ));
    assert!(matches!(
        read_output(Err("failed to spawn Claude cloud message: not found".into())),
        Delivery::Refused(_)
    ));
}

#[test]
fn a_bad_session_or_an_empty_message_never_starts_the_cli() {
    assert!(matches!(send("/tmp", "nope", "hi"), Delivery::Refused(_)));
    assert!(matches!(send("/tmp", ID, "  "), Delivery::Refused(_)));
}

#[test]
fn a_command_shim_gets_one_line_and_long_text_is_shortened() {
    assert!(is_command_shim(Some(Path::new("claude.CMD"))));
    assert!(!is_command_shim(Some(Path::new("claude.exe"))));
    assert_eq!(prepare_message("a\n\nb", true), "a b");
    assert_eq!(prepare_message(" a\nb ", false), "a\nb");
    let long = prepare_message(&"é".repeat(MAX_MESSAGE_CHARS + 1), false);
    assert!(long.ends_with("[shortened by Buildmesh]"));
}
