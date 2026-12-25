import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CaptureIdea from "../../src/mobile/screens/CaptureIdea";
import NodeOverview from "../../src/mobile/screens/NodeOverview";
import NodeList from "../../src/mobile/screens/NodeList";
import type { AgentNode, Mesh, Provider } from "../../src/mobile/api";
import type { LifecycleChangedPayload } from "../../src/types/generated/LifecycleChangedPayload";
import { canRestartNode, canResumeNode } from "../../src/mobile/nodeControls";
import { STATUS_CONFIG } from "../../src/lib/status";
import startPending from '../../android/app/src/test/resources/mobile-wire/create_node_outcome_start_pending.json';
import startFailed from '../../android/app/src/test/resources/mobile-wire/create_node_outcome_start_failed.json';
import { pullRequestFeed } from './helpers/pullRequestFeed';
const emptyPulls = pullRequestFeed();

const mesh = { id: 1, name: "Buildmesh" } as Mesh;
const provider = {
  id: "anthropic",
  harness_id: "claude",
  label: "Claude Code",
  capabilities: { supports_prefill: true, supports_resume: true, accepts_initial_prompt: true, requires_attention_hook: true, supports_passive_turn_watcher: false, is_plain_terminal: false },
} as Provider;
const node = {
  id: 7,
  mesh_id: 1,
  name: "Fix search",
  provider: "anthropic",
  status: "idle",
} as AgentNode;
const callbacks = () => ({ onStarted: vi.fn(), onAuthFailed: vi.fn() });
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * Issue #2331: `/api/nodes/create` answers a typed outcome, not a bare node,
 * because the server may commit the node row and then fail to start the
 * process. Tests that mock a *successful* launch must return `active`.
 */
const created = (launched: AgentNode = node) => ({
  outcome: "active",
  node: launched,
  operation_key: "op-test",
});

it('restores a question from the node snapshot without waiting for a WebSocket event', async () => {
  const waiting = { ...node, status: 'awaiting_input', lifecycle: {
    session_id: 7, status: 'awaiting_input', kind: 'question_requested', message: 'Which branch should I use?',
    semantic_turn: null, signal_health: 'ok', timestamp: '2026-09-29T12:00:00Z',
  } } as AgentNode;
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(
    url === '/api/nodes' ? [waiting] : url.includes('/pulls') ? emptyPulls : { ticket: 'test' },
  ))));
  render(<NodeOverview node={waiting} visitId={1} onBack={vi.fn()} onTerminal={vi.fn()}
    onChanges={vi.fn()} onAuthFailed={vi.fn()} />);
  expect(await screen.findByText('Which branch should I use?')).toBeTruthy();
  expect(screen.getByText(/Needs an answer/)).toBeTruthy();
});

