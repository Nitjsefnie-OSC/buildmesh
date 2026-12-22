use super::verification_run::{
    leading_program, output_tail, searched_path, share_command, strip_terminal_codes,
    wsl_arguments, Checkout, Request, Shell, TAIL_BYTES,
};
use super::wake::{WakeChannel, WorkerWake};
use super::{db, CircuitNodeKind, RunView};
use crate::circuit::context::CircuitContext;
use crate::circuit::model::{CircuitEdge, CircuitGraph, CircuitNode, StepOutcome};
use crate::circuit::stepper::{advance, CircuitEvent, RunState, StepStatus};
use crate::circuit::verification_report::{VerificationReport, VerificationVerdict};
use crate::env::ResolvedPath;
use crate::models::EnvType;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

fn local(path: &Path) -> ResolvedPath {
    crate::env::resolve_agent_path(&path.to_string_lossy(), None)
}

fn request(command: &str, timeout: Duration) -> Request {
    Request {
        step_id: "verify".into(),
        attempt: 1,
        command: command.into(),
        timeout,
    }
}

fn run_in(path: &Path, command: &str, timeout: Duration) -> VerificationReport {
    let live = AtomicBool::new(false);
    Checkout {
        node: None,
        working: local(path),
    }
    .run(&request(command, timeout), &live, &live)
    .expect("nothing cancelled this check")
}

const ENOUGH: Duration = Duration::from_secs(120);

fn powershell(script: &str) -> String {
    format!("powershell.exe -NoProfile -Command \"{script}\"")
}

#[test]
fn a_failing_command_keeps_the_end_of_its_output_without_secrets() {
    let directory = tempfile::tempdir().unwrap();
    let command = if cfg!(windows) {
        powershell("1..3000 | % { \\\"line $_\\\" }; \\\"API_TOKEN=hunter2hunter2\\\"; [Console]::Error.WriteLine('the real failure'); exit 7")
    } else {
        "i=1; while [ $i -le 3000 ]; do echo \"line $i\"; i=$((i+1)); done; \
         echo API_TOKEN=hunter2hunter2; echo 'the real failure' >&2; exit 7"
            .into()
    };
    let report = run_in(directory.path(), &command, ENOUGH);
    assert_eq!(report.verdict, VerificationVerdict::Failed);
    assert_eq!(report.exit_code, Some(7));
    assert!(
        report.output_tail.ends_with("the real failure"),
        "{}",
        report.output_tail
    );
    assert!(!report.output_tail.contains("hunter2hunter2"));
    assert!(report.output_truncated);
    assert!(report.output_tail.len() <= TAIL_BYTES);
    assert!(
        report.output_tail.starts_with("line "),
        "starts on a whole line"
    );
}

#[test]
fn a_timeout_and_a_missing_program_could_not_run() {
    let directory = tempfile::tempdir().unwrap();
    let hang = if cfg!(windows) {
        powershell("Start-Sleep -Seconds 60")
    } else {
        "echo started; sleep 60".into()
    };
    let report = run_in(directory.path(), &hang, Duration::from_secs(1));
    assert_eq!(report.verdict, VerificationVerdict::CouldNotRun);
    assert_eq!(
        report.reason.as_deref(),
        Some("it did not finish within 1 seconds")
    );

    let report = run_in(directory.path(), "buildmesh-no-such-program --flag", ENOUGH);
    assert_eq!(report.verdict, VerificationVerdict::CouldNotRun);
    assert!(report.reason.unwrap().contains("not found"));
}

#[cfg(unix)]
#[test]
fn a_process_left_behind_does_not_delay_the_result() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_path_buf();
    let (result_tx, result_rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = result_tx.send(run_in(&path, "sleep 60 & echo $! > pid; echo done", ENOUGH));
    });
    let report = result_rx
        .recv_timeout(Duration::from_secs(30))
        .expect("the result must not wait for the process left behind");
    assert_eq!(report.verdict, VerificationVerdict::Passed);
    assert_eq!(report.output_tail, "done");
    let pid = std::fs::read_to_string(directory.path().join("pid")).unwrap();
    let _ = crate::process_util::command_no_window("kill")
        .args(["--", pid.trim()])
        .status();
}

