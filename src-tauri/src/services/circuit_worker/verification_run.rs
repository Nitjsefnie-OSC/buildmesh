use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{db, CircuitNodeKind, RunView, StepView};
use crate::circuit::verification_report::{
    VerificationReport, VerificationVerdict, DEFAULT_VERIFICATION_TIMEOUT_SECONDS,
};
use crate::env::ResolvedPath;
use crate::models::{AgentNode, EnvType};

const CAPTURE_BYTES: usize = 64 * 1024;
pub(super) const TAIL_BYTES: usize = 8 * 1024;
const POLL: Duration = Duration::from_millis(250);
const DRAIN_BUDGET: Duration = Duration::from_secs(2);

pub(super) struct Checkout {
    pub(super) node: Option<AgentNode>,
    pub(super) working: ResolvedPath,
}

pub(super) enum CheckoutError {
    Unavailable,
    NoTarget(String),
}

impl Checkout {
    pub(super) fn resolve(
        mesh_id: i64,
        view: &RunView,
        node_id: &str,
    ) -> Result<Self, CheckoutError> {
        Ok(
            match view
                .verification_target(node_id)
                .map_err(CheckoutError::NoTarget)?
            {
                Some(agent_id) => match db::get_agent_node_by_id(agent_id) {
                    Ok(node) => Self::for_agent(node),
                    Err(rusqlite::Error::QueryReturnedNoRows) => {
                        return Err(CheckoutError::NoTarget(format!(
                            "agent {agent_id} no longer exists, so its worktree cannot be found"
                        )))
                    }
                    Err(_) => return Err(CheckoutError::Unavailable),
                },
                None => {
                    let mesh =
                        db::get_mesh_by_id(mesh_id).map_err(|_| CheckoutError::Unavailable)?;
                    Self {
                        node: None,
                        working: crate::env::resolve_agent_path(&mesh.path, None),
                    }
                }
            },
        )
    }

    fn for_agent(node: AgentNode) -> Self {
        Self {
            working: crate::env::node_working_path(&node),
            node: Some(node),
        }
    }

    fn require_on_disk(&self) -> Result<(), String> {
        if let Some(node) = &self.node {
            if node.use_worktree && crate::env::worktree_segment(node).is_none() {
                return Err(format!("agent '{}' has no worktree yet", node.name));
            }
            if let Some(worktree) = crate::env::node_worktree_path(node) {
                let link = Path::new(&worktree.host_path).join(".git");
                let linked = link.try_exists().map_err(|error| {
                    format!(
                        "the worktree of agent '{}' could not be read: {error}",
                        node.name
                    )
                })?;
                if !linked {
                    return Err(format!(
                        "the worktree of agent '{}' is missing: {}",
                        node.name, worktree.host_path
                    ));
                }
            }
        }
        match std::fs::metadata(&self.working.host_path) {
            Ok(folder) if folder.is_dir() => Ok(()),
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("the folder could not be read: {error}"))
            }
            _ => Err(format!(
                "the folder does not exist: {}",
                self.working.host_path
            )),
        }
    }

    pub(super) fn resource_key(&self) -> String {
        let path = self.working.host_path.replace('\\', "/");
        let path = path.trim_end_matches('/');
        if cfg!(windows) {
            format!("verification:{}", path.to_lowercase())
        } else {
            format!("verification:{path}")
        }
    }

    pub(super) fn run(
        &self,
        request: &Request,
        cancelled: &AtomicBool,
        run_cancelled: &AtomicBool,
    ) -> Option<VerificationReport> {
        if let Err(reason) = self.require_on_disk() {
            return Some(request.could_not_run(reason, Some(self.working.host_path.clone())));
        }
        let worktree = self.node.as_ref().and_then(crate::env::node_worktree_path);
        let identity = crate::git::state::checkout_identity_at(
            &worktree.as_ref().unwrap_or(&self.working).host_path,
            worktree.is_some(),
        );
        let mut cmd = shell_command(&request.command, &self.working);
        if let Some(node) = &self.node {
            crate::services::worktree_env::apply_to_process(
                &mut cmd,
                self.working.env_type,
                &crate::services::worktree_env::variables_for_node(node),
            );
        }
        let path = searched_path(&cmd);
        let ran = run_command(cmd, request.timeout, cancelled, run_cancelled)?;
        let (verdict, reason) = ran.judge(request, &self.working, path.as_deref());
        Some(VerificationReport {
            verdict,
            reason,
            directory: Some(self.working.host_path.clone()),
            commit: identity.as_ref().map(|(commit, _)| commit.clone()),
            uncommitted_changes: identity.and_then(|(_, dirty)| dirty),
            exit_code: match ran.end {
                End::Exited(status) => status.code(),
                _ => None,
            },
            output_tail: ran.output_tail,
            output_truncated: ran.output_truncated,
            ..request.unstarted()
        })
    }
}