it('replaces a WebSocket request with the current request after reconnect polling', async () => {
  const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
  vi.stubGlobal('WebSocket', class {
    onmessage?: (event: { data: string }) => void;
    constructor() { sockets.push(this); }
    close() {}
  });
  const lifecycle = { type: 'agent-lifecycle', session_id: 7, status: 'awaiting_input',
    kind: 'question_requested', message: 'Request A', semantic_turn: null,
    signal_health: 'ok', timestamp: '2026-09-29T12:00:00Z' };
  let current = { ...node, status: 'awaiting_input', lifecycle };
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(
    url === '/api/nodes' ? [current] : url === '/api/meshes' ? [mesh]
      : url === '/api/providers' ? [provider] : { ticket: 'test' },
  ))));
  render(<NodeList onOpenNode={vi.fn()} onOpenAgentNodes={vi.fn()} onOpenIssues={vi.fn()}
    onOffline={vi.fn()} onAuthFailed={vi.fn()} />);
  await waitFor(() => expect(sockets[0]?.onmessage).toBeTypeOf('function'));
  act(() => sockets[0].onmessage?.({ data: JSON.stringify(lifecycle) }));
  expect(await screen.findByText('Request A')).toBeTruthy();
  current = { ...current, lifecycle: { ...lifecycle, message: 'Request B', timestamp: '2026-09-29T12:01:00Z' } };
  act(() => window.dispatchEvent(new Event('online')));
  expect(await screen.findByText('Request B')).toBeTruthy();
  expect(screen.queryByText('Request A')).toBeNull();
});

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mobile idea capture", () => {
  it("keeps a draft across remounts and sends the selected mesh and initial prompt", async () => {
    const cb = callbacks();
    const fetcher = vi.fn().mockResolvedValue(response(created()));
    vi.stubGlobal("fetch", fetcher);
    const first = render(
      <CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />,
    );
    expect(screen.getByRole("heading", { name: "New idea" })).toBeTruthy();
    expect(screen.queryByText("What should we build?")).toBeNull();
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "Fix search\nKeep keyboard support." },
    });
    first.unmount();
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />);
    expect(
      (screen.getByLabelText("Your idea") as HTMLTextAreaElement).value,
    ).toBe("Fix search\nKeep keyboard support.");
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(cb.onStarted).toHaveBeenCalledWith(node));
    expect(fetcher.mock.calls[0][0]).toBe("/api/nodes/create");
    const body = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(body).toMatchObject({
      rows: 24,
      cols: 80,
      mesh_id: 1,
      provider: "anthropic",
      prompt: "Fix search\nKeep keyboard support.",
    });
    // Issue #2331: the client mints one key per submission so a retry resolves
    // to the same node instead of creating a duplicate.
    expect(typeof body.operation_key).toBe("string");
    expect(body.operation_key.length).toBeGreaterThan(0);
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBeNull();
    // A successful launch retires the key.
    expect(
      localStorage.getItem("buildmesh_mobile_idea_operation"),
    ).toBeNull();
  });

  it("reuses one operation key across retries of the same submission", async () => {
    const cb = callbacks();
    // First attempt: the response is lost (network failure).
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ error: "gateway timeout" }, 504))
      .mockResolvedValue(response(created()));
    vi.stubGlobal("fetch", fetcher);
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />);
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "Retryable idea" },
    });

    fireEvent.click(screen.getByText("Start working on this"));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("gateway timeout"),
    );
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(cb.onStarted).toHaveBeenCalledWith(node));

    const firstKey = JSON.parse(fetcher.mock.calls[0][1].body).operation_key;
    const secondKey = JSON.parse(fetcher.mock.calls[1][1].body).operation_key;
    expect(secondKey).toBe(firstKey);
  });

  it("starts a new submission when the idea changes so the key is not reused for different content", async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ error: "boom" }, 500));
    vi.stubGlobal("fetch", fetcher);
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...callbacks()} />);
    const textarea = screen.getByLabelText("Your idea");

    fireEvent.change(textarea, { target: { value: "First idea" } });
    fireEvent.click(screen.getByText("Start working on this"));
    await screen.findByRole("alert");

    fireEvent.change(textarea, { target: { value: "A different idea" } });
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));

    const firstKey = JSON.parse(fetcher.mock.calls[0][1].body).operation_key;
    const secondKey = JSON.parse(fetcher.mock.calls[1][1].body).operation_key;
    expect(secondKey).not.toBe(firstKey);
  });

  it.each([
    { status: 202, outcome: startPending, reason: "App not ready yet" },
    { status: 207, outcome: startFailed, reason: "claude CLI not found" },
  ])("keeps the committed node reachable after HTTP $status", async ({ status, outcome, reason }) => {
    // Issue #2331: the node row exists, so the user must be told that and
    // offered the node — the old copy was identical to a "nothing happened"
    // failure, which invited a duplicate retry.
    const cb = callbacks();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response(outcome, status)),
    );
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />);
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "An idea whose CLI is missing" },
    });
    fireEvent.click(screen.getByText("Start working on this"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Node created but not started");
    expect(alert.textContent).toContain(reason);
    // Staying on this screen is deliberate: `onStarted` navigates away and
    // would take the reason with it.
    expect(cb.onStarted).not.toHaveBeenCalled();
    const open = screen.getByText("Open the node");
    expect(open).toBeTruthy();
    fireEvent.click(open);
    expect(cb.onStarted).toHaveBeenCalledWith(outcome.node);
    // The draft is cleared: the work exists, re-sending it would duplicate it.
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBeNull();
  });

  it("retains text and prevents duplicate launches while pending, then exposes a failure", async () => {
    let resolve!: (value: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    render(
      <CaptureIdea meshes={[mesh]} providers={[provider]} {...callbacks()} />,
    );
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "A useful idea" },
    });
    fireEvent.click(screen.getByText("Start working on this"));
    fireEvent.click(screen.getByText("Starting agent…"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => resolve(response({ error: "Launch failed" }, 503)));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("Launch failed"),
    );
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBe("A useful idea");
  });

  it("excludes agents without prompt support and keeps the draft through auth expiry", async () => {
    const cb = callbacks();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ error: "expired" }, 401)),
    );
    render(
      <CaptureIdea
        meshes={[mesh]}
        providers={[
          provider,
          {
            ...provider,
            id: "terminal",
            label: "Terminal",
            capabilities: { supports_prefill: false, accepts_initial_prompt: false },
          } as Provider,
        ]}
        {...cb}
      />,
    );
    expect(screen.queryByRole("option", { name: "Terminal" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "Persist this idea" },
    });
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(cb.onAuthFailed).toHaveBeenCalledOnce());
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBe(
      "Persist this idea",
    );
    expect(cb.onStarted).not.toHaveBeenCalled();
  });
});

