use std::io::Read;
use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::time::Duration;

use portable_pty::CommandBuilder;
use windows_sys::Win32::Foundation::{HWND, LPARAM};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowThreadProcessId, IsWindowVisible,
};

use crate::agent::process::{AgentProcess, AgentProcessParams, PROCESS_REGISTRY};
use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::http::routes::agent_windows::handle_get;
use crate::process_util::JobHandle;

use super::console_host::{restore, select};
use super::{endpoint_url, state, watch, AgentDesktop};

const TITLE: &str = "buildmesh-agent-desktop-test";
const GREEN: [u8; 3] = [10, 200, 30];

const GRABBY_WINDOW: &str = "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; \
    $f = New-Object Windows.Forms.Form; $f.Text = $env:BM_TEST_TITLE; $f.Width = 400; $f.Height = 300; \
    $f.TopMost = $true; $f.BackColor = [Drawing.Color]::FromArgb(10,200,30); $script:n = 0; \
    $t = New-Object Windows.Forms.Timer; $t.Interval = 50; \
    $t.Add_Tick({ $f.Activate(); if (++$script:n -eq 20) { [Console]::WriteLine('GRABBED_' + $script:n) } }); \
    $t.Start(); [Windows.Forms.Application]::Run($f)";

unsafe extern "system" fn collect_pids(hwnd: HWND, out: LPARAM) -> i32 {
    if IsWindowVisible(hwnd) != 0 {
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        (*(out as *mut Vec<u32>)).push(pid);
    }
    1
}

fn user_desktop_pids() -> Vec<u32> {
    let mut pids: Vec<u32> = Vec::new();
    unsafe { EnumWindows(Some(collect_pids), &mut pids as *mut _ as LPARAM) };
    pids
}

fn foreground_pid() -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(GetForegroundWindow(), &mut pid) };
    pid
}

fn wait_for_output(output: &Receiver<Vec<u8>>, marker: &str) {
    let mut seen = Vec::new();
    while !String::from_utf8_lossy(&seen).contains(marker) {
        let chunk = output
            .recv_timeout(Duration::from_secs(60))
            .unwrap_or_else(|_| panic!("no {marker} in {}", String::from_utf8_lossy(&seen)));
        seen.extend(chunk);
    }
}

fn centre(png_bytes: &[u8]) -> [u8; 3] {
    let mut reader = png::Decoder::new(std::io::Cursor::new(png_bytes))
        .read_info()
        .expect("png header");
    let mut pixels = vec![0; reader.output_buffer_size().expect("size")];
    let info = reader.next_frame(&mut pixels).expect("png body");
    let at = (info.height / 2 * info.width + info.width / 2) as usize * 3;
    [pixels[at], pixels[at + 1], pixels[at + 2]]
}

fn grabby_command() -> CommandBuilder {
    let mut cmd = CommandBuilder::new("cmd");
    cmd.args(["/d", "/c", "powershell.exe"]);
    cmd.args(["-NoProfile", "-EncodedCommand"]);
    cmd.arg(crate::env::encode_powershell(GRABBY_WINDOW));
    cmd.env("BM_TEST_TITLE", TITLE);
    cmd.cwd(std::env::temp_dir().join("buildmesh-folder-that-is-gone"));
    cmd
}

struct Node(i64);

impl Node {
    fn start(id: i64, cmd: &CommandBuilder) -> (Self, Receiver<Vec<u8>>) {
        let (child, master) = AgentDesktop::open()
            .expect("desktop")
            .spawn(cmd, 24, 80)
            .expect("spawn");
        let job = JobHandle::contain(child.process_id().expect("pid"));
        assert!(job.is_some());
        let mut output = master.try_clone_reader().expect("reader");
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 1024];
            while let Ok(count @ 1..) = output.read(&mut chunk) {
                let _ = sender.send(chunk[..count].to_vec());
            }
        });
        let (writer_tx, _) = std::sync::mpsc::sync_channel(8);
        PROCESS_REGISTRY.insert(
            id,
            AgentProcess::new(AgentProcessParams {
                child,
                writer_tx,
                queue: Default::default(),
                writer_handle: None,
                master,
                reader_alive: Arc::new(true.into()),
                deliberate_kill: Arc::new(false.into()),
                job,
                reader_handle: None,
                spawn_start: std::time::Instant::now(),
                mesh_id: 1,
            }),
        );
        let process = PROCESS_REGISTRY.get(&id).expect("registered");
        watch::watch(id, process.job.as_ref().expect("job")).expect("watch");
        (Self(id), receiver)
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        PROCESS_REGISTRY.kill_session(self.0);
    }
}

