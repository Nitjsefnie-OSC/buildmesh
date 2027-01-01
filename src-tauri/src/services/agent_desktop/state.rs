use std::collections::HashMap;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use ts_rs::TS;

use super::AgentWindow;
use crate::diagnostics::ipc::IpcEmitter;

pub const UPDATED_EVENT: &str = "agent-windows-updated";
const MAX_PAGES: usize = 5;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "AgentWindowInfo.ts")]
pub struct AgentWindowInfo {
    #[ts(as = "i32")]
    pub id: i64,
    pub title: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "AgentWindowsState.ts")]
pub struct AgentWindowsState {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub windows: Vec<AgentWindowInfo>,
    pub pages: Vec<String>,
    pub instructed: bool,
    pub took_focus: bool,
    pub revision: u32,
}

#[derive(Default)]
pub struct States(HashMap<i64, AgentWindowsState>);

#[cfg_attr(not(windows), allow(dead_code))]
impl States {
    fn change(
        &mut self,
        node_id: i64,
        edit: impl FnOnce(&mut AgentWindowsState),
    ) -> Option<AgentWindowsState> {
        let state = self.0.entry(node_id).or_insert_with(|| AgentWindowsState {
            node_id,
            ..Default::default()
        });
        let before = state.clone();
        edit(state);
        (*state != before).then(|| {
            state.revision = before.revision + 1;
            state.clone()
        })
    }

    pub fn start(&mut self, node_id: i64, instructed: bool) -> Option<AgentWindowsState> {
        self.change(node_id, |state| {
            *state = AgentWindowsState {
                node_id,
                instructed,
                revision: state.revision,
                ..Default::default()
            }
        })
    }

    pub fn add_page(&mut self, node_id: i64, url: String) -> Option<AgentWindowsState> {
        self.change(node_id, |state| {
            state.pages.retain(|page| *page != url);
            state.pages.push(url);
            let extra = state.pages.len().saturating_sub(MAX_PAGES);
            state.pages.drain(..extra);
        })
    }

    pub fn dismiss_page(&mut self, node_id: i64, url: &str) -> Option<AgentWindowsState> {
        self.change(node_id, |state| state.pages.retain(|page| page != url))
    }

    pub fn set_windows(
        &mut self,
        node_id: i64,
        mut windows: Vec<AgentWindow>,
    ) -> Option<AgentWindowsState> {
        windows.sort_by_key(|window| {
            std::cmp::Reverse(i64::from(window.width) * i64::from(window.height))
        });
        let windows = windows
            .into_iter()
            .map(|window| AgentWindowInfo {
                id: window.id,
                title: window.title,
            })
            .collect();
        self.change(node_id, |state| state.windows = windows)
    }

    pub fn set_took_focus(&mut self, node_id: i64, took_focus: bool) -> Option<AgentWindowsState> {
        self.change(node_id, |state| state.took_focus = took_focus)
    }

    pub fn end(&mut self, node_id: i64) -> Option<AgentWindowsState> {
        self.change(node_id, |state| state.windows.clear())
    }

    pub fn all(&self) -> Vec<AgentWindowsState> {
        self.0.values().cloned().collect()
    }
}

static STATES: Lazy<Mutex<States>> = Lazy::new(Default::default);

pub fn all() -> Vec<AgentWindowsState> {
    STATES.lock().all()
}

#[cfg(windows)]
pub fn clear_focus_notices() {
    for node in all() {
        update(|states| states.set_took_focus(node.node_id, false));
    }
}

pub fn update(edit: impl FnOnce(&mut States) -> Option<AgentWindowsState>) {
    let Some(state) = edit(&mut STATES.lock()) else {
        return;
    };
    if let Some(app) = crate::http::state::app_handle() {
        let _ = app.emit_ipc(UPDATED_EVENT, state);
    }
}