describe("mobile work details", () => {
  it("sends a reply without opening the terminal and enforces the encoded body limit", async () => {
    const fetcher = vi.fn((url: string) =>
      Promise.resolve(response(url === "/api/nodes" ? [node] : url.includes('/pulls') ? emptyPulls : { ok: true })),
    );
    vi.stubGlobal("fetch", fetcher);
    const onTerminal = vi.fn();
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={onTerminal}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Reply or give direction"), {
      target: { value: "Continue with the fix" },
    });
    fireEvent.click(screen.getByText("Send reply"));
    expect(
      await screen.findByText("Reply delivered to the terminal."),
    ).toBeTruthy();
    const inputCall = fetcher.mock.calls.find((call) =>
      call[0].endsWith("/input"),
    );
    expect(inputCall?.[0]).toBe("/api/nodes/7/input");
    expect(onTerminal).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Reply or give direction"), {
      target: { value: "🙂".repeat(260) },
    });
    expect(screen.getByText("Send reply")).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("too long");
  });

  it("names the agent once, in the bar, with its status beneath", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(response(url === "/api/nodes" ? [node] : url === "/api/providers" ? [provider] : url.includes('/pulls') ? emptyPulls : [])),
      ),
    );
    const onBack = vi.fn();
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={onBack}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    expect(screen.queryByText("Work details")).toBeNull();
    expect(document.querySelector(".appbar-title")?.textContent).toBe("Fix search");
    const subtitle = document.querySelector(".appbar-sub") as HTMLElement;
    expect(subtitle.textContent?.trim()).toBe("Idle");
    expect(subtitle.querySelector('[data-testid="status-glyph"]')?.getAttribute("data-shape")).toBe("ring");
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings.map((h) => h.textContent)).toEqual(["Fix search"]);
    expect(headings[0].className).toContain("visually-hidden");
    expect(screen.getAllByText("Fix search").filter((el) => !el.className.includes("visually-hidden"))).toHaveLength(1);

    const back = screen.getByRole("button", { name: "Back" });
    expect(back.textContent).toBe("");
    expect(back.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);

    const grid = document.querySelector(".action-grid") as HTMLElement;
    expect(Array.from(grid.querySelectorAll(":scope > button"), (b) => b.textContent)).toEqual([
      "Open terminal",
      "Review changes",
      "Start review…",
    ]);
    expect(grid.querySelector(":scope > button")?.className).toContain("btn-primary");
    expect(grid.querySelectorAll(":scope > button")[1]?.className).toContain("btn-ghost");
  });

  it("pins the reply composer under the page, labelled and described off-screen", async () => {
    let current = node;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(response(url === "/api/nodes" ? [current] : url.includes('/pulls') ? emptyPulls : [])),
      ),
    );
    const view = render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    const main = screen.getByRole("main");
    const form = document.querySelector("form.reply-panel") as HTMLFormElement;
    expect(main.contains(form)).toBe(false);
    expect(main.nextElementSibling).toBe(form);

    const reply = screen.getByLabelText("Reply or give direction") as HTMLTextAreaElement;
    expect(reply.id).toBe("agent-reply");
    expect(form.contains(reply)).toBe(true);
    expect(form.querySelector('label[for="agent-reply"]')?.className).toContain("visually-hidden");
    const hint = document.getElementById("agent-reply-hint") as HTMLElement;
    expect(reply.getAttribute("aria-describedby")).toBe("agent-reply-hint");
    expect(hint.className).toContain("visually-hidden");
    expect(hint.textContent).toBe("Sends text followed by Enter to this agent's terminal.");
    expect(reply.placeholder).toBe("Tell the agent what to do next…");
    expect(reply.disabled).toBe(false);

    view.unmount();
    current = { ...node, status: "running" };
    render(
      <NodeOverview
        node={current}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    const blocked = screen.getByLabelText("Reply or give direction") as HTMLTextAreaElement;
    expect(blocked.placeholder).toBe("Available when Ready");
    expect(blocked.disabled).toBe(true);
    expect(document.getElementById("agent-reply-hint")?.textContent).toBe(
      "Replies become available when the status is Ready or Needs attention.",
    );
  });

  const showReplyBox = (shown: AgentNode, providers: Provider[] = []) => {
    const fetcher = vi.fn((url: string) =>
      Promise.resolve(response(
        url === "/api/nodes" ? [shown] : url === "/api/providers" ? providers : url === "/api/ws-ticket" ? { ticket: "test" }
          : url.includes('/pulls') ? emptyPulls : [],
      )),
    );
    vi.stubGlobal("fetch", fetcher);
    const view = render(
      <NodeOverview
        node={shown}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    const box = screen.getByLabelText("Reply or give direction") as HTMLTextAreaElement;
    return { ...view, box, fetcher };
  };

  it("sends a reply to a Ready agent", async () => {
    const { box, fetcher } = showReplyBox({ ...node, status: "ready" });
    expect(document.querySelector(".appbar-sub")?.textContent?.trim()).toBe("Ready");
    expect(box.disabled).toBe(false);
    fireEvent.change(box, { target: { value: "Run the tests" } });
    fireEvent.click(screen.getByText("Send reply"));
    expect(await screen.findByText("Reply delivered to the terminal.")).toBeTruthy();
    expect(fetcher).toHaveBeenCalledWith(
      "/api/nodes/7/input",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ seq: "Run the tests\r" }) }),
    );
  });

  it("names every status that opens the reply box, except Idle, in the hint, and only such ones in the placeholder", () => {
    const enabled: string[] = [];
    for (const status of Object.keys(STATUS_CONFIG) as AgentNode["status"][]) {
      const { box, unmount } = showReplyBox({ ...node, status });
      if (!box.disabled) enabled.push(STATUS_CONFIG[status].label);
      unmount();
    }
    const { box } = showReplyBox({ ...node, status: "running" });
    const named = (text: string, prefix: string) => {
      expect(text.startsWith(prefix)).toBe(true);
      return text.slice(prefix.length).replace(/\.$/, "").split(/, | or /).sort();
    };
    expect(enabled.sort()).toEqual(["Idle", "Needs attention", "Ready"]);
    expect(named(box.placeholder, "Available when ")).toEqual(["Ready"]);
    expect(
      named(document.getElementById("agent-reply-hint")?.textContent ?? "", "Replies become available when the status is "),
    ).toEqual(enabled.filter((label) => label !== "Idle"));
  });

  it.each([
    ["Running", { status: "running" }],
    ["Waiting for background work", { status: "running", lifecycle: {
      session_id: 7, status: "running", kind: "background_running", message: null,
      semantic_turn: null, signal_health: "ok", timestamp: "2026-09-29T12:00:00Z",
    } }],
    ["Starting…", { status: "pending" }],
    ["Starting…", { status: "spawning" }],
    ["Suspended", { status: "suspended" }],
    ["Error", { status: "error" }],
    ["Lost", { status: "lost" }],
    ["PR opened", { status: "completed" }],
    ["Archived", { status: "archived" }],
  ])("says when replies are available while the status is %s", (word, patch) => {
    const { box } = showReplyBox({ ...node, ...patch } as AgentNode);
    expect(document.querySelector(".appbar-sub")?.textContent?.trim()).toBe(word);
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("Available when Ready");
    expect(document.getElementById("agent-reply-hint")?.textContent).toBe(
      "Replies become available when the status is Ready or Needs attention.",
    );
  });

  const cleanExit: LifecycleChangedPayload = {
    session_id: 7, provider: null, kind: "session_exited", status: "idle", message: "agent process exited cleanly",
    provider_event: null, provider_session_id: null, completion_reason: null, transcript_path: null,
    timestamp: "2026-09-29T12:00:00.123456789+00:00", signal_health: "ok", semantic_turn: null,
  };
  const kill: LifecycleChangedPayload = { ...cleanExit, kind: "process_idle", message: "no live agent process" };
  const endedNode = (lifecycle: LifecycleChangedPayload, patch: Partial<AgentNode> = {}): AgentNode => ({
    ...node, lifecycle, status_changed_at: lifecycle.timestamp, signal_health: "ok", cli_session_id: null, ...patch,
  });
  const terminalProvider = {
    ...provider, id: "terminal", harness_id: "terminal", label: "Terminal",
    capabilities: { ...provider.capabilities, supports_resume: false, is_plain_terminal: true },
  } as Provider;
  const startControls = () =>
    screen.queryAllByRole("button", { name: /^(Restart|Resume) agent$/ }).map((button) => button.textContent);
  const replyHint = () => document.getElementById("agent-reply-hint")?.textContent;
  const providersLoaded = async (fetcher: ReturnType<typeof showReplyBox>["fetcher"]) => {
    await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url === "/api/providers")).toBe(true));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve)));
  };

  describe.each([["a clean exit", cleanExit], ["a kill", kill]])("after %s ended the process", (_, lifecycle) => {
    it.each([
      ["Resume", { cli_session_id: "sess-1" }, [provider], ["Resume agent"], "Resume the agent to reply"],
      ["Restart", {}, [provider], ["Restart agent"], "Restart the agent to reply"],
      ["Restart for a blank session id", { cli_session_id: "  " }, [provider], ["Restart agent"], "Restart the agent to reply"],
      ["the desktop for a plain terminal", { provider: "terminal" }, [terminalProvider], [], "Start it on the desktop"],
      ["the desktop while the harness is unknown", { cli_session_id: "sess-1" }, [], [], "Start it on the desktop"],
    ])("closes the reply box and names %s", async (_way, patch, providers, controls, text) => {
      const { box, fetcher } = showReplyBox(endedNode(lifecycle, patch), providers);
      expect(document.querySelector(".appbar-sub")?.textContent?.trim()).toBe("Idle");
      expect(box.disabled).toBe(true);
      await providersLoaded(fetcher);
      expect(startControls()).toEqual(controls);
      expect(box.placeholder).toBe(text);
      expect(replyHint()).toBe(`This agent's process has ended. ${text}.`);
      fireEvent.change(box, { target: { value: "Continue" } });
      fireEvent.submit(box.form as HTMLFormElement);
      expect(fetcher.mock.calls.some(([url]) => url.endsWith("/input"))).toBe(false);
    });
  });

  it.each([
    ["idle", "sess-1", false, true],
    ["idle", null, true, false],
    ["error", "sess-1", true, false],
    ["error", null, true, false],
    ["suspended", "sess-1", false, true],
    ["suspended", null, false, false],
    ["ready", "sess-1", false, false],
  ] as const)("never allows both Restart and Resume: %s with session id %s", (status, cli_session_id, restart, resume) => {
    const shown = { ...node, status, cli_session_id };
    expect([canRestartNode(shown, [provider]), canResumeNode(shown, [provider])]).toEqual([restart, resume]);
  });

  it("resumes an ended agent and then waits for Ready", async () => {
    const ended = endedNode(cleanExit, { cli_session_id: "sess-1" });
    const { box, fetcher } = showReplyBox(ended, [provider]);
    await waitFor(() => expect(startControls()).toEqual(["Resume agent"]));
    fetcher.mockImplementation((url) => Promise.resolve(response(
      url === "/api/nodes/7/restart" ? { ...ended, status: "spawning", lifecycle: undefined } : [],
    )));
    fireEvent.click(screen.getByRole("button", { name: "Resume agent" }));
    expect(await screen.findByText("Resume requested.")).toBeTruthy();
    expect(startControls()).toEqual([]);
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("Available when Ready");
  });

  it.each([
    ["Resume", { cli_session_id: "sess-1" }, "Resume agent"],
    ["Restart", { cli_session_id: null }, "Restart agent"],
  ])("offers %s for an Idle agent that may still run, and still takes a reply", async (_way, patch, control) => {
    const { box, fetcher } = showReplyBox({ ...node, ...patch }, [provider]);
    await waitFor(() => expect(startControls()).toEqual([control]));
    expect(box.placeholder).toBe("Tell the agent what to do next…");
    fireEvent.change(box, { target: { value: "Continue" } });
    fireEvent.click(screen.getByText("Send reply"));
    expect(await screen.findByText("Reply delivered to the terminal.")).toBeTruthy();
    expect(fetcher.mock.calls.some(([url]) => url === "/api/nodes/7/input")).toBe(true);
  });

  it.each([
    ["the agent is Ready again", { status: "ready" }],
    ["the agent needs attention", { status: "awaiting_input" }],
    ["the observation belongs to another status", { lifecycle: { ...cleanExit, status: "suspended" } }],
    ["the observation does not say that the process ended", { lifecycle: { ...cleanExit, kind: "signal_unavailable" } }],
  ])("keeps the reply box open when %s", (_case, patch) => {
    const { box } = showReplyBox({ ...endedNode(cleanExit), ...patch } as AgentNode, [provider]);
    expect(box.disabled).toBe(false);
  });

  it.each([
    ["names Resume", {}, ["Resume agent"], "Resume the agent to reply"],
    ["names Restart when the session id was cleared", { cleared_session_id: "sess-1" }, ["Restart agent"], "Restart the agent to reply"],
  ])("closes an open reply box when a live event reports the exit, and %s", async (_way, patch, controls, text) => {
    const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
    vi.stubGlobal("WebSocket", class {
      onmessage?: (event: { data: string }) => void;
      constructor() { sockets.push(this); }
      close() {}
    });
    const { box, fetcher } = showReplyBox({ ...node, status: "ready", cli_session_id: "sess-1" }, [provider]);
    await providersLoaded(fetcher);
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    fireEvent.change(box, { target: { value: "Run the tests" } });
    expect(box.disabled).toBe(false);
    const data = JSON.stringify({ type: "agent-lifecycle", ...cleanExit, ...patch });
    act(() => sockets.forEach((socket) => socket.onmessage?.({ data })));
    expect(box.disabled).toBe(true);
    expect(box.value).toBe("Run the tests");
    expect(screen.getByText("Send reply")).toHaveProperty("disabled", true);
    expect(startControls()).toEqual(controls);
    expect(box.placeholder).toBe(text);
  });

  it.each([
    ["Resume", { cli_session_id: "sess-1" }, "Resume the agent to reply"],
    ["Restart", {}, "Restart the agent to reply"],
    ["Resume, whatever its last report said", { cli_session_id: "sess-1", lifecycle: { ...cleanExit, kind: "signal_unavailable" } }, "Resume the agent to reply"],
  ])("closes the reply box of an Idle agent without a process and names %s", async (_way, patch, text) => {
    const { box, fetcher } = showReplyBox({ ...node, process_running: false, ...patch } as AgentNode, [provider]);
    await providersLoaded(fetcher);
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe(text);
    expect(replyHint()).toBe(`This agent's process has ended. ${text}.`);
  });

  it.each([
    ["the agent is Ready again", { status: "ready", process_running: false }, false],
    ["the agent needs attention", { status: "awaiting_input", process_running: false }, false],
    ["the process runs", { status: "idle", process_running: true }, false],
    ["the process runs, but its exit was reported", { status: "idle", process_running: true, lifecycle: cleanExit }, true],
  ])("reads the process and the status together when %s", (_case, patch, closed) => {
    const { box } = showReplyBox({ ...node, ...patch } as AgentNode, [provider]);
    expect(box.disabled).toBe(closed);
  });

  it("keeps the reply box closed when a poll follows the live exit of an agent that waited for a permission", async () => {
    const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
    vi.stubGlobal("WebSocket", class {
      onmessage?: (event: { data: string }) => void;
      constructor() { sockets.push(this); }
      close() {}
    });
    const waiting = { ...node, status: "awaiting_input", cli_session_id: "sess-1", process_running: true } as AgentNode;
    const { box, fetcher } = showReplyBox(waiting, [provider]);
    await providersLoaded(fetcher);
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    expect(box.disabled).toBe(false);
    const data = JSON.stringify({ type: "agent-lifecycle", ...cleanExit });
    act(() => sockets.forEach((socket) => socket.onmessage?.({ data })));
    expect(box.disabled).toBe(true);

    const polled = { ...waiting, name: "Polled again", status: "idle", process_running: false };
    fetcher.mockImplementation((url) => Promise.resolve(response(url === "/api/nodes" ? [polled] : [])));
    act(() => window.dispatchEvent(new Event("online")));
    expect(await screen.findByRole("heading", { name: "Polled again" })).toBeTruthy();
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("Resume the agent to reply");
  });

  it("opens the terminal with the row that Resume answered with", async () => {
    const onTerminal = vi.fn();
    const ended = { ...node, cli_session_id: "sess-1", process_running: false } as AgentNode;
    const resumed = { ...ended, status: "spawning", process_running: true };
    vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(response(
      url === "/api/nodes" ? [ended] : url === "/api/providers" ? [provider] : url === "/api/nodes/7/restart" ? resumed
        : url.includes('/pulls') ? emptyPulls : [],
    ))));
    render(<NodeOverview node={ended} visitId={1} onBack={vi.fn()} onTerminal={onTerminal}
      onChanges={vi.fn()} onAuthFailed={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume agent" }));
    await screen.findByText("Resume requested.");
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(onTerminal.mock.calls[0]?.[0]).toEqual(resumed);
  });

  it("forgets an older false when a live event says that the agent works again, not when its signal is lost", async () => {
    const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
    vi.stubGlobal("WebSocket", class {
      onmessage?: (event: { data: string }) => void;
      constructor() { sockets.push(this); }
      close() {}
    });
    const report = (event: object) => act(() => sockets.forEach((socket) =>
      socket.onmessage?.({ data: JSON.stringify({ type: "agent-lifecycle", ...cleanExit, ...event }) })));
    const ended = { ...node, process_running: false } as AgentNode;
    const onTerminal = vi.fn();
    vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(response(
      url === "/api/nodes" ? [ended] : url === "/api/ws-ticket" ? { ticket: "test" } : url.includes('/pulls') ? emptyPulls : [],
    ))));
    render(<NodeOverview node={ended} visitId={1} onBack={vi.fn()} onTerminal={onTerminal}
      onChanges={vi.fn()} onAuthFailed={vi.fn()} />);
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    report({ kind: "signal_unavailable", status: "running" });
    expect(screen.getByLabelText("Reply or give direction")).toHaveProperty("disabled", true);
    report({ kind: "turn_completed", status: "ready" });
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(onTerminal.mock.calls[0]?.[0]).toMatchObject({ status: "ready" });
    expect(onTerminal.mock.calls[0]?.[0].process_running).toBeUndefined();
  });

  it("does not name a control for an ended agent that has disappeared", async () => {
    const { box, fetcher } = showReplyBox(endedNode(cleanExit, { cli_session_id: "sess-1" }), [provider]);
    fetcher.mockImplementation(() => Promise.resolve(response([])));
    act(() => window.dispatchEvent(new Event("online")));
    expect((await screen.findByRole("alert")).textContent).toContain("no longer available");
    expect(startControls()).toEqual([]);
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("Available when Ready");
  });

  it("disables replies when a refreshed agent has disappeared", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(response([]))),
    );
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("no longer available"),
    );
    expect(screen.getByLabelText("Reply or give direction")).toHaveProperty("disabled", true);
    expect(screen.getByText("Send reply")).toHaveProperty("disabled", true);
  });

  it("clears a persisted reply if delivery finishes after details unmount", async () => {
    let resolveInput!: (value: Response) => void;
    const inputResponse = new Promise<Response>((resolve) => {
      resolveInput = resolve;
    });
    const fetcher = vi.fn((url: string) =>
      url.endsWith("/input")
        ? inputResponse
        : Promise.resolve(response(url.includes('/pulls') ? emptyPulls : [node])),
    );
    vi.stubGlobal("fetch", fetcher);
    const onDraftChange = vi.fn();
    const onReplySendingChange = vi.fn();
    const onReplyNoticeChange = vi.fn();
    const view = render(
      <NodeOverview
        node={node}
        visitId={1}
        draft="Check the deployment logs"
        replySending={false}
        replyNotice=""
        onDraftChange={onDraftChange}
        onReplySendingChange={onReplySendingChange}
        onReplyNoticeChange={onReplyNoticeChange}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Send reply"));
    await waitFor(() =>
      expect(onReplySendingChange).toHaveBeenCalledWith(true, node.id, 1),
    );
    view.unmount();

    await act(async () => resolveInput(response({ ok: true })));

    expect(onDraftChange).toHaveBeenLastCalledWith("", node.id, 1);
    expect(onReplyNoticeChange).toHaveBeenLastCalledWith(
      "Reply delivered to the terminal.",
      node.id,
      1,
    );
    expect(onReplySendingChange).toHaveBeenLastCalledWith(false, node.id, 1);
  });

  it("fills the reply composer from a tapped choice and sends only on Send (issue #3170)", async () => {
    const waiting = {
      ...node,
      status: "awaiting_input",
      lifecycle: {
        session_id: 7,
        status: "awaiting_input",
        kind: "question_requested",
        message: "Ship 1.9 now, or wait for the release candidate?",
        request: { choices: ["Ship 1.9 now", "Wait for the RC", "Ask me later"] },
        semantic_turn: null,
        signal_health: "ok",
        timestamp: "2026-09-29T12:00:00Z",
      },
    } as AgentNode;
    const fetcher = vi.fn((url: string) =>
      Promise.resolve(
        response(
          url === "/api/nodes"
            ? [waiting]
            : url === "/api/providers"
              ? [provider]
              : url.includes("/pulls")
                ? emptyPulls
                : { ok: true },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    render(
      <NodeOverview
        node={waiting}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );

    for (const choice of ["Ship 1.9 now", "Wait for the RC", "Ask me later"]) {
      expect(await screen.findByRole("button", { name: choice })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: "Wait for the RC" }));
    const reply = screen.getByLabelText("Reply or give direction") as HTMLTextAreaElement;
    expect(reply.value).toBe("Wait for the RC");
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/input"))).toBe(false);

    fireEvent.click(screen.getByText("Send reply"));
    expect(await screen.findByText("Reply delivered to the terminal.")).toBeTruthy();
    const input = fetcher.mock.calls.find(([url]) => String(url).endsWith("/input"));
    expect(input?.[0]).toBe("/api/nodes/7/input");
    expect(JSON.parse(String((input?.[1] as RequestInit).body))).toEqual({
      seq: "Wait for the RC\r",
    });
  });

  it("closes a node from the detail screen after the confirmation and shows the refusal sentence on failure (issue #3170)", async () => {
    let closeResponse: Response = response(
      { error: "Agent is still stopping. Retry when cleanup finishes." },
      409,
    );
    const fetcher = vi.fn((url: string) => {
      if (url === "/api/nodes/7/close") return Promise.resolve(closeResponse);
      return Promise.resolve(
        response(
          url === "/api/nodes"
            ? [node]
            : url === "/api/providers"
              ? [provider]
              : url.includes("/pulls")
                ? emptyPulls
                : [],
        ),
      );
    });
    vi.stubGlobal("fetch", fetcher);
    const onBack = vi.fn();
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={onBack}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Close Fix search?");
    expect(dialog.textContent).toContain(
      "Stop this agent and remove it from Work? Its worktree and files will be kept.",
    );
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Close agent" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Agent is still stopping. Retry when cleanup finishes.",
    );
    expect(onBack).not.toHaveBeenCalled();

    closeResponse = new Response(null, { status: 204 });
    fireEvent.click(screen.getByRole("button", { name: "Close agent" }));
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    const closeCall = fetcher.mock.calls.find(([url]) => String(url).endsWith("/close"));
    expect(closeCall?.[0]).toBe("/api/nodes/7/close");
    expect((closeCall?.[1] as RequestInit).method).toBe("POST");
  });

  it("renames a node from the detail screen and surfaces the desktop refusal sentence (issue #3170)", async () => {
    let renameResponse: Response = response({ error: "name too long (max 80 chars)" }, 400);
    const fetcher = vi.fn((url: string) => {
      if (url === "/api/nodes/7/rename") return Promise.resolve(renameResponse);
      return Promise.resolve(
        response(
          url === "/api/nodes"
            ? [node]
            : url === "/api/providers"
              ? [provider]
              : url.includes("/pulls")
                ? emptyPulls
                : [],
        ),
      );
    });
    vi.stubGlobal("fetch", fetcher);
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const input = screen.getByLabelText("Agent name") as HTMLInputElement;
    expect(input.value).toBe("Fix search");
    fireEvent.change(input, { target: { value: "x".repeat(81) } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "name too long (max 80 chars)",
    );

    renameResponse = response({ ...node, name: "Renamed agent" });
    fireEvent.change(screen.getByLabelText("Agent name"), {
      target: { value: "  Renamed agent  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByText("Agent renamed.")).toBeTruthy();
    expect(document.querySelector(".appbar-title")?.textContent).toBe("Renamed agent");
    const renameCall = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/rename")).slice(-1)[0];
    expect(JSON.parse(String((renameCall?.[1] as RequestInit).body))).toEqual({
      name: "  Renamed agent  ",
    });
  });

  it("offers restart and resume only where the harness supports resume and shows the backend sentence on refusal (issue #3170)", async () => {
    const terminalProvider = {
      ...provider,
      id: "terminal",
      harness_id: "terminal",
      label: "Terminal",
      capabilities: { ...provider.capabilities, supports_resume: false },
    } as Provider;
    const terminalErrorNode = { ...node, provider: "terminal", status: "error" } as AgentNode;
    const terminalFetch = vi.fn((url: string) =>
      Promise.resolve(
        response(
          url === "/api/nodes"
            ? [terminalErrorNode]
            : url === "/api/providers"
              ? [terminalProvider]
              : url.includes("/pulls")
                ? emptyPulls
                : [],
        ),
      ),
    );
    vi.stubGlobal("fetch", terminalFetch);
    const first = render(
      <NodeOverview
        node={terminalErrorNode}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(terminalFetch.mock.calls.some(([url]) => String(url) === "/api/providers")).toBe(true),
    );
    expect(screen.queryByRole("button", { name: "Restart agent" })).toBeNull();
    first.unmount();

    let restartResponse: Response = response(
      {
        error:
          "Claude Code can't start: the `claude` command wasn't found. Install the CLI and make sure it's on your PATH, then start the node again.",
      },
      409,
    );
    const errorNode = { ...node, status: "error" } as AgentNode;
    const fetcher = vi.fn((url: string) => {
      if (url === "/api/nodes/7/restart") return Promise.resolve(restartResponse);
      return Promise.resolve(
        response(
          url === "/api/nodes"
            ? [errorNode]
            : url === "/api/providers"
              ? [provider]
              : url.includes("/pulls")
                ? emptyPulls
                : [],
        ),
      );
    });
    vi.stubGlobal("fetch", fetcher);
    const second = render(
      <NodeOverview
        node={errorNode}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Restart agent" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Install the CLI");
    restartResponse = response({ ...errorNode, status: "running" });
    fireEvent.click(screen.getByRole("button", { name: "Restart agent" }));
    expect(await screen.findByText("Restart requested.")).toBeTruthy();
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/restart"))).toHaveLength(2);
    second.unmount();

    const suspended = { ...node, status: "suspended", cli_session_id: "sess-1" } as AgentNode;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          response(
            url === "/api/nodes"
              ? [suspended]
              : url === "/api/providers"
                ? [provider]
                : url.includes("/pulls")
                  ? emptyPulls
                  : [],
          ),
        ),
      ),
    );
    render(
      <NodeOverview
        node={suspended}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    expect(await screen.findByRole("button", { name: "Resume agent" })).toBeTruthy();
  });

  it("shows the immutable branch and worktree identity with copy controls and close confirmation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const worktreeNode = {
      ...node,
      id: 8,
      name: "lanky-knotty-bank",
      path: "/repos/demo",
      branch: "origin/main",
      use_worktree: true,
      worktree_name: "upgraded-nipping-buzzard",
      worktree_path: "/repos/demo/.worktrees/upgraded-nipping-buzzard",
    } as AgentNode;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          response(
            url === "/api/nodes"
              ? [worktreeNode]
              : url === "/api/providers"
                ? [provider]
                : url.includes("/pulls")
                  ? emptyPulls
                  : [],
          ),
        ),
      ),
    );
    render(
      <NodeOverview
        node={worktreeNode}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );

    expect(screen.getByTestId("node-overview-branch").textContent).toContain("upgraded-nipping-buzzard");
    expect(screen.getByTestId("node-overview-worktree").textContent).toContain(
      "/repos/demo/.worktrees/upgraded-nipping-buzzard",
    );
    fireEvent.click(screen.getByTestId("node-overview-copy-branch"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("upgraded-nipping-buzzard"));
    fireEvent.click(screen.getByTestId("node-overview-copy-worktree"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("/repos/demo/.worktrees/upgraded-nipping-buzzard"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Close lanky-knotty-bank?");
    const closeIdentity = screen.getByTestId("close-agent-identity");
    expect(closeIdentity.textContent).toContain("branch: upgraded-nipping-buzzard");
    expect(closeIdentity.textContent).toContain("/repos/demo/.worktrees/upgraded-nipping-buzzard");
    expect(dialog.textContent).toContain(
      "Stop this agent and remove it from Work? Its worktree and files will be kept.",
    );
  });
});


it('shows a static live-status limit in work details without a fault warning', async () => {
  const limitedNode = { ...node, provider: 'perch', signal_health: 'unavailable' } as AgentNode;
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(
    url === '/api/providers'
      ? [{ ...provider, id: 'perch', label: 'Perch', capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false } }]
      : url === '/api/nodes'
        ? [limitedNode]
        : url.includes('/pulls')
          ? emptyPulls
          : { ticket: 'test' },
  ))));
  render(<NodeOverview node={limitedNode} visitId={1} onBack={vi.fn()} onTerminal={vi.fn()}
    onChanges={vi.fn()} onAuthFailed={vi.fn()} />);
  expect(await screen.findByText('Limited live status')).toBeTruthy();
  expect(Array.from(document.querySelectorAll('.health-note')).some((el) => el.textContent?.includes('Live status'))).toBe(false);
});

