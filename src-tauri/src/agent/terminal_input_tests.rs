use super::*;

impl TerminalInput {
    pub fn with_state(len: usize, bracketed_paste: bool) -> Self {
        Self {
            len,
            may_hold_text: len != 0,
            bracketed_paste,
            pending: Vec::new(),
        }
    }
}

#[test]
fn submit_and_clear_recover_after_incomplete_keyboard_sequences() {
    for prefix in [b"\x1b".as_slice(), b"\x1b[", b"\x1b[12;"] {
        for boundary in [b'\r', b'\n', 0x03] {
            for split in 0..=prefix.len() {
                let mut input = TerminalInput::default();
                input.accept_event(&prefix[..split]);
                input.accept_event(&prefix[split..]);
                let activity = input.accept_event(&[boundary]);
                assert_eq!(
                    activity,
                    InputActivity {
                        user_input: true,
                        submitted: boundary != 0x03,
                    },
                    "prefix {prefix:?} split {split}"
                );
                assert!(input.empty_prompt(), "prefix {prefix:?} split {split}");
            }
        }
    }
}

#[test]
fn pasted_or_string_payload_controls_do_not_establish_a_boundary() {
    for prefix in [b"\x1b[200~\x1b".as_slice(), b"\x1b[200~\x1b[", b"\x1b]11;"] {
        for boundary in [b'\r', b'\n', 0x03] {
            let mut input = TerminalInput::default();
            input.accept_event(prefix);
            assert!(!input.accept_event(&[boundary]).submitted);
            assert!(!input.empty_prompt());
        }
    }
}

#[test]
fn alt_enter_and_unframed_escape_controls_remain_uncertain() {
    for boundary in [b'\r', b'\n', 0x03] {
        let mut input = TerminalInput::default();
        assert!(!input.accept_event(&[0x1b, boundary]).submitted);
        assert!(!input.empty_prompt());

        let mut input = TerminalInput::default();
        input.accept(b"\x1b");
        assert!(!input.accept(&[boundary]).submitted);
        assert!(!input.empty_prompt());
    }
}

#[test]
fn protocol_packets_are_inert_at_every_split() {
    for packet in [
        b"\x1b[I".as_slice(),
        b"\x1b[O",
        b"\x1b[12;34R",
        b"\x1b[?12;34R",
        b"\x1b[?1;2c",
        b"\x1b[>0;276;0c",
        b"\x1b[<0;24;12M",
        b"\x1b[<0;24;12m",
        b"\x1b[M !!",
        b"\x1b[8;24;80t",
        b"\x1b[0n",
        b"\x1b[?2004;1$y",
        b"\x1b]11;rgb:ffff/0000/abab\x07",
        b"\x1b]4;2;rgb:ff/00/ab\x1b\\",
    ] {
        for split in 0..=packet.len() {
            let mut input = TerminalInput::default();
            assert_eq!(input.accept(&packet[..split]), InputActivity::default());
            assert_eq!(input.accept(&packet[split..]), InputActivity::default());
            assert!(input.empty_prompt(), "packet {packet:?} split {split}");
        }
    }
}

#[test]
fn split_paste_keeps_newlines_literal() {
    let mut input = TerminalInput::default();
    for byte in b"\x1b[200~hello\nworld\x1b[201~" {
        assert!(!input.accept(&[*byte]).submitted);
    }
    assert_eq!(input.len, 10);
    assert!(!input.empty_prompt());
    assert_eq!(
        input.accept(b"\r"),
        InputActivity {
            user_input: true,
            submitted: true
        }
    );
    assert!(input.empty_prompt());
}

#[test]
fn navigation_and_unknown_sequences_fail_closed() {
    for packet in [
        b"\x1b[A".as_slice(),
        b"\x1b[D",
        b"\x1b[12R",
        b"\x1b[broken~",
        b"\x10",
    ] {
        let mut input = TerminalInput::default();
        assert!(input.accept(packet).user_input);
        assert!(!input.empty_prompt());
    }
    let mut input = TerminalInput::default();
    input.accept(b"\x1b[");
    assert!(input.has_pending_sequence());
    assert!(!input.empty_prompt());
    input.accept(&[b'1'; 130]);
    assert_eq!(input.len, UNKNOWN_INPUT_BUFFER_LEN);
}

#[test]
fn replies_do_not_erase_a_draft_and_pasted_controls_are_content() {
    let mut input = TerminalInput::with_state(5, false);
    assert_eq!(input.accept(b"\x1b[I\x1b[12;34R"), InputActivity::default());
    assert_eq!(input.len, 5);
    assert!(!input.accept(b"\x1b[200~\x1b[I\n\x1b[201~").submitted);
    assert_eq!(input.len, UNKNOWN_INPUT_BUFFER_LEN);
    assert!(!input.empty_prompt());
}
