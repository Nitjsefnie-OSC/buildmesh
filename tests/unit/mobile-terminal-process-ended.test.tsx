import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TerminalScreen from "../../src/mobile/screens/TerminalScreen";
import { COMPOSE_SUBMIT_GAP_MS } from "../../src/mobile/terminalInput";
import type { AgentNode, Provider } from "../../src/mobile/api";

let sockets: FakeWebSocket[] = [];

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

const NOT_RUNNING = "This agent's process is not running.";
const NOT_RUNNING_YET = "This agent's process is not running yet.";

const provider = {
  id: "claude",
  harness_id: "claude",
  label: "Claude Code",
  capabilities: { supports_resume: true },
} as Provider;

const running = {
  id: 1,
  mesh_id: 1,
  name: "node-1",
  path: "/tmp/wt",
  branch: "main",
  provider: "claude",
  status: "running",
  cli_session_id: "sess-1",
  created_at: "2026-06-11T00:00:00Z",
} as AgentNode;
const row = (patch: object) => ({ ...running, ...patch }) as AgentNode;

const exit = {
  session_id: 1, provider: null, kind: "session_exited", status: "idle", message: "agent process exited cleanly",
  provider_event: null, provider_session_id: null, completion_reason: null, transcript_path: null,
  timestamp: "2026-09-29T12:00:00Z", signal_health: "ok", semantic_turn: null,
};
const ended = row({ status: "idle", process_running: false });
const starting = row({ status: "spawning", process_running: false });

const fetcher = vi.fn();
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const isResize = (frame: string) => frame.startsWith('{"type":"resize"');
const typed = () => sockets[0].sent.filter((frame) => !isResize(frame));
const resizes = () => sockets[0].sent.filter(isResize);
const notices = () => screen.queryAllByTestId("no-process-notice").map((notice) => notice.textContent);
const element = <T extends HTMLElement>(testId: string) => screen.getByTestId(testId) as T;
const compose = (text: string) => {
  fireEvent.click(screen.getByTestId("terminal-compose"));
  fireEvent.change(screen.getByTestId("terminal-compose-text"), { target: { value: text } });
};

async function open(node: AgentNode, providers?: Provider[]) {
  const onNodeChange = vi.fn();
  const ui = (shown: AgentNode) => (
    <TerminalScreen node={shown} providers={providers} onNodeChange={onNodeChange} onBack={() => {}} onAuthFailed={() => {}} />
  );
  const view = render(ui(node));
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].simulateOpen());
  return { onNodeChange, show: (next: AgentNode) => view.rerender(ui(next)), unmount: view.unmount };
}