it("surfaces errors and degraded signals before normal work, and searches agents by mesh", async () => {
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  const nodes = [
    { ...node, status: "awaiting_input" },
    { ...node, id: 8, mesh_id: 2, name: "Deploy Preview", status: "error" },
    { ...node, id: 9, name: "Missing signals", signal_health: "unavailable" },
    { ...node, id: 10, provider: "perch", name: "Limited status", signal_health: "unavailable" },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(
        response(
          url === "/api/nodes"
            ? nodes
            : url === "/api/meshes"
              ? [mesh, { ...mesh, id: 2, name: "Website" }]
              : url === "/api/providers"
                ? [provider, { ...provider, id: "perch", label: "Perch", capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false } }]
                : { ticket: "test" },
        ),
      ),
    ),
  );
  render(
    <NodeList
      onOpenNode={vi.fn()}
      onOpenAgentNodes={vi.fn()}
      onOpenIssues={vi.fn()}
      onOffline={vi.fn()}
      onAuthFailed={vi.fn()}
    />,
  );
  await screen.findByTestId("node-list");
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Agents"]);
  expect(screen.queryByRole("button", { name: "Overview", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "Work", exact: true })).toBeNull();
  expect(screen.getByTestId("node-8").textContent).toContain(" · Website");
  expect(screen.getByTestId("node-8").textContent).not.toContain("Mesh:");
  expect(screen.getByTestId("attn-card-7").querySelector(".node-attention-meta")?.textContent).toBe(
    "Buildmesh · No branch reported · Claude Code",
  );
  expect(
    screen.getByRole("region", { name: "Problems" }).textContent,
  ).toContain("Deploy Preview");
  expect(
    screen.getByRole("region", { name: "Problems" }).textContent,
  ).toContain("Missing signals");
  expect(
    screen.getByRole("region", { name: "Problems" }).textContent,
  ).not.toContain("Limited status");
  fireEvent.change(screen.getByLabelText("Search agents"), {
    target: { value: "nothing matches" },
  });
  expect(screen.queryByTestId("node-7")).toBeNull();
  expect(screen.getByText("No agents match")).toBeTruthy();
  expect(screen.getByText("Try another search or filter.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search agents"), {
    target: { value: "Buildmesh" },
  });
  expect(screen.getByTestId("mesh-section-1").contains(screen.getByTestId("node-7"))).toBe(true);
  expect(screen.queryByTestId("attn-card-7")).toBeNull();
  expect(screen.queryByRole("region", { name: "Problems" })).toBeNull();
  expect(screen.queryByTestId("mesh-section-2")).toBeNull();
});

