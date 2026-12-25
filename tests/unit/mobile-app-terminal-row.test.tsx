import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import App from "../../src/mobile/App";
import type { AgentNode, Provider } from "../../src/mobile/api";

const terminal = vi.hoisted(() => ({
  props: null as null | {
    node: AgentNode;
    providers?: Provider[];
    onNodeChange?: (node: AgentNode) => void;
  },
}));

const running = {
  id: 7, mesh_id: 1, name: "node-7", path: "/repo", branch: "main", provider: "claude",
  status: "running", cli_session_id: "sess-1", created_at: "2026-06-11T00:00:00Z", process_running: true,
} as AgentNode;
const resumed = { ...running, status: "spawning", process_running: false } as AgentNode;
const ended = { ...running, status: "idle", process_running: false } as AgentNode;
const provider = { id: "claude", harness_id: "claude", label: "Claude Code" } as Provider;
const exit = {
  type: "agent-lifecycle", session_id: 7, provider: null, kind: "session_exited", status: "idle",
  message: "agent process exited cleanly", timestamp: "2026-09-29T12:00:00Z", signal_health: "ok", semantic_turn: null,
};

vi.mock("../../src/mobile/screens/NodeList", () => ({
  default: (props: { onOpenNode: (node: AgentNode) => void }) =>
    createElement("button", { "data-testid": "open-node", onClick: () => props.onOpenNode(running) }),
}));
vi.mock("../../src/mobile/screens/NodeOverview", () => ({
  default: (props: { onTerminal: (node: AgentNode) => void }) => [running, resumed].map((node) =>
    createElement("button", {
      key: node.status, "data-testid": `open-terminal-${node.status}`, onClick: () => props.onTerminal(node),
    })),
}));
vi.mock("../../src/mobile/screens/TerminalScreen", () => ({
  default: (props: NonNullable<typeof terminal.props>) => {
    terminal.props = props;
    return createElement("p", { "data-testid": "terminal" });
  },
}));

const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
const report = (event: object) =>
  act(() => sockets.forEach((socket) => socket.onmessage?.({ data: JSON.stringify(event) })));
const poll = () => act(async () => { window.dispatchEvent(new Event("online")); });
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve)));

let nodes: () => Promise<Response>;
const rows = (...list: AgentNode[]) => () => Promise.resolve(new Response(JSON.stringify(list)));

async function openTerminal(node = running) {
  render(<App />);
  await screen.findByTestId("open-node");
  await act(async () => screen.getByTestId("open-node").click());
  await act(async () => screen.getByTestId(`open-terminal-${node.status}`).click());
  await screen.findByTestId("terminal");
}

describe("the Agent Node row of an open mobile terminal", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("buildmesh_token", "device-token");
    window.history.replaceState(null, "", "/");
    terminal.props = null;
    sockets.length = 0;
    nodes = rows(running);
    vi.stubGlobal("WebSocket", class {
      onmessage?: (event: { data: string }) => void;
      constructor() { sockets.push(this); }
      close() {}
    });
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/nodes") return nodes();
      if (url === "/api/providers") return Promise.resolve(new Response(JSON.stringify([provider])));
      if (url === "/api/ws-ticket") return Promise.resolve(new Response(JSON.stringify({ ticket: "x" })));
      return Promise.resolve(new Response(null, { status: 204 }));
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("follows the poll, and keeps the last row when the agent is no longer listed", async () => {
    await openTerminal();
    expect(terminal.props?.node.status).toBe("running");
    nodes = rows(ended);
    await poll();
    await waitFor(() => expect(terminal.props?.node).toMatchObject({ status: "idle", process_running: false }));
    nodes = rows();
    await poll();
    await settle();
    expect(terminal.props?.node).toMatchObject({ status: "idle", process_running: false });
  });

  it("opens with the row of the detail screen", async () => {
    nodes = () => new Promise(() => {});
    await openTerminal(resumed);
    expect(terminal.props?.node.status).toBe("spawning");
  });

  it("hands over the harnesses once the agent has ended", async () => {
    await openTerminal();
    nodes = rows(ended);
    await poll();
    await waitFor(() => expect(terminal.props?.providers).toEqual([provider]));
  });

  it("follows a live exit, which a poll that started earlier does not undo", async () => {
    await openTerminal();
    let answerPoll!: () => void;
    nodes = () => new Promise((resolve) => { answerPoll = () => void rows(running)().then(resolve); });
    await poll();
    const early = answerPoll;
    await settle();
    report(exit);
    expect(terminal.props?.node).toMatchObject({ status: "idle", lifecycle: { kind: "session_exited" } });
    early();
    await settle();
    expect(terminal.props?.node.status).toBe("idle");
  });

  it("reads the row again after a live event, and ignores the events of other agents", async () => {
    nodes = rows({ ...running, name: "listed" });
    await openTerminal();
    await waitFor(() => expect(terminal.props?.node.name).toBe("listed"));
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    nodes = rows(ended);
    report({ ...exit, session_id: 8 });
    await settle();
    expect(terminal.props?.node.status).toBe("running");
    report(exit);
    await waitFor(() => expect(terminal.props?.node.process_running).toBe(false), { timeout: 2000 });
  });

  it("forgets an older false when a live event says that the agent works again", async () => {
    nodes = rows(ended);
    await openTerminal();
    await waitFor(() => expect(terminal.props?.node.process_running).toBe(false));
    nodes = () => new Promise(() => {});
    report({ ...exit, kind: "signal_unavailable", status: "running" });
    expect(terminal.props?.node.process_running).toBe(false);
    report({ ...exit, kind: "turn_completed", status: "ready" });
    expect(terminal.props?.node.status).toBe("ready");
    expect(terminal.props?.node.process_running).toBeUndefined();
  });

  it("takes the row a restart answered with, which a poll that started earlier does not undo", async () => {
    await openTerminal();
    let answerPoll!: () => void;
    nodes = () => new Promise((resolve) => { answerPoll = () => void rows(ended)().then(resolve); });
    await poll();
    act(() => terminal.props?.onNodeChange?.({ ...running, status: "spawning" } as AgentNode));
    expect(terminal.props?.node.status).toBe("spawning");
    answerPoll();
    await settle();
    expect(terminal.props?.node.status).toBe("spawning");
  });
});