#[test]
fn a_quoted_script_runs_and_keeps_its_exit_status() {
    for exit_code in [0, 7] {
        let directory = tempfile::tempdir().unwrap();
        let command = if cfg!(windows) {
            powershell(&format!(
                "Set-Content -LiteralPath 'quoted marker.txt' executed; exit {exit_code}"
            ))
        } else {
            format!("sh -c 'printf executed > \"quoted marker.txt\"; exit {exit_code}'")
        };
        let report = run_in(directory.path(), &command, ENOUGH);
        assert_eq!(report.exit_code, Some(exit_code));
        assert_eq!(
            report.verdict == VerificationVerdict::Passed,
            exit_code == 0,
            "the shell must return the quoted script's actual exit status"
        );
        assert_eq!(
            std::fs::read_to_string(directory.path().join("quoted marker.txt"))
                .unwrap()
                .trim(),
            "executed",
            "exit zero without executing the quoted script is not successful verification"
        );
    }
}

fn cancel_a_running_check(directory: &Path) -> Option<VerificationReport> {
    const READY_BUDGET: Duration = Duration::from_secs(120);
    const CANCEL_BUDGET: Duration = Duration::from_secs(60);
    let command = if cfg!(windows) {
        powershell("Set-Content ready started; while ($true) { Start-Sleep -Seconds 1 }")
    } else {
        "printf started > ready; while :; do sleep 1; done".into()
    };
    let checkout = Checkout {
        node: None,
        working: local(directory),
    };
    let cancelled = Arc::new(AtomicBool::new(false));
    let token = cancelled.clone();
    let (result_tx, result_rx) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let request = request(&command, Duration::from_secs(600));
        result_tx
            .send(checkout.run(&request, &token, &AtomicBool::new(false)))
            .unwrap();
    });
    let ready = directory.join("ready");
    let deadline = Instant::now() + READY_BUDGET;
    while !ready.exists() && Instant::now() < deadline {
        match result_rx.recv_timeout(Duration::from_millis(50)) {
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            ended => panic!("the check ended before it was cancelled: {ended:?}"),
        }
    }
    let started = ready.exists();
    cancelled.store(true, Ordering::Release);
    let result = result_rx
        .recv_timeout(CANCEL_BUDGET)
        .expect("cancelled verification must exit");
    worker.join().unwrap();
    assert!(started, "the shell must be running before cancellation");
    result
}

#[test]
fn a_cancelled_check_stops_and_reports_nothing() {
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(cancel_a_running_check(directory.path()), None);
}

#[cfg(unix)]
#[test]
fn cancelling_a_verification_does_not_signal_an_unrelated_process_group() {
    use std::os::unix::process::CommandExt;
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let directory = tempfile::tempdir().unwrap();
    let mut bystander = crate::process_util::command_no_window("sleep");
    bystander
        .arg("30")
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut bystander = bystander
        .spawn()
        .expect("spawn a bystander in its own process group");
    assert_eq!(cancel_a_running_check(directory.path()), None);
    assert!(
        bystander.try_wait().unwrap().is_none(),
        "cancelling one verification must not signal an unrelated process group"
    );
    crate::process_util::kill_process_group(bystander.id());
    let _ = bystander.wait();
}

#[test]
fn output_is_scrubbed_before_it_is_cut() {
    let mut text = format!("API_TOKEN={}\n", "s3cr3t".repeat(2_000));
    text.push_str("last line\n");
    let (tail, _) = output_tail(text.as_bytes(), false);
    assert!(!tail.contains("s3cr3t"), "{tail}");
    let (tail, truncated) = output_tail(b"3cr3ts3cr3t\nlast line\n", true);
    assert_eq!((tail.as_str(), truncated), ("last line", true));
    let (tail, truncated) = output_tail(b"3cr3ts3cr3t", true);
    assert!(tail.starts_with("(output not kept") && truncated, "{tail}");
}

#[test]
fn terminal_codes_and_carriage_returns_become_plain_lines() {
    assert_eq!(
        strip_terminal_codes("\u{1b}[31mred\u{1b}[0m\r\n10%\r20%\n\u{1b}]0;title\u{7}ok"),
        "red\n10%\n20%\nok"
    );
}