it("keeps Capture mounted until a pending launch is confirmed", async () => {
  let finish!: (value: Response) => void;
  const onOpenNode = vi.fn();
  const onOpenUsage = vi.fn();
  const fetcher = vi.fn((url: string) => {
    if (url === "/api/nodes/create")
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return Promise.resolve(
      response(
        url === "/api/nodes"
          ? [node]
          : url === "/api/meshes"
            ? [mesh]
            : url === "/api/providers"
              ? [provider]
              : { ticket: "test" },
      ),
    );
  });
  vi.stubGlobal("fetch", fetcher);
  render(
    <NodeList
      onOpenNode={onOpenNode}
      onOpenUsage={onOpenUsage}
      onOpenAgentNodes={vi.fn()}
      onOpenIssues={vi.fn()}
      onOffline={vi.fn()}
      onAuthFailed={vi.fn()}
    />,
  );
  await screen.findByTestId("node-list");
  fireEvent.click(screen.getByRole("button", { name: "Capture", exact: true }));
  fireEvent.change(screen.getByLabelText("Your idea"), {
    target: { value: "Do this once" },
  });
  fireEvent.click(screen.getByText("Start working on this"));
  const work = screen.getByRole("button", { name: "Agents", exact: true });
  expect(work).toHaveProperty("disabled", true);
  const usage = screen.getByRole("button", { name: "Usage", exact: true });
  expect(usage).toHaveProperty("disabled", true);
  fireEvent.click(usage);
  expect(onOpenUsage).not.toHaveBeenCalled();
  fireEvent.click(work);
  expect(screen.getByLabelText("Your idea")).toBeTruthy();
  await act(async () => finish(response(created())));
  expect(onOpenNode).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("buildmesh_mobile_idea")).toBeNull();
  expect(work).toHaveProperty("disabled", false);
  expect(usage).toHaveProperty("disabled", false);
});

