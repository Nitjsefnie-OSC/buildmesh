use super::*;
use crate::preferences::{
    launch_configurations::{capture, LaunchOverrides},
    AppPreferences,
};

const FAKE_CLAUDE: &str = r#"
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const log = path.join(__dirname, 'log.jsonl');
const mode = fs.readFileSync(path.join(__dirname, 'mode'), 'utf8');
const note = entry => fs.appendFileSync(log, JSON.stringify({pid: process.pid, ...entry}) + '\n');
const result = text => console.log(JSON.stringify({type: 'result', is_error: false, result: text, usage: {input_tokens: 2, output_tokens: 3}}));
if (!args.includes('stream-json')) {
  const prompt = fs.readFileSync(0, 'utf8');
  note({kind: 'one-shot', prompt});
  if (mode.startsWith('crash-verbose')) {
    const text = 'say "hi"\n'.repeat(Number(mode.split(' ')[1]) / 9);
    console.log(JSON.stringify([
      {type: 'system', subtype: 'init'},
      {type: 'assistant', message: {content: [{type: 'text', text}]}},
      {type: 'result', is_error: false, result: text, usage: {input_tokens: 2, output_tokens: 3}},
    ]));
    return;
  }
  result('one-shot');
  process.exit(0);
}
note({kind: 'start', args});
if (mode === 'crash' || mode.startsWith('crash-verbose')) process.exit(3);
let turn = 0;
require('readline').createInterface({input: process.stdin}).on('line', line => {
  turn += 1;
  const event = JSON.parse(line);
  note({kind: 'turn', text: event.message.content});
  if (mode === 'crash-second' && turn === 2) process.exit(3);
  if (mode === 'hang') return;
  console.log(JSON.stringify({type: 'assistant', message: {}}));
  result('turn ' + turn);
});
"#;

struct Fixture {
    dialogue: Dialogue,
    scripts: tempfile::TempDir,
    sender: watch::Sender<bool>,
    cancel: watch::Receiver<bool>,
}

fn fixture(mode: &str, system_prompt: bool) -> Fixture {
    let scripts = tempfile::tempdir().unwrap();
    let script = scripts.path().join("claude-fixture.cjs");
    std::fs::write(&script, FAKE_CLAUDE).unwrap();
    std::fs::write(scripts.path().join("mode"), mode).unwrap();
    let executable = scripts.path().join(if cfg!(windows) {
        "claude-fixture.cmd"
    } else {
        "claude-fixture"
    });
    if cfg!(windows) {
        std::fs::write(
            &executable,
            format!("@echo off\r\nnode \"{}\" %*\r\n", script.display()),
        )
        .unwrap();
    } else {
        crate::env::test_helpers::write_executable(
            &executable,
            format!("#!/bin/sh\nexec node '{}' \"$@\"\n", script.display()),
        );
    }
    let prefs = AppPreferences::default();
    let mut plan = capture(&prefs, "claude", &LaunchOverrides::default()).unwrap();
    plan.harness.executable = Some(executable);
    let launch = Arc::new(crate::agent::background::resolve_plan(plan, &prefs).unwrap());
    let directory = Arc::new(tempfile::tempdir().unwrap());
    let (sender, cancel) = watch::channel(false);
    Fixture {
        dialogue: Dialogue::new(launch, directory, 5, system_prompt),
        scripts,
        sender,
        cancel,
    }
}

impl Fixture {
    async fn step(&mut self, history: &mut [Value], index: usize) -> Result<String, String> {
        self.dialogue.step(history, index, &mut self.cancel).await
    }

    fn process_id(&self) -> Option<u32> {
        self.dialogue
            .live
            .as_ref()
            .and_then(|live| live.child.as_ref()?.id())
    }

    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.scripts.path().join("log.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn kinds(&self) -> Vec<String> {
        self.log()
            .iter()
            .map(|entry| entry["kind"].as_str().unwrap().to_owned())
            .collect()
    }
}

fn opening() -> Vec<Value> {
    vec![json!({"role":"user","content":"how is the fleet"})]
}

fn grow(history: &mut Vec<Value>, call: &str, result: Value) {
    history.push(json!({"role":"assistant","content":call}));
    history.push(json!({"role":"tool","content":result}));
}

#[tokio::test]
async fn later_steps_send_only_the_new_tool_result_to_the_same_process() {
    let mut fixture = fixture("answer", false);
    let mut history = opening();
    assert_eq!(fixture.step(&mut history, 0).await.unwrap(), "turn 1");
    let process = fixture.process_id();
    grow(&mut history, "first call", json!({"nodes": ["alpha"]}));
    assert_eq!(fixture.step(&mut history, 1).await.unwrap(), "turn 2");
    grow(&mut history, "second call", json!({"nodes": ["beta"]}));
    assert_eq!(fixture.step(&mut history, 2).await.unwrap(), "turn 3");

    assert!(process.is_some());
    assert_eq!(fixture.process_id(), process);
    assert_eq!(fixture.kinds(), ["start", "turn", "turn", "turn"]);
    let log = fixture.log();
    assert_eq!(
        log[1]["text"],
        runner::render_prompt(5, &mut opening(), 100_000).unwrap()
    );
    assert_eq!(
        log[2]["text"],
        json!({"role":"tool","content":{"nodes":["alpha"]}}).to_string()
    );
    assert_eq!(
        log[3]["text"],
        json!({"role":"tool","content":{"nodes":["beta"]}}).to_string()
    );
}