#[test]
fn a_wsl_check_enters_the_distribution_that_holds_the_worktree() {
    let mut working = ResolvedPath {
        host_path: r"\\wsl.localhost\Debian\home\me\tree".into(),
        spawn_path: "/home/me/tree".into(),
        raw_path: String::new(),
        env_type: EnvType::Wsl,
    };
    assert_eq!(
        wsl_arguments("npm test", &working),
        [
            "-d",
            "Debian",
            "--cd",
            "/home/me/tree",
            "--exec",
            "sh",
            "-lc",
            "npm test"
        ]
    );
    working.host_path = "F:/Code/tree".into();
    working.spawn_path = "/mnt/f/Code/tree".into();
    assert_eq!(
        wsl_arguments("npm test", &working)[..2],
        ["--cd", "/mnt/f/Code/tree"]
    );
}

#[test]
fn only_a_plain_command_names_its_program() {
    assert_eq!(leading_program("cargo test"), Some("cargo"));
    assert_eq!(
        leading_program("\"C:\\My Tools\\x.exe\" -v"),
        Some("C:\\My Tools\\x.exe")
    );
    for uncertain in [
        "",
        "cd sub && cargo test",
        "exit 1",
        "%TOOL% test",
        "Echo hi",
    ] {
        assert_eq!(leading_program(uncertain), None, "{uncertain}");
    }
}

#[test]
fn an_environment_fault_is_told_apart_from_a_failing_check() {
    let directory = tempfile::tempdir().unwrap();
    let folder = directory.path().to_string_lossy().into_owned();
    let path = std::env::var_os("PATH");
    let fault = |shell: Shell, code, command: &str| {
        shell
            .fault(code, command, &folder, path.as_deref())
            .is_some()
    };

    assert!(fault(Shell::Wsl, -1, "npm test"));
    assert!(fault(Shell::Wsl, 127, "npm test"));
    assert!(!fault(Shell::Wsl, 1, "npm test"));
    assert!(!fault(Shell::Wsl, 255, "npm test"));

    assert!(fault(Shell::CmdOnShare, -3369, "npm test"));
    assert!(!fault(Shell::Cmd, -3369, "npm test"));
    assert!(fault(Shell::Cmd, 9009, "a & b"));

    let name = if cfg!(windows) {
        "bm-local-check.cmd"
    } else {
        "bm-local-check"
    };
    assert!(fault(Shell::Cmd, 1, "bm-local-check --all"));
    let script = directory.path().join(name);
    std::fs::write(&script, "exit 1").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(!fault(Shell::Cmd, 1, "bm-local-check --all"));
}

#[test]
fn a_program_is_looked_up_where_the_check_would_find_it() {
    let tools = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let folder = elsewhere.path().to_string_lossy().into_owned();
    let tool = tools.path().join(if cfg!(windows) {
        "bm-tool.cmd"
    } else {
        "bm-tool"
    });
    std::fs::write(&tool, "exit 1").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let missing = |command: &std::process::Command| {
        Shell::Cmd
            .fault(1, "bm-tool", &folder, searched_path(command).as_deref())
            .is_some()
    };
    let mut command = crate::process_util::command_no_window("unused");
    assert!(missing(&command));
    command.env("PATH", tools.path());
    assert!(!missing(&command));
    command.env("PATH", elsewhere.path()).env("PATHEXT", ".BM");
    assert!(
        !missing(&command),
        "an unknown lookup is not a missing program"
    );
}