#[derive(Clone)]
pub(super) struct Request {
    pub(super) step_id: String,
    pub(super) attempt: i32,
    pub(super) command: String,
    pub(super) timeout: Duration,
}

impl Request {
    pub(super) fn new(view: &RunView, step: &StepView, command: &str) -> Self {
        let configured = match view.graph.node(&step.node_id).map(|node| &node.kind) {
            Some(CircuitNodeKind::DeterministicVerification {
                timeout_seconds, ..
            }) => *timeout_seconds,
            _ => None,
        };
        Self {
            step_id: step.node_id.clone(),
            attempt: step.attempt,
            command: view.context.resolve(command),
            timeout: Duration::from_secs(u64::from(
                configured
                    .filter(|seconds| *seconds > 0)
                    .unwrap_or(DEFAULT_VERIFICATION_TIMEOUT_SECONDS),
            )),
        }
    }

    fn unstarted(&self) -> VerificationReport {
        VerificationReport {
            step_id: self.step_id.clone(),
            attempt: self.attempt,
            verdict: VerificationVerdict::CouldNotRun,
            command: crate::secret_scrubber::SecretScrubber::scrub(&self.command),
            reason: None,
            directory: None,
            commit: None,
            uncommitted_changes: None,
            exit_code: None,
            output_tail: String::new(),
            output_truncated: false,
        }
    }

    pub(super) fn could_not_run(
        &self,
        reason: String,
        directory: Option<String>,
    ) -> VerificationReport {
        VerificationReport {
            reason: Some(reason),
            directory,
            ..self.unstarted()
        }
    }
}

pub(super) enum End {
    Exited(std::process::ExitStatus),
    TimedOut,
    NotStarted(String),
}

pub(super) struct Ran {
    pub(super) end: End,
    pub(super) output_tail: String,
    output_truncated: bool,
}