#[tokio::test]
async fn a_process_that_dies_mid_task_is_replaced_by_the_full_prompt() {
    let mut fixture = fixture("crash-second", false);
    let mut history = opening();
    fixture.step(&mut history, 0).await.unwrap();
    grow(&mut history, "first call", json!({"nodes": ["alpha"]}));
    assert_eq!(fixture.step(&mut history, 1).await.unwrap(), "one-shot");
    grow(&mut history, "second call", json!({"nodes": ["beta"]}));
    assert_eq!(fixture.step(&mut history, 2).await.unwrap(), "one-shot");

    assert_eq!(
        fixture.kinds(),
        ["start", "turn", "turn", "one-shot", "one-shot"]
    );
    let log = fixture.log();
    assert_eq!(
        log[4]["prompt"],
        runner::render_prompt(5, &mut history, 100_000).unwrap()
    );
}

#[tokio::test]
async fn a_process_that_never_answers_falls_back_on_the_first_step() {
    let mut fixture = fixture("crash", false);
    assert_eq!(fixture.step(&mut opening(), 0).await.unwrap(), "one-shot");
    assert_eq!(fixture.process_id(), None);
}

#[tokio::test]
async fn the_answer_limit_applies_to_the_decoded_fallback_answer() {
    let mut near = fixture("crash-verbose 261000", false);
    let answer = near.step(&mut opening(), 0).await.unwrap();
    assert_eq!(answer.len(), 261_000);
    let mut over = fixture("crash-verbose 270000", false);
    let error = over.step(&mut opening(), 0).await.unwrap_err();
    assert!(
        error.contains("final message exceeded 262144 bytes"),
        "{error}"
    );
}

#[tokio::test]
async fn cancelling_a_turn_ends_the_step_without_a_retry() {
    let mut fixture = fixture("hang", false);
    let sender = fixture.sender.clone();
    let log = fixture.scripts.path().join("log.jsonl");
    tokio::spawn(async move {
        while !std::fs::read_to_string(&log).is_ok_and(|text| text.contains("\"turn\"")) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        sender.send(true).unwrap();
    });
    let error = fixture.step(&mut opening(), 0).await.unwrap_err();
    assert_eq!(error, "Task cancelled");
    assert_eq!(fixture.kinds(), ["start", "turn"]);

    let log = fixture.log();
    let directory = fixture.dialogue.directory.path().to_owned();
    drop(fixture.dialogue);
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while directory.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "task directory left behind"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    #[cfg(target_os = "linux")]
    assert!(
        !std::path::Path::new(&format!("/proc/{}", log[0]["pid"])).exists(),
        "the CLI outlived its working directory"
    );
    #[cfg(not(target_os = "linux"))]
    drop(log);
}

#[tokio::test]
async fn a_conversation_over_budget_restarts_from_a_trimmed_history() {
    let mut fixture = fixture("answer", false);
    fixture.dialogue.budget = 35_000;
    let mut history = opening();
    fixture.step(&mut history, 0).await.unwrap();
    for index in 1..5 {
        grow(&mut history, "call", json!("y".repeat(9_000)));
        fixture.step(&mut history, index).await.unwrap();
    }
    let log = fixture.log();
    let starts = log.iter().filter(|entry| entry["kind"] == "start").count();
    assert_eq!(starts, 2, "{:?}", fixture.kinds());
    let last = log.last().unwrap()["text"].as_str().unwrap();
    assert!(last.len() <= 35_000);
    assert!(last.contains("how is the fleet"));
}

#[tokio::test]
async fn the_system_prompt_experiment_moves_the_catalog_out_of_the_first_message() {
    let mut fixture = fixture("answer", true);
    fixture.step(&mut opening(), 0).await.unwrap();
    let log = fixture.log();
    let args: Vec<String> = serde_json::from_value(log[0]["args"].clone()).unwrap();
    let flag = args
        .iter()
        .position(|arg| arg == "--system-prompt-file")
        .unwrap();
    let system = std::fs::read_to_string(&args[flag + 1]).unwrap();
    assert!(system.contains(tools::CATALOG));
    assert_eq!(
        log[1]["text"],
        "Spawn budget for this task: 5.\nConversation JSON:\n[{\"content\":\"how is the fleet\",\"role\":\"user\"}]"
    );
}

#[tokio::test]
#[ignore = "requires an installed and authenticated Claude Code"]
async fn live_claude_answers_later_steps_from_the_same_process() {
    let prefs = AppPreferences::default();
    let plan = capture(&prefs, "claude", &LaunchOverrides::default()).unwrap();
    let launch = Arc::new(crate::agent::background::resolve_plan(plan, &prefs).unwrap());
    let directory = Arc::new(tempfile::tempdir().unwrap());
    for system_prompt in [false, true] {
        let mut dialogue = Dialogue::new(launch.clone(), directory.clone(), 5, system_prompt);
        let (_sender, mut cancel) = watch::channel(false);
        let mut history = opening();
        let first = dialogue.step(&mut history, 0, &mut cancel).await.unwrap();
        assert!(first.contains("\"tool\""), "{first}");
        let process = dialogue
            .live
            .as_ref()
            .and_then(|live| live.child.as_ref()?.id());
        assert!(process.is_some());
        grow(
            &mut history,
            &first,
            json!({"nodes": [{"digest": {"id": 7, "name": "port-allocator", "mesh": "alpha", "status": "awaiting_input", "needs_feedback": true, "enrichment": {"status": "available", "last_assistant_message": "Use port 1993?"}}, "mesh_id": 1}], "counts": {"awaiting_input": 1}}),
        );
        let second = dialogue.step(&mut history, 1, &mut cancel).await.unwrap();
        assert!(
            serde_json::from_str::<Value>(second.trim()).is_ok(),
            "{second}"
        );
        assert_eq!(
            dialogue
                .live
                .as_ref()
                .and_then(|live| live.child.as_ref()?.id()),
            process
        );
    }
}
