use std::time::Duration;

use portable_pty::CommandBuilder;

use super::{AgentWindow, SpawnedPty};

const UNSUPPORTED: &str = "background agent windows are only supported on Windows";

pub struct AgentDesktop;

impl AgentDesktop {
    pub fn open() -> Result<Self, String> {
        Err(UNSUPPORTED.into())
    }

    pub fn spawn(
        &self,
        _cmd: &CommandBuilder,
        _rows: u16,
        _cols: u16,
    ) -> Result<SpawnedPty, String> {
        Err(UNSUPPORTED.into())
    }
}

pub fn list_windows(_timeout: Duration) -> Result<Vec<AgentWindow>, String> {
    Err(UNSUPPORTED.into())
}

pub fn capture_png(_window: i64, _timeout: Duration) -> Result<Vec<u8>, String> {
    Err(UNSUPPORTED.into())
}
