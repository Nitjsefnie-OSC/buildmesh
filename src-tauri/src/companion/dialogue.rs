use super::{runner, tools};
use crate::{
    agent::background::{
        usage::BackgroundUsage, BackgroundLaunch, BackgroundProcessGuard, MAX_RAW_OUTPUT,
    },
    blocking::run_blocking,
};
use serde_json::{json, Value};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    sync::watch,
};

const TURN_TIMEOUT: Duration = Duration::from_secs(180);
const EXIT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
enum TurnError {
    Final(String),
    Process(String),
}

struct Live {
    child: Option<Child>,
    guard: Option<BackgroundProcessGuard>,
    directory: Arc<tempfile::TempDir>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    entries_seen: usize,
    bytes: usize,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.guard.take();
        let (Some(mut child), Ok(runtime)) =
            (self.child.take(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        let directory = self.directory.clone();
        runtime.spawn(async move {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(EXIT_TIMEOUT, child.wait()).await;
            drop(directory);
        });
    }
}

impl Live {
    fn start(
        command: std::process::Command,
        directory: Arc<tempfile::TempDir>,
    ) -> Result<Self, String> {
        let mut command: tokio::process::Command = command.into();
        command.kill_on_drop(true);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.as_std_mut().process_group(0);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Cannot start Companion CLI: {e}"))?;
        let guard = child.id().map(BackgroundProcessGuard::new);
        let stdin = child.stdin.take().ok_or("CLI stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("CLI stdout unavailable")?;
        Ok(Self {
            child: Some(child),
            guard,
            directory,
            stdin,
            stdout: BufReader::new(stdout),
            entries_seen: 0,
            bytes: 0,
        })
    }

    async fn exchange(&mut self, text: &str) -> Result<String, String> {
        let event = json!({"type":"user","message":{"role":"user","content":text}});
        self.stdin
            .write_all(format!("{event}\n").as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        self.stdin.flush().await.map_err(|e| e.to_string())?;
        let mut output = (&mut self.stdout).take(MAX_RAW_OUTPUT as u64);
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = output
                .read_until(b'\n', &mut line)
                .await
                .map_err(|e| e.to_string())?;
            if read == 0 {
                return Err("the CLI closed its output before answering".into());
            }
            let Ok(event) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if event["type"] != "result" {
                continue;
            }
            if let Some(usage) = BackgroundUsage::from_result_event(&event) {
                usage.log("companion");
            }
            if event["is_error"] == true {
                let kind = event["subtype"].as_str().unwrap_or("unknown");
                return Err(format!("the CLI reported an error ({kind})"));
            }
            let answer = event["result"].as_str().unwrap_or_default();
            if answer.trim().is_empty() {
                return Err("the CLI returned no answer".into());
            }
            if answer.len() > runner::MAX_ANSWER {
                return Err(format!(
                    "the CLI answer exceeded {} bytes",
                    runner::MAX_ANSWER
                ));
            }
            return Ok(answer.to_owned());
        }
    }

    async fn ask(
        &mut self,
        text: &str,
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<String, TurnError> {
        if *cancel.borrow() {
            return Err(TurnError::Final("Task cancelled".into()));
        }
        let raw = tokio::select! {
            _ = cancel.changed() => return Err(TurnError::Final("Task cancelled".into())),
            result = tokio::time::timeout(TURN_TIMEOUT, self.exchange(text)) => result
                .map_err(|_| TurnError::Final("Companion CLI timed out after 180 seconds".into()))?
                .map_err(TurnError::Process)?,
        };
        self.bytes += text.len() + raw.len();
        Ok(raw)
    }
}

pub(super) struct Dialogue {
    launch: Arc<BackgroundLaunch>,
    directory: Arc<tempfile::TempDir>,
    limit: u32,
    budget: usize,
    system_prompt: bool,
    live: Option<Live>,
    one_shot: bool,
}

impl Dialogue {
    pub(super) fn new(
        launch: Arc<BackgroundLaunch>,
        directory: Arc<tempfile::TempDir>,
        limit: u32,
        system_prompt: bool,
    ) -> Self {
        Self {
            budget: runner::prompt_budget(&launch),
            launch,
            directory,
            limit,
            system_prompt,
            live: None,
            one_shot: false,
        }
    }

    pub(super) async fn step(
        &mut self,
        history: &mut [Value],
        index: usize,
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<String, String> {
        if !self.one_shot {
            match self.live_step(history, cancel).await {
                Ok(Some(raw)) => return Ok(raw),
                Ok(None) => self.one_shot = true,
                Err(TurnError::Final(error)) => return Err(error),
                Err(TurnError::Process(error)) => {
                    tracing::warn!(
                        "companion conversation ended, resending the full prompt: {error}"
                    );
                    self.live = None;
                    self.one_shot = true;
                }
            }
        }
        let prompt = runner::render_prompt(self.limit, history, self.budget)?;
        runner::infer(
            self.launch.clone(),
            self.directory.clone(),
            index,
            prompt,
            cancel,
        )
        .await
    }

    async fn live_step(
        &mut self,
        history: &mut [Value],
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<Option<String>, TurnError> {
        if let Some(live) = &mut self.live {
            let update = unseen(&history[live.entries_seen..]);
            if live.bytes + update.len() <= self.budget {
                let raw = live.ask(&update, cancel).await?;
                live.entries_seen = history.len();
                return Ok(Some(raw));
            }
            self.live = None;
        }
        let (launch, directory) = (self.launch.clone(), self.directory.clone());
        let system = self
            .system_prompt
            .then(|| format!("{}{}", runner::ROLE, tools::CATALOG));
        let command = run_blocking("companion_conversation_command", move || {
            launch.conversation_command(directory.path(), system.as_deref())
        })
        .await
        .map_err(TurnError::Process)?;
        let Some(command) = command else {
            return Ok(None);
        };
        let prompt = if self.system_prompt {
            let preamble = format!(
                "Spawn budget for this task: {}.\nConversation JSON:\n",
                self.limit
            );
            runner::render_after(&preamble, history, self.budget)
        } else {
            runner::render_prompt(self.limit, history, self.budget)
        }
        .map_err(TurnError::Final)?;
        let mut live = Live::start(command, self.directory.clone()).map_err(TurnError::Process)?;
        let raw = live.ask(&prompt, cancel).await?;
        live.entries_seen = history.len();
        self.live = Some(live);
        Ok(Some(raw))
    }
}

fn unseen(entries: &[Value]) -> String {
    entries
        .iter()
        .filter(|entry| entry["role"] != "assistant")
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
#[path = "dialogue_tests.rs"]
mod tests;