#[test]
fn a_share_is_entered_by_cmd_before_the_check_runs() {
    let command = share_command("echo \"100%\" & exit 7", "//server/share/a%b");
    let line = command
        .get_args()
        .map(|part| part.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(line.contains("pushd \"!BUILDMESH_VERIFICATION_DIR!\" || exit -3369 &"));
    assert!(!line.contains("server") && !line.contains("100%"), "{line}");
    let folder = command
        .get_envs()
        .find(|(name, _)| *name == "BUILDMESH_VERIFICATION_DIR")
        .and_then(|(_, value)| value)
        .unwrap();
    assert_eq!(folder, r"\\server\share\a%b");
    assert!(command.get_current_dir().is_none());
}

#[cfg(windows)]
#[test]
fn a_share_check_keeps_its_folder_and_exit_code() {
    use super::verification_run::{run_command, End};
    let directory = tempfile::Builder::new()
        .prefix("bm 100% ")
        .tempdir()
        .unwrap();
    std::fs::write(directory.path().join("marker.txt"), "x").unwrap();
    let live = AtomicBool::new(false);
    let code = |command: &str, folder: &str| match run_command(
        share_command(command, folder),
        ENOUGH,
        &live,
        &live,
    )
    .unwrap()
    .end
    {
        End::Exited(status) => status.code(),
        _ => None,
    };
    let folder = directory.path().to_string_lossy().into_owned();
    assert_eq!(
        code("if exist marker.txt (exit 7) else (exit 1)", &folder),
        Some(7)
    );
    assert_eq!(code("if exist \"marker.txt\" exit 0", &folder), Some(0));
    assert_eq!(code("exit 0", &format!("{folder}-missing")), Some(-3369));
}

fn git(directory: &Path, args: &[&str]) {
    let output = crate::process_util::git_command()
        .args([
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .current_dir(directory)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

struct World {
    _db: crate::db::test_support::SharedGlobalDb,
    _directory: tempfile::TempDir,
    root: PathBuf,
    mesh: i64,
    agents: Vec<i64>,
}

impl World {
    fn new() -> Self {
        let database = crate::db::test_support::shared_global_db();
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("repo");
        std::fs::create_dir(&root).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["commit", "-q", "--allow-empty", "-m", "base"]);
        let mesh = db::create_mesh("verification", &root.to_string_lossy())
            .unwrap()
            .id;
        let agents = ["first", "second"]
            .map(|name| {
                let path = directory.path().join(name);
                git(
                    &root,
                    &["worktree", "add", "-q", "-b", name, &path.to_string_lossy()],
                );
                db::create_agent_node(db::NewAgentNode {
                    mesh_id: mesh,
                    name,
                    path: &root.to_string_lossy(),
                    branch: name,
                    env: local(&path).env_type,
                    provider: "claude",
                    worktree_name: Some(name),
                    source_issue: None,
                    source_pr: None,
                    source_pr_pinned_sha: None,
                    use_worktree: true,
                    head_repo_owner: None,
                    head_repo_clone_url: None,
                    worktree_path: Some(&path.to_string_lossy()),
                    spawn_configuration: None,
                })
                .unwrap()
                .id
            })
            .to_vec();
        Self {
            _db: database,
            _directory: directory,
            root,
            mesh,
            agents,
        }
    }

    fn worktree(&self, name: &str) -> PathBuf {
        self.root.with_file_name(name)
    }

    fn start(
        &self,
        with_agents: bool,
        verify: serde_json::Value,
    ) -> (db::ActiveCircuitRun, RunView) {
        let mut path = vec!["t"];
        if with_agents {
            path.extend(["first", "second"]);
        }
        path.push("verify");
        let nodes: Vec<_> = path
            .iter()
            .map(|id| match *id {
                "t" => serde_json::json!({"id": id, "type": {"type": "manual"}}),
                "verify" => serde_json::json!({"id": id, "type": verify}),
                _ => serde_json::json!({"id": id, "type": {"type": "spawn_agent_node", "prompt": "work"}}),
            })
            .collect();
        let edges: Vec<_> = path
            .windows(2)
            .map(|pair| serde_json::json!({"from": pair[0], "to": pair[1]}))
            .collect();
        let json = serde_json::json!({"version": 3, "nodes": nodes, "edges": edges}).to_string();
        let run = {
            let conn = db::write_conn();
            conn.execute(
                "INSERT INTO autopilot_circuits(mesh_id,name,graph_json) VALUES(?1,'check',?2)",
                rusqlite::params![self.mesh, json],
            )
            .unwrap();
            let circuit = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO autopilot_circuit_runs(circuit_id,mesh_id,state,context_json) VALUES(?1,?2,'running','{}')",
                [circuit, self.mesh],
            )
            .unwrap();
            let run = conn.last_insert_rowid();
            for (index, id) in path.iter().enumerate() {
                let agent = (*id != "t" && *id != "verify").then(|| self.agents[index - 1]);
                let (status, outcome) = if *id == "verify" {
                    ("running", None)
                } else {
                    ("completed", Some("completed"))
                };
                conn.execute(
                    "INSERT INTO autopilot_circuit_run_steps(run_id,node_id,attempt,status,outcome,agent_node_id) VALUES(?1,?2,1,?3,?4,?5)",
                    rusqlite::params![run, id, status, outcome, agent],
                )
                .unwrap();
            }
            run
        };
        let view = RunView {
            run_id: run,
            graph: CircuitGraph::from_json(&json).unwrap(),
            state: RunState::Running,
            context: CircuitContext::new(),
            steps: super::load_steps(run).unwrap(),
        };
        let active = db::ActiveCircuitRun {
            run: db::get_circuit_run(run).unwrap().unwrap(),
            circuit_enabled: true,
            circuit_graph_json: json,
            circuit_name: "check".into(),
        };
        (active, view)
    }

    fn finish(&self, active: &db::ActiveCircuitRun, view: &mut RunView) -> VerificationReport {
        let step = view.step("verify").unwrap().clone();
        let command = match &view.graph.node("verify").unwrap().kind {
            CircuitNodeKind::DeterministicVerification { command, .. } => command.clone(),
            other => panic!("unexpected step {other:?}"),
        };
        let worker = WorkerWake::new();
        let deadline = Instant::now() + ENOUGH;
        let report = loop {
            if let Some(report) = super::jobs::verify(active, view, &step, &command) {
                break report;
            }
            assert!(Instant::now() < deadline, "the check did not finish");
            worker.park(Duration::from_millis(20));
        };
        let transition = advance(
            view,
            &CircuitEvent::VerificationResult {
                node_id: "verify".into(),
                report,
            },
        );
        super::persist_transition(view.run_id, view, &transition).unwrap();
        let entry = db::circuit::evidence::history(view.run_id)
            .unwrap()
            .entries
            .into_iter()
            .find(|entry| entry.kind == "verification_result")
            .expect("the result is in Circuit Run History");
        assert_eq!(entry.node_id.as_deref(), Some("verify"));
        serde_json::from_str(&entry.detail).unwrap()
    }
}

fn marker_check() -> &'static str {
    if cfg!(windows) {
        "if exist marker.txt (exit 0) else (exit 1)"
    } else {
        "test -f marker.txt"
    }
}

fn same_folder(report: &VerificationReport, expected: &Path) {
    assert_eq!(
        std::fs::canonicalize(report.directory.as_deref().unwrap()).unwrap(),
        std::fs::canonicalize(expected).unwrap()
    );
}

#[test]
fn a_saved_graph_checks_its_agents_worktree() {
    let world = World::new();
    std::fs::write(world.worktree("second").join("marker.txt"), "x").unwrap();
    let (active, mut view) = world.start(
        true,
        serde_json::json!({"type": "deterministic_verification", "command": marker_check()}),
    );
    let report = world.finish(&active, &mut view);
    assert_eq!(report.verdict, VerificationVerdict::Passed, "{report:?}");
    assert_eq!(
        view.step("verify").unwrap().outcome,
        Some(StepOutcome::Green)
    );
    same_folder(&report, &world.worktree("second"));
    assert_eq!(report.commit.unwrap().len(), 40);
    assert_eq!(report.uncommitted_changes, Some(true));
}

#[test]
fn a_named_target_is_checked_with_its_own_worktree_environment() {
    let world = World::new();
    std::fs::write(world.worktree("first").join("marker.txt"), "x").unwrap();
    let show_port = if cfg!(windows) {
        "echo port=%BUILDMESH_WORKTREE_PORT%"
    } else {
        "echo port=$BUILDMESH_WORKTREE_PORT"
    };
    let (active, mut view) = world.start(
        true,
        serde_json::json!({
            "type": "deterministic_verification",
            "command": format!("{} && {show_port}", if cfg!(windows) { "type marker.txt" } else { marker_check() }),
            "target_node_id": "first",
        }),
    );
    let report = world.finish(&active, &mut view);
    assert_eq!(report.verdict, VerificationVerdict::Passed, "{report:?}");
    same_folder(&report, &world.worktree("first"));
    let node = db::get_agent_node_by_id(world.agents[0]).unwrap();
    let port = crate::services::worktree_env::variables_for_node(&node)
        .into_iter()
        .find(|variable| variable.name == crate::services::worktree_env::PORT_VARIABLE)
        .unwrap()
        .value;
    assert!(
        report.output_tail.ends_with(&format!("port={port}")),
        "{}",
        report.output_tail
    );
}

#[test]
fn a_run_without_an_agent_checks_the_mesh_folder() {
    let world = World::new();
    std::fs::write(world.root.join("marker.txt"), "x").unwrap();
    let (active, mut view) = world.start(
        false,
        serde_json::json!({"type": "deterministic_verification", "command": marker_check()}),
    );
    let report = world.finish(&active, &mut view);
    assert_eq!(report.verdict, VerificationVerdict::Passed, "{report:?}");
    same_folder(&report, &world.root);
}

#[test]
fn a_missing_worktree_is_reported_and_never_replaced_by_the_mesh_folder() {
    let world = World::new();
    std::fs::write(world.root.join("marker.txt"), "x").unwrap();
    std::fs::remove_dir_all(world.worktree("second")).unwrap();
    let (active, mut view) = world.start(
        true,
        serde_json::json!({"type": "deterministic_verification", "command": marker_check()}),
    );
    let report = world.finish(&active, &mut view);
    assert_eq!(report.verdict, VerificationVerdict::CouldNotRun);
    assert_eq!(view.state, RunState::Failed);
    let step = view.step("verify").unwrap();
    assert_eq!(step.status, StepStatus::Failed);
    let error = step.error.as_deref().unwrap();
    assert!(
        error.contains("could not run") && error.contains("'second' is missing"),
        "{error}"
    );
}

#[cfg(unix)]
#[test]
fn a_running_check_is_not_failed_by_its_folder_becoming_unreadable() {
    let world = World::new();
    let command = "mv \"$PWD\" \"$PWD-moved\"; touch ready; while [ ! -e go ]; do sleep 0.05; done";
    let (active, mut view) = world.start(
        true,
        serde_json::json!({"type": "deterministic_verification", "command": command}),
    );
    let step = view.step("verify").unwrap().clone();
    let moved = world.worktree("second-moved");
    let worker = WorkerWake::new();
    let deadline = Instant::now() + ENOUGH;
    while !moved.join("ready").exists() {
        assert_eq!(super::jobs::verify(&active, &view, &step, command), None);
        assert!(Instant::now() < deadline, "the check did not start");
        worker.park(Duration::from_millis(20));
    }
    assert_eq!(super::jobs::verify(&active, &view, &step, command), None);
    std::fs::write(moved.join("go"), "").unwrap();
    assert_eq!(
        world.finish(&active, &mut view).verdict,
        VerificationVerdict::Passed
    );
}

#[test]
fn a_job_belongs_to_one_command_target_and_time_limit() {
    let world = World::new();
    let argument = |extra: serde_json::Value| {
        let mut kind =
            serde_json::json!({"type": "deterministic_verification", "command": "cargo test"});
        kind.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let (_, view) = world.start(true, kind);
        super::jobs::verification_argument(&view, "verify").unwrap()
    };
    let plain = argument(serde_json::json!({}));
    assert_eq!(plain, argument(serde_json::json!({})));
    assert_ne!(
        plain,
        argument(serde_json::json!({"target_node_id": "first"}))
    );
    assert_ne!(plain, argument(serde_json::json!({"timeout_seconds": 5})));
}

#[cfg(windows)]
#[test]
#[ignore = "requires a local WSL distribution"]
fn wsl_checks_run_where_the_worktree_lives() {
    let distro = crate::env::detect_default_wsl_distro().expect("WSL distribution");
    let guest = format!("/tmp/bm verify {}", std::process::id());
    let shell = |script: String| {
        let output = crate::process_util::command_no_window("wsl.exe")
            .args(["-d", &distro, "--exec", "sh", "-c", &script])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    };
    shell(format!("mkdir -p '{guest}' && touch '{guest}/marker.txt'"));
    let live = AtomicBool::new(false);
    let check = |host_path: &str, env_type, command: &str, timeout| {
        let spawn_path = if env_type == EnvType::Wsl {
            guest.clone()
        } else {
            host_path.to_string()
        };
        Checkout {
            node: None,
            working: ResolvedPath {
                host_path: host_path.into(),
                spawn_path,
                raw_path: guest.clone(),
                env_type,
            },
        }
        .run(&request(command, timeout), &live, &live)
        .unwrap()
    };
    let share = crate::env::to_host_path(&guest);

    let guest_check = check(
        &share,
        EnvType::Wsl,
        "test -f marker.txt && uname -s",
        ENOUGH,
    );
    assert_eq!(
        guest_check.verdict,
        VerificationVerdict::Passed,
        "{guest_check:?}"
    );
    assert_eq!(guest_check.output_tail, "Linux");
    let failing = check(
        &share,
        EnvType::Wsl,
        "echo \"it's $((3+4))\"; exit 7",
        ENOUGH,
    );
    assert_eq!(failing.verdict, VerificationVerdict::Failed, "{failing:?}");
    assert_eq!(
        (failing.exit_code, failing.output_tail.as_str()),
        (Some(7), "it's 7")
    );
    let missing = check(&share, EnvType::Wsl, "bm-no-such-program", ENOUGH);
    assert_eq!(
        missing.verdict,
        VerificationVerdict::CouldNotRun,
        "{missing:?}"
    );
    let slow = check(&share, EnvType::Wsl, "sleep 60", Duration::from_secs(5));
    assert_eq!(slow.verdict, VerificationVerdict::CouldNotRun, "{slow:?}");

    let windows_check = check(
        &share,
        EnvType::Windows,
        "if exist marker.txt (ver & exit 7) else (exit 1)",
        ENOUGH,
    );
    assert_eq!(windows_check.exit_code, Some(7), "{windows_check:?}");
    assert!(
        windows_check.output_tail.contains("Windows"),
        "{windows_check:?}"
    );

    let no_distro = share.replace(&distro, "bm-no-such-distro");
    assert_ne!(no_distro, share);
    let mut working = ResolvedPath {
        host_path: no_distro,
        spawn_path: guest.clone(),
        raw_path: guest.clone(),
        env_type: EnvType::Wsl,
    };
    let code = |working: &ResolvedPath| {
        crate::process_util::command_no_window("wsl.exe")
            .args(wsl_arguments("true", working))
            .output()
            .unwrap()
            .status
            .code()
            .unwrap()
    };
    let fault = |code| Shell::Wsl.fault(code, "true", &guest, None);
    let launcher = code(&working);
    assert!(fault(launcher).is_some(), "wsl.exe ended with {launcher}");
    working.host_path = share;
    assert_eq!(code(&working), 0);
    shell(format!("rm -rf '{guest}'"));
}

#[cfg(unix)]
#[test]
fn a_worktree_that_cannot_be_read_is_reported_instead_of_waiting_for_ever() {
    let world = World::new();
    std::fs::remove_dir_all(world.worktree("second")).unwrap();
    std::fs::write(world.worktree("second"), "not a folder").unwrap();
    let (active, mut view) = world.start(
        true,
        serde_json::json!({"type": "deterministic_verification", "command": marker_check()}),
    );
    let report = world.finish(&active, &mut view);
    assert_eq!(report.verdict, VerificationVerdict::CouldNotRun);
    let reason = report.reason.unwrap();
    assert!(reason.contains("could not be read"), "{reason}");
}

#[test]
fn a_target_without_an_agent_is_an_error_and_a_source_agent_is_a_target() {
    let node = |id: &str, kind| CircuitNode {
        id: id.into(),
        kind,
    };
    let mut view = RunView {
        run_id: 1,
        graph: CircuitGraph {
            version: 3,
            blueprint: None,
            nodes: vec![
                node("t", CircuitNodeKind::Manual),
                node(
                    "verify",
                    CircuitNodeKind::DeterministicVerification {
                        command: "check".into(),
                        target_node_id: None,
                        timeout_seconds: None,
                    },
                ),
            ],
            edges: vec![CircuitEdge {
                from: "t".into(),
                to: "verify".into(),
                condition: Default::default(),
            }],
        },
        state: RunState::Running,
        context: CircuitContext::new(),
        steps: vec![],
    };
    let target = |view: &mut RunView, id: Option<&str>| {
        if let CircuitNodeKind::DeterministicVerification { target_node_id, .. } =
            &mut view.graph.nodes[1].kind
        {
            *target_node_id = id.map(str::to_string);
        }
        view.verification_target("verify")
    };
    assert_eq!(target(&mut view, None), Ok(None));
    assert!(target(&mut view, Some("$source")).is_err());
    assert!(target(&mut view, Some("absent")).is_err());
    view.context.set("source.agent_id", "77");
    assert_eq!(target(&mut view, None), Ok(Some(77)));
    assert_eq!(target(&mut view, Some("$source")), Ok(Some(77)));
}
