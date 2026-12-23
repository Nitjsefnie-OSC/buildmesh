/**
 * IssuesScreen: wire shape contract with the Rust backend.
 *
 * History:
 *  - The Rust `GitHubIssue` struct used to only serialise
 *    `{number, title, body}`. The mobile TS interface declared
 *    `{labels, url, state}` too, so the screen was defensively coded
 *    (`issue.labels ?? []`, `issue.url && (<a.../>)`) — and the View
 *    link was hidden because `url` was never present.
 *  - Issue #358 widened the Rust struct + `services::github::Issue`
 *    so all six fields ship on the wire. The screen now reads them
 *    straight, and the regression test below pins the contract:
 *    the link IS visible and points at the issue URL, label chips
 *    render from the `labels[]` array.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import IssuesScreen from "../../src/mobile/screens/IssuesScreen";
import type { Mesh, GitHubIssue } from "../../src/mobile/api";
import { nestedInteractive } from "./helpers/nestedInteractive";

const mesh: Mesh = {
  id: 1,
  name: "buildmesh",
  path: "/tmp/repo",
  created_at: "2026-06-11T00:00:00Z",
  scratchpad: "",
  sandbox: false,
};

/// Full wire shape — matches the Rust `GitHubIssue` struct in
/// `src-tauri/src/services/github/wire.rs` and the upstream `services::github::Issue`
/// deserialiser. Every field is now guaranteed present on the wire, so
/// the test uses the strict `GitHubIssue` type (no `Pick`/`?` elision).
const BACKEND_ISSUES: GitHubIssue[] = [
  {
    number: 101,
    title: "Add dark mode",
    body: "Please support dark themes.",
    url: "https://github.com/alondero/buildmesh/issues/101",
    state: "open",
    labels: ["enhancement", "good first issue"],
    blocked_by: [],
    author: 'octo',
  },
  {
    number: 102,
    title: "Refactor auth",
    body: "",
    url: "https://github.com/alondero/buildmesh/issues/102",
    state: "open",
    labels: [],
    blocked_by: [],
    author: '',
  },
  {
    number: 103,
    title: "Crash on launch",
    body: "Stack trace attached.",
    url: "https://github.com/alondero/buildmesh/issues/103",
    state: "open",
    labels: ["bug"],
    blocked_by: [],
    author: 'octo',
  },
];

/// Match only the list endpoint, not the per-issue spawn endpoint
/// `/api/meshes/{id}/issues/{n}/spawn` which would also match a naive
/// `url.includes("/api/meshes/1/issues")` — a future test that clicks the
/// Spawn button would then receive the issues list as a "successful
/// response" and navigate to a bogus empty node.
const LIST_ISSUES_PATH = /^\/api\/meshes\/1\/issues(\?|$)/;

function mockListIssues(issues: GitHubIssue[], remote_state?: string) {
  const fn = vi.fn().mockImplementation(async (url: string) => {
    if (LIST_ISSUES_PATH.test(url)) {
      // Issue #2024 rank 6 — the route returns the feed wrapper
      // `{ items, completeness }`, not a bare array, so a paginated read can
      // state its truncation. `complete: true` here keeps these tests focused
      // on the screen's own behaviour.
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: issues,
          completeness: {
            returned: issues.length,
            pages_fetched: issues.length > 0 ? 1 : 0,
            complete: true,
            incomplete_reason: null,
            reported_total: null,
          },
          remote_state,
        }),
      };
    }
    if (url.includes("/issue-labels")) {
      return { ok: true, status: 200, json: async () => ({ labels: ["bug"], autopilot_triggers: {} }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const noop = () => {};

describe("IssuesScreen", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the full wire shape: list, label chips, and expanded body", async () => {
    mockListIssues(BACKEND_ISSUES);

    render(
      <IssuesScreen
        mesh={mesh}
        visitId={1}
        onBack={noop}
        onSpawned={noop}
      />,
    );

    // All three issues must render.
    await waitFor(() => {
      expect(screen.getByTestId("issue-101")).toBeTruthy();
    });
    expect(screen.getByTestId("issue-102")).toBeTruthy();
    expect(screen.getByTestId("issue-103")).toBeTruthy();

    // Filter input must still be there.
    expect(screen.getByTestId("issues-filter")).toBeTruthy();

    // Label chips render from the `labels[]` array. #101 has two,
    // #103 has one, #102 has none — exercising both the populated and
    // empty branches.
    expect(screen.getByText("enhancement")).toBeTruthy();
    expect(screen.getByText("good first issue")).toBeTruthy();
    expect(screen.getByText("bug")).toBeTruthy();
    // #102 has no labels — its card must not render any label chip.
    const card102 = screen.getByTestId("issue-102");
    expect(card102.textContent).not.toMatch(/enhancement|bug/);

    // Tapping an issue must expand it without crashing.
    await userEvent.click(screen.getByTestId("issue-101"));
    expect(screen.getByTestId("issue-body-101")).toBeTruthy();
  });

  it("renders the 'View' link for every issue, pointing at issue.url", async () => {
    // Issue #358: the link used to be hidden because the Rust struct didn't
    // serialise `url`. Now that the backend ships it, the link must be
    // unconditionally visible and point at the right URL.
    mockListIssues(BACKEND_ISSUES);

    render(
      <IssuesScreen
        mesh={mesh}
        visitId={1}
        onBack={noop}
        onSpawned={noop}
      />,
    );

    // Wait for the list to load, then expand issue #101.
    await waitFor(() => {
      expect(screen.getByTestId("issue-101")).toBeTruthy();
    });
    await userEvent.click(screen.getByTestId("issue-101"));

    const link = screen.getByTestId("issue-view-101") as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe(
      "https://github.com/alondero/buildmesh/issues/101",
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(link.textContent).toMatch(/View/);
    expect(link.textContent).not.toContain("↗");
    expect(link.querySelector("svg")).not.toBeNull();
  });

  it("keeps the View words and omits the external icon when the URL is empty", async () => {
    mockListIssues([{ ...BACKEND_ISSUES[0], url: "" }]);

    render(
      <IssuesScreen
        mesh={mesh}
        visitId={1}
        onBack={noop}
        onSpawned={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("issue-101")).toBeTruthy();
    });
    await userEvent.click(screen.getByTestId("issue-101"));

    const link = screen.getByTestId("issue-view-101");
    expect(link.tagName).toBe("SPAN");
    expect(link.textContent?.replace(/\s+/g, " ").trim()).toBe("View");
    expect(link.querySelector("svg")).toBeNull();
  });

  it("filters the list by title and shows the 'no matches' state", async () => {
    mockListIssues(BACKEND_ISSUES);

    render(
      <IssuesScreen
        mesh={mesh}
        visitId={1}
        onBack={noop}
        onSpawned={noop}
      />,
    );

    const filter = await screen.findByTestId("issues-filter");
    await userEvent.type(filter, "auth");

    await waitFor(() => {
      expect(screen.getByTestId("issue-102")).toBeTruthy();
    });
    expect(screen.queryByTestId("issue-101")).toBeNull();
    expect(screen.queryByTestId("issue-103")).toBeNull();

    // A filter that matches nothing should still render the empty note,
    // not crash.
    await userEvent.clear(filter);
    await userEvent.type(filter, "zzzz-no-match");
    expect(screen.getByTestId("issues-empty")).toBeTruthy();
  });

  it("renders an empty state when the backend returns no issues", async () => {
    mockListIssues([]);

    render(
      <IssuesScreen
        mesh={mesh}
        visitId={1}
        onBack={noop}
        onSpawned={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("issues-empty")).toBeTruthy();
    });
    expect(
      screen.getByText(/No open issues/),
    ).toBeTruthy();
  });

  it.each(["missing", "non_github"])("says the mesh has no GitHub remote when its origin is %s", async (remote_state) => {
    mockListIssues([], remote_state);
    render(<IssuesScreen mesh={mesh} visitId={1} onBack={noop} onSpawned={noop} />);

    const expected = "No GitHub remoteIssues need a repository whose origin remote is on GitHub.";
    expect((await screen.findByTestId("issues-empty")).textContent).toBe(expected);
    await userEvent.type(screen.getByTestId("issues-filter"), "dark");
    expect(screen.getByTestId("issues-empty").textContent).toBe(expected);
  });

  it.each([
    ["github", "This mesh has no open GitHub issues."],
    [undefined, "This mesh has no open GitHub issues, or no GitHub remote."],
  ])("says there are no open issues when the feed's remote state is %s", async (remote_state, body) => {
    mockListIssues([], remote_state);
    render(<IssuesScreen mesh={mesh} visitId={1} onBack={noop} onSpawned={noop} />);

    expect((await screen.findByTestId("issues-empty")).textContent).toBe(`No open issues${body}`);
  });

  it("surfaces a fetch error in the screen rather than going blank", async () => {
    const fn = vi.fn().mockImplementation(async () => {
      return {
        ok: false,
        status: 500,
        json: async () => ({ error: "boom" }),
      };
    });
    vi.stubGlobal("fetch", fn);

    render(
      <IssuesScreen
        mesh={mesh}
        visitId={1}
        onBack={noop}
        onSpawned={noop}
      />,
    );

    // The filter input and AppBar still render, and the error text is
    // visible — proving the page is not blank.
    await waitFor(() => {
      expect(screen.getByText("boom")).toBeTruthy();
    });
    expect(screen.getByTestId("issues-filter")).toBeTruthy();
  });

  it("puts no control inside another in an expanded card", async () => {
    mockListIssues(BACKEND_ISSUES);
    render(
      <IssuesScreen mesh={mesh} visitId={1} onBack={noop} onSpawned={noop} />,
    );
    const card = await screen.findByTestId("issue-101");
    await userEvent.click(card);
    expect(screen.getByTestId("issue-view-101")).toBeTruthy();

    expect(nestedInteractive(card)).toEqual([]);
  });

  it("toggles once per mouse click, on the trigger or elsewhere on the card", async () => {
    mockListIssues(BACKEND_ISSUES);
    render(
      <IssuesScreen mesh={mesh} visitId={1} onBack={noop} onSpawned={noop} />,
    );
    const trigger = await screen.findByRole("button", { name: "#101 Add dark mode" });

    await userEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(screen.getByTestId("issue-101"));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(screen.getAllByText("@octo")[0]);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  describe("keyboard activation (issue #1259)", () => {
    async function tabToTrigger() {
      mockListIssues(BACKEND_ISSUES);
      render(
        <IssuesScreen mesh={mesh} visitId={1} onBack={noop} onSpawned={noop} />,
      );
      const trigger = await screen.findByRole("button", { name: "#101 Add dark mode" });
      await userEvent.click(screen.getByTestId("issues-filter"));
      await userEvent.tab();
      expect(document.activeElement).toBe(trigger);
      return trigger;
    }

    it.each([
      ["Enter", "{Enter}"],
      ["Space", " "],
    ])("expands and collapses the card with %s", async (_name, key) => {
      const trigger = await tabToTrigger();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByTestId("issue-body-101")).toBeNull();

      await userEvent.keyboard(key);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByTestId("issue-body-101")).toBeTruthy();

      await userEvent.keyboard(key);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByTestId("issue-body-101")).toBeNull();
    });

    it("reaches each nested control by Tab, and using one keeps the card open", async () => {
      const trigger = await tabToTrigger();
      await userEvent.keyboard("{Enter}");

      await userEvent.tab();
      const editTags = screen.getByRole("button", { name: "Edit tags for issue #101" });
      expect(document.activeElement).toBe(editTags);
      await userEvent.keyboard("{Enter}");
      expect(await screen.findByRole("checkbox", { name: "bug" })).toBeTruthy();
      await userEvent.keyboard(" ");
      expect(editTags.getAttribute("aria-expanded")).toBe("false");
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      await userEvent.tab();
      expect(document.activeElement).toBe(screen.getByTestId("issue-spawn-101"));
      await userEvent.tab();
      expect(document.activeElement).toBe(screen.getByTestId("issue-spawn-101-menu"));

      await userEvent.tab();
      const link = screen.getByRole("link", { name: "View" });
      expect(document.activeElement).toBe(link);
      const followed = vi.fn((event: Event) => event.preventDefault());
      link.addEventListener("click", followed);
      await userEvent.keyboard("{Enter}");
      expect(followed).toHaveBeenCalledOnce();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    });

    it("keeps the card open when the launch menu is opened from it", async () => {
      const trigger = await tabToTrigger();
      await userEvent.keyboard("{Enter}");
      await userEvent.tab();
      await userEvent.tab();
      await userEvent.tab();
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Choose a launch configuration" }),
      );

      await userEvent.keyboard(" ");
      expect(screen.getByRole("dialog", { name: "Choose a launch configuration" })).toBeTruthy();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    });
  });
});