impl Ran {
    fn judge(
        &self,
        request: &Request,
        working: &ResolvedPath,
        path: Option<&OsStr>,
    ) -> (VerificationVerdict, Option<String>) {
        use VerificationVerdict::{CouldNotRun, Failed, Passed};
        let status = match &self.end {
            End::Exited(status) => status,
            End::TimedOut => {
                return (
                    CouldNotRun,
                    Some(format!(
                        "it did not finish within {} seconds",
                        request.timeout.as_secs()
                    )),
                )
            }
            End::NotStarted(error) => return (CouldNotRun, Some(error.clone())),
        };
        if status.success() {
            return (Passed, None);
        }
        let Some(code) = status.code() else {
            return (Failed, Some("the command was ended by a signal".into()));
        };
        match Shell::of(working).fault(code, &request.command, &working.host_path, path) {
            Some(fault) => (CouldNotRun, Some(format!("{fault} (exit code {code})"))),
            None => (Failed, Some(format!("the command exited with code {code}"))),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Shell {
    Posix,
    Wsl,
    Cmd,
    CmdOnShare,
}

const FOLDER_NOT_ENTERED: i32 = -3369;
const SHARE_FOLDER: &str = "BUILDMESH_VERIFICATION_DIR";
const SHARE_COMMAND: &str = "BUILDMESH_VERIFICATION_COMMAND";

impl Shell {
    fn of(working: &ResolvedPath) -> Self {
        if !cfg!(windows) {
            Self::Posix
        } else if working.env_type == EnvType::Wsl {
            Self::Wsl
        } else if working.host_path.replace('/', "\\").starts_with(r"\\") {
            Self::CmdOnShare
        } else {
            Self::Cmd
        }
    }

    pub(super) fn fault(
        self,
        code: i32,
        command: &str,
        folder: &str,
        path: Option<&OsStr>,
    ) -> Option<&'static str> {
        const MISSING: &str = "a program was not found or cannot be executed";
        match self {
            Self::CmdOnShare if code == FOLDER_NOT_ENTERED => {
                Some("Windows could not open the folder")
            }
            Self::Cmd | Self::CmdOnShare => (code == 9009
                || (code == 1
                    && leading_program(command).is_some_and(|program| {
                        path.is_some_and(|path| !program_exists(program, folder, path))
                    })))
            .then_some(MISSING),
            Self::Wsl if !(0..=255).contains(&code) => Some("WSL could not start the command"),
            Self::Wsl | Self::Posix => matches!(code, 126 | 127).then_some(MISSING),
        }
    }
}

pub(super) fn searched_path(cmd: &Command) -> Option<OsString> {
    use crate::services::worktree_env::process_variable;
    if process_variable(cmd, "PATHEXT") != std::env::var_os("PATHEXT") {
        return None;
    }
    process_variable(cmd, "PATH")
}

fn program_exists(program: &str, folder: &str, path: &OsStr) -> bool {
    let folders = std::iter::once(folder.into()).chain(std::env::split_paths(path));
    std::env::join_paths(folders)
        .is_ok_and(|paths| which::which_in(program, Some(paths), folder).is_ok())
}

pub(super) fn leading_program(command: &str) -> Option<&str> {
    const BUILT_IN: [&str; 40] = [
        "assoc", "break", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir",
        "echo", "endlocal", "erase", "exit", "for", "ftype", "goto", "if", "md", "mkdir", "mklink",
        "move", "path", "pause", "popd", "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir",
        "set", "setlocal", "shift", "start", "time", "type", "ver",
    ];
    let command = command.trim();
    if command.contains(['&', '|', '<', '>', '(', '^', '%', '!']) {
        return None;
    }
    let program = match command.strip_prefix('"') {
        Some(quoted) => quoted.split('"').next()?,
        None => command.split_whitespace().next()?,
    };
    let known = BUILT_IN
        .iter()
        .chain(&["title", "verify", "vol"])
        .any(|name| program.eq_ignore_ascii_case(name));
    (!program.is_empty() && !known).then_some(program)
}

fn shell_command(command: &str, working: &ResolvedPath) -> Command {
    let mut cmd = match Shell::of(working) {
        Shell::Wsl => {
            let mut cmd = crate::process_util::command_no_window("wsl.exe");
            cmd.args(wsl_arguments(command, working));
            cmd
        }
        Shell::CmdOnShare => share_command(command, &working.host_path),
        Shell::Cmd | Shell::Posix => {
            let mut cmd =
                crate::services::worktree_env::setup::shell_command(command, working.env_type);
            cmd.current_dir(&working.host_path);
            cmd
        }
    };
    for name in crate::services::worktree_env::setup::GIT_ENVIRONMENT {
        cmd.env_remove(name);
    }
    cmd
}

pub(super) fn share_command(command: &str, folder: &str) -> Command {
    let mut cmd = crate::process_util::command_no_window("cmd.exe");
    let line = format!(
        "/d /v:on /s /c \"pushd \"!{SHARE_FOLDER}!\" || exit {FOLDER_NOT_ENTERED} \
         & cmd.exe /d /v:off /s /c \"!{SHARE_COMMAND}!\" \
         & set \"BUILDMESH_VERIFICATION_CODE=!errorlevel!\" & popd \
         & exit !BUILDMESH_VERIFICATION_CODE!\""
    );
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.raw_arg(line);
    }
    #[cfg(not(windows))]
    cmd.arg(line);
    cmd.env(SHARE_FOLDER, folder.replace('/', "\\"))
        .env(SHARE_COMMAND, command);
    cmd
}

pub(super) fn wsl_arguments(command: &str, working: &ResolvedPath) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(distro) = crate::env::wsl_distro_of_host_path(&working.host_path) {
        args.extend(["-d".to_string(), distro]);
    }
    args.extend(["--cd", &working.spawn_path, "--exec", "sh", "-lc", command].map(str::to_string));
    args
}

