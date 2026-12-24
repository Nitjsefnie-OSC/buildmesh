use super::TerminalInput;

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