it("remembers the chosen destination when returning to a captured idea", () => {
  const props = {
    meshes: [mesh, { ...mesh, id: 2, name: "Website" }],
    providers: [provider],
    ...callbacks(),
  };
  const first = render(<CaptureIdea {...props} />);
  fireEvent.change(screen.getByLabelText("Work in"), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByLabelText("Your idea"), {
    target: { value: "Improve the website" },
  });
  first.unmount();
  render(<CaptureIdea {...props} />);
  expect(screen.getByLabelText("Work in")).toHaveProperty("value", "2");
  expect(screen.getByLabelText("Your idea")).toHaveProperty(
    "value",
    "Improve the website",
  );
});

it("makes stale destinations explicit and allows choosing the only available replacement", () => {
  localStorage.setItem(
    "buildmesh_mobile_idea_destination",
    JSON.stringify({ meshId: "99", providerId: "deleted" }),
  );
  localStorage.setItem(
    "buildmesh_mobile_idea",
    "An idea for the replacement mesh",
  );
  render(
    <CaptureIdea meshes={[mesh]} providers={[provider]} {...callbacks()} />,
  );
  expect(
    screen.getByText("Previous mesh unavailable — choose a mesh"),
  ).toBeTruthy();
  expect(
    screen.getByText("Previous agent unavailable — choose an agent"),
  ).toBeTruthy();
  expect(screen.getByText("Start working on this")).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.change(screen.getByLabelText("Work in"), {
    target: { value: "1" },
  });
  fireEvent.change(screen.getByLabelText("Agent"), {
    target: { value: "anthropic" },
  });
  expect(screen.getByText("Start working on this")).toHaveProperty(
    "disabled",
    false,
  );
});