pub(super) fn run_command(
    mut cmd: Command,
    timeout: Duration,
    cancelled: &AtomicBool,
    run_cancelled: &AtomicBool,
) -> Option<Ran> {
    let stopped = || cancelled.load(Ordering::Acquire) || run_cancelled.load(Ordering::Acquire);
    let not_started = |error: String| {
        tracing::warn!("circuits: verification did not start: {error}");
        Some(Ran {
            end: End::NotStarted(error),
            output_tail: String::new(),
            output_truncated: false,
        })
    };
    if stopped() {
        return None;
    }
    let output = match Output::attach(&mut cmd) {
        Ok(output) => output,
        Err(error) => return not_started(format!("its output could not be captured: {error}")),
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = match cmd.stdin(Stdio::null()).spawn() {
        Ok(child) => child,
        Err(error) => return not_started(format!("the shell could not start: {error}")),
    };
    drop(cmd);
    let job = crate::process_util::JobHandle::contain(child.id());
    let terminate = |child: &mut std::process::Child| {
        if let Some(job) = &job {
            job.terminate();
        }
        crate::process_util::kill_process_tree(child.id());
        crate::process_util::kill_process_group(child.id());
        let _ = child.kill();
        let _ = child.wait();
    };
    let deadline = Instant::now() + timeout;
    let end = loop {
        if stopped() {
            terminate(&mut child);
            return None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break End::Exited(status),
            Ok(None) if Instant::now() >= deadline => {
                terminate(&mut child);
                break End::TimedOut;
            }
            Ok(None) => std::thread::sleep(POLL),
            Err(error) => {
                terminate(&mut child);
                break End::NotStarted(format!("its result could not be read: {error}"));
            }
        }
    };
    let (output_tail, output_truncated) = output.finish();
    Some(Ran {
        end,
        output_tail,
        output_truncated,
    })
}

#[derive(Default)]
struct Captured {
    bytes: VecDeque<u8>,
    dropped: bool,
}

struct Output {
    captured: Arc<Mutex<Captured>>,
    closed: std::sync::mpsc::Receiver<()>,
}

impl Output {
    fn attach(cmd: &mut Command) -> std::io::Result<Self> {
        let (mut read, write) = std::io::pipe()?;
        cmd.stdout(write.try_clone()?).stderr(write);
        let captured = Arc::new(Mutex::new(Captured::default()));
        let sink = captured.clone();
        let (closing, closed) = std::sync::mpsc::channel::<()>();
        std::thread::Builder::new()
            .name("circuit-verification-output".into())
            .spawn(move || {
                let _closing = closing;
                let mut chunk = [0_u8; 8 * 1024];
                loop {
                    let count = match read.read(&mut chunk) {
                        Ok(0) => return,
                        Ok(count) => count,
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => return,
                    };
                    let mut captured = sink.lock().unwrap_or_else(|e| e.into_inner());
                    captured.bytes.extend(&chunk[..count]);
                    let excess = captured.bytes.len().saturating_sub(CAPTURE_BYTES);
                    if excess > 0 {
                        captured.bytes.drain(..excess);
                        captured.dropped = true;
                    }
                }
            })?;
        Ok(Self { captured, closed })
    }

    fn finish(self) -> (String, bool) {
        let _ = self.closed.recv_timeout(DRAIN_BUDGET);
        let captured = self.captured.lock().unwrap_or_else(|e| e.into_inner());
        let bytes: Vec<u8> = captured.bytes.iter().copied().collect();
        output_tail(&bytes, captured.dropped)
    }
}

pub(super) fn output_tail(bytes: &[u8], dropped: bool) -> (String, bool) {
    let text = strip_terminal_codes(&String::from_utf8_lossy(bytes));
    let text = match text.split_once('\n') {
        Some((_, whole_lines)) if dropped => whole_lines,
        None if dropped => "(output not kept: its last line is longer than 64 KiB)",
        _ => &text,
    };
    let text = crate::secret_scrubber::SecretScrubber::scrub(text);
    let text = text.trim_end();
    if text.len() <= TAIL_BYTES {
        return (text.to_string(), dropped);
    }
    let mut start = text.len() - TAIL_BYTES;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let tail = &text[start..];
    let tail = tail.split_once('\n').map_or(tail, |(_, rest)| rest);
    (tail.to_string(), true)
}

pub(super) fn strip_terminal_codes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' {
                            chars.next_if_eq(&'\\');
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' => {
                if chars.peek() != Some(&'\n') {
                    out.push('\n');
                }
            }
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}