async fn get(url: &str) -> Response {
    let path = &url[url.find("/api/").expect("path")..];
    handle_get(&ParsedRequest::test_get(path)).await
}

fn state_of(node: &Node) -> state::AgentWindowsState {
    let all = state::all();
    let found = all.into_iter().find(|state| state.node_id == node.0);
    found.unwrap_or_default()
}

async fn windows_of(node: &Node) -> Vec<serde_json::Value> {
    let response = get(&endpoint_url(node.0)).await;
    assert_eq!(response.status, "200 OK");
    let body: serde_json::Value = serde_json::from_slice(response.body()).expect("json");
    body["windows"].as_array().expect("windows").clone()
}

#[tokio::test]
async fn a_focus_grabbing_descendant_stays_off_the_user_desktop_and_can_be_seen() {
    let (agent, output) = Node::start(-930_881, &grabby_command());
    let mut idle = CommandBuilder::new("cmd");
    idle.args(["/d", "/c", "pause"]);
    let (bystander, _output) = Node::start(-930_882, &idle);
    wait_for_output(&output, "GRABBED_20");

    let window = windows_of(&agent)
        .await
        .into_iter()
        .find(|window| window["title"] == TITLE)
        .expect("the agent's window is listed");
    let owner = window["process_id"].as_u64().expect("pid") as u32;
    assert_ne!(foreground_pid(), owner);
    assert!(!user_desktop_pids().contains(&owner));

    watch::refresh_windows();
    assert_eq!(state_of(&agent).windows[0].title, TITLE);

    let screenshot = window["screenshot"].as_str().expect("url");
    let picture = get(screenshot).await;
    assert_eq!(picture.status, "200 OK");
    assert_eq!(centre(picture.body()), GREEN);

    let name = screenshot.rsplit('/').next().expect("file");
    let borrowed = format!("{}/{name}", endpoint_url(bystander.0));
    assert_eq!(get(&borrowed).await.status, "404 Not Found");
    assert!(windows_of(&bystander)
        .await
        .iter()
        .all(|window| window["title"] != TITLE));
}

#[test]
fn a_local_page_with_a_space_in_its_path_waits_for_the_user() {
    let dir = std::env::temp_dir().join("buildmesh page test");
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("my page.html");
    std::fs::write(&file, "hello").unwrap();
    let mut cmd = CommandBuilder::new("powershell.exe");
    cmd.args(["-NoProfile", "-EncodedCommand"]);
    cmd.arg(crate::env::encode_powershell(&format!(
        "(Start-Process '{}' -PassThru).WaitForExit(); \
         [Console]::WriteLine('BROWSER_' + 'CLOSED')",
        file.display()
    )));
    let (agent, output) = Node::start(-930_884, &cmd);
    wait_for_output(&output, "BROWSER_CLOSED");
    let page = tauri::Url::from_file_path(&file).unwrap().to_string();
    assert_eq!(state_of(&agent).pages, [page]);
}

#[test]
fn a_page_opened_in_the_users_browser_waits_for_the_user() {
    let url = "http://localhost:9/sign-in?client_id=buildmesh";
    let mut cmd = CommandBuilder::new("powershell.exe");
    cmd.args(["-NoProfile", "-EncodedCommand"]);
    cmd.arg(crate::env::encode_powershell(&format!(
        "$browser = Start-Process chrome.exe '{url}' -PassThru; $browser.WaitForExit(); \
         [Console]::WriteLine('BROWSER_' + 'CLOSED')"
    )));
    let (agent, output) = Node::start(-930_883, &cmd);
    wait_for_output(&output, "BROWSER_CLOSED");
    assert_eq!(state_of(&agent).pages, [url]);
}

#[test]
fn the_default_terminal_is_put_back() {
    let key = format!(r"Software\BuildmeshTest{}", std::process::id());
    let before = select(&key).unwrap().expect("changed");
    assert_eq!(before, Default::default());
    assert_eq!(select(&key).unwrap(), None);
    assert!(restore(&key, &before).unwrap());
    assert!(!restore(&key, &before).unwrap());
    assert_eq!(select(&key).unwrap(), Some(before));
}