describe("mobile terminal of an agent without a process", () => {
  beforeEach(() => {
    sockets = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    fetcher.mockReset().mockImplementation(() => Promise.resolve(answer({ ticket: "x" })));
    vi.stubGlobal("fetch", fetcher);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["Idle after a reported exit", { status: "idle", lifecycle: exit }, NOT_RUNNING],
    ["Idle after a reported exit, with an older value in the row", { status: "idle", lifecycle: exit, process_running: true }, NOT_RUNNING],
    ["Idle without a report", { status: "idle", process_running: false }, NOT_RUNNING],
    ["Suspended", { status: "suspended", process_running: false }, NOT_RUNNING],
    ["Error", { status: "error", process_running: false }, NOT_RUNNING],
    ["Lost", { status: "lost", process_running: false }, NOT_RUNNING],
    ["Completed", { status: "completed", process_running: false }, NOT_RUNNING],
    ["Running", { status: "running", process_running: false }, NOT_RUNNING],
    ["Ready", { status: "ready", process_running: false }, NOT_RUNNING],
    ["Needs attention", { status: "awaiting_input", process_running: false }, NOT_RUNNING],
    ["Pending", { status: "pending", process_running: false }, NOT_RUNNING_YET],
    ["Spawning", { status: "spawning", process_running: false }, NOT_RUNNING_YET],
  ])("keeps the composed text and says so: %s", async (_case, patch, text) => {
    await open(row(patch));
    compose("Run the tests");
    fireEvent.click(screen.getByTestId("terminal-compose-send"));
    expect(typed()).toEqual([]);
    fireEvent.click(screen.getByTestId("terminal-compose-insert"));
    expect(typed()).toEqual([]);
    expect(screen.queryByTestId("terminal-compose-text")).toHaveProperty("value", "Run the tests");
    expect(screen.getByTestId("terminal-compose-insert")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("terminal-compose-send")).toHaveProperty("disabled", true);
    expect(notices()).toEqual([text, text]);
    expect(element("terminal-compose-sheet").querySelectorAll('[data-testid="no-process-notice"]')).toHaveLength(1);
  });

  it.each([
    ["Spawning with a process", { status: "spawning", process_running: true }],
    ["Pending from an older desktop", { status: "pending" }],
    ["Spawning from an older desktop", { status: "spawning" }],
    ["Completed with a process", { status: "completed", process_running: true }],
    ["Completed from an older desktop", { status: "completed" }],
    ["Running from an older desktop", { status: "running" }],
    ["Ready from an older desktop", { status: "ready" }],
    ["Needs attention from an older desktop", { status: "awaiting_input" }],
    ["Idle with a process", { status: "idle", process_running: true }],
    ["Idle from an older desktop", { status: "idle" }],
    ["Suspended from an older desktop", { status: "suspended" }],
    ["Error from an older desktop", { status: "error" }],
    ["Lost from an older desktop", { status: "lost" }],
    ["Suspended with a process", { status: "suspended", process_running: true }],
  ])("still takes input: %s", async (_case, patch) => {
    await open(row(patch));
    expect(notices()).toEqual([]);
    compose("Run the tests");
    fireEvent.click(screen.getByTestId("terminal-compose-insert"));
    expect(typed()).toEqual(["Run the tests"]);
    expect(screen.queryByTestId("terminal-compose-sheet")).toBeNull();
  });

  it.each([
    ["has ended", ended],
    ["is starting", starting],
  ])("sends nothing from the keyboard, the paste menu or the keys row while the agent %s", async (_case, node) => {
    await open(node);
    const input = element<HTMLTextAreaElement>("terminal-key-input");
    fireEvent.input(input, { target: { value: "a" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.paste(input, { clipboardData: { getData: () => "pasted" } });
    fireEvent.compositionStart(input);
    fireEvent.compositionEnd(input, { data: "composed" });
    for (const key of screen.getByTestId("quick-keys").querySelectorAll('[data-testid^="qk-"]')) fireEvent.click(key);
    compose("");
    fireEvent.click(screen.getByTestId("terminal-compose-send"));
    expect(typed()).toEqual([]);
  });

  it("does not press Enter for a composed text once the process has ended", async () => {
    const { show } = await open(running);
    vi.useFakeTimers();
    compose("Run the tests");
    fireEvent.click(screen.getByTestId("terminal-compose-send"));
    show(ended);
    act(() => vi.advanceTimersByTime(COMPOSE_SUBMIT_GAP_MS));
    expect(typed()).toEqual(["Run the tests"]);
  });

  it("keeps an open sheet with its text until the process runs again, and then sends it", async () => {
    const { show } = await open(running);
    compose("Run the tests");
    show(ended);
    expect(notices()).toEqual([NOT_RUNNING, NOT_RUNNING]);
    show(starting);
    expect(notices()).toEqual([NOT_RUNNING_YET, NOT_RUNNING_YET]);
    fireEvent.click(screen.getByTestId("terminal-compose-send"));
    expect(typed()).toEqual([]);
    show(row({ status: "ready", process_running: true }));
    expect(notices()).toEqual([]);
    expect(screen.queryByTestId("terminal-compose-text")).toHaveProperty("value", "Run the tests");
    fireEvent.click(screen.getByTestId("terminal-compose-send"));
    expect(typed()).toEqual(["Run the tests"]);
  });

  it("sends its size again to the new process, over the same socket", async () => {
    const { show } = await open(ended);
    const [size] = resizes();
    expect(resizes()).toEqual([size]);
    show(starting);
    expect(resizes()).toEqual([size]);
    show(row({ status: "running" }));
    expect(resizes()).toEqual([size, size]);
    show(row({ status: "running", process_running: true }));
    expect(resizes()).toEqual([size, size, size]);
    show(row({ status: "ready", process_running: true }));
    expect(resizes()).toEqual([size, size, size]);
    expect(sockets).toHaveLength(1);
  });

  it.each([
    ["Resume", ended, [provider], `${NOT_RUNNING}Resume agent`],
    ["Restart", row({ status: "idle", process_running: false, cli_session_id: null }), [provider], `${NOT_RUNNING}Restart agent`],
    ["Restart after an error", row({ status: "error", process_running: false }), [provider], `${NOT_RUNNING}Restart agent`],
    ["the desktop", row({ status: "lost", process_running: false }), [provider], `${NOT_RUNNING} Start it on the desktop.`],
    ["the desktop when the phone knows no harness", ended, [], `${NOT_RUNNING} Start it on the desktop.`],
    ["nothing before the harnesses are known", ended, undefined, NOT_RUNNING],
    ["nothing while the agent starts", starting, [provider], NOT_RUNNING_YET],
    ["the desktop for a plain terminal that failed", row({ status: "error", process_running: false }), [], `${NOT_RUNNING} Start it on the desktop.`],
    ["the desktop without a saved session", row({ status: "suspended", process_running: false, cli_session_id: null }), [provider], `${NOT_RUNNING} Start it on the desktop.`],
    ["nothing for Completed", row({ status: "completed", process_running: false }), [provider], NOT_RUNNING],
    ["nothing for Running", row({ status: "running", process_running: false }), [provider], NOT_RUNNING],
    ["nothing for Needs attention", row({ status: "awaiting_input", process_running: false }), [provider], NOT_RUNNING],
  ])("names %s as the way on", async (_way, node, providers, text) => {
    await open(node, providers);
    expect(notices()).toEqual([text]);
  });

  it("warns about a missing process, but not about a start", async () => {
    const { show } = await open(ended);
    const colours = () => screen.getByTestId("no-process-notice").className;
    expect(colours()).toBe("banner warn");
    show(starting);
    expect(colours()).toBe("banner neutral");
  });

  it("starts the agent from the notice in the sheet and hands over the answered row", async () => {
    const { onNodeChange } = await open(ended, [provider]);
    let respond!: (response: Response) => void;
    fetcher.mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
    compose("Run the tests");
    const starts = () => screen.queryAllByRole("button", { name: "Resume agent" });
    expect(starts()).toHaveLength(2);
    const calls = fetcher.mock.calls.length;
    fireEvent.click(starts()[1]);
    expect(starts().map((button) => (button as HTMLButtonElement).disabled)).toEqual([true, true]);
    expect(fetcher.mock.calls.slice(calls).map(([url]) => url)).toEqual(["/api/nodes/1/restart"]);

    const restarted = row({ status: "spawning", process_running: true });
    await act(async () => respond(answer(restarted)));
    expect(onNodeChange).toHaveBeenCalledWith(restarted);
    expect(element<HTMLTextAreaElement>("terminal-compose-text").value).toBe("Run the tests");
  });

  it("does not hand over the answered row once the screen is closed", async () => {
    const { onNodeChange, unmount } = await open(ended, [provider]);
    let respond!: (response: Response) => void;
    fetcher.mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Resume agent" }));
    unmount();
    await act(async () => respond(answer(row({ status: "spawning", process_running: true }))));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve)));
    expect(onNodeChange).not.toHaveBeenCalled();
  });

  it("leaves only the notice in the open sheet active", async () => {
    await open(ended, [provider]);
    const inert = () => screen.getAllByTestId("no-process-notice").map((notice) => ({
      inSheet: notice.closest('[data-testid="terminal-compose-sheet"]') !== null,
      inert: notice.closest("[inert]") !== null,
    }));
    expect(inert()).toEqual([{ inSheet: false, inert: false }]);
    compose("Run the tests");
    expect(inert()).toEqual([{ inSheet: false, inert: true }, { inSheet: true, inert: false }]);
    fireEvent.click(screen.getByTestId("terminal-compose-sheet-backdrop"));
    expect(inert()).toEqual([{ inSheet: false, inert: false }]);
  });

  it("shows the desktop's sentence when the agent cannot be started, until it runs", async () => {
    const { show } = await open(ended, [provider]);
    fetcher.mockImplementation(() => Promise.resolve(answer({ error: "Mesh folder is missing" }, 409)));
    const start = screen.queryByRole("button", { name: "Resume agent" });
    expect(start).not.toBeNull();
    fireEvent.click(start!);
    expect((await screen.findByRole("alert")).textContent).toContain("Mesh folder is missing");
    expect(start).toHaveProperty("disabled", false);
    show(running);
    show(ended);
    expect(notices()).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
