import { createContext, useContext } from "react";
import type {
  AgentNode,
  ArchivedAgentNode,
  GitStatusWindow,
  GitSummary,
  Mesh,
  NodeCircuitRun,
  Provider,
} from "./api";
import type { GitHubIssueFeed } from "../types/generated/GitHubIssueFeed";
import type { GitHubPullRequestFeed } from "../types/generated/GitHubPullRequestFeed";
import type { MobileProviderUsage } from "../types/generated/MobileProviderUsage";
import type { AgentFilter } from "./components/nodeList/OverviewSummary";

export type ListSnapshot = {
  meshes: Mesh[];
  nodes: AgentNode[];
  circuitRuns: Map<number, NodeCircuitRun>;
  providers: Provider[];
};

export type ChangesSnapshot = {
  status?: GitStatusWindow;
  summary?: GitSummary;
  branch?: string;
};

type Entries = {
  list: ListSnapshot;
  listView: { query: string; filter: AgentFilter; scrollTop: number };
  usage: MobileProviderUsage[];
  ghAuth: boolean;
  [issues: `issues:${number}`]: GitHubIssueFeed;
  [pulls: `pulls:${number}:${"open" | "closed"}`]: GitHubPullRequestFeed;
  [archive: `archive:${number}`]: ArchivedAgentNode[];
  [changes: `changes:${number}`]: ChangesSnapshot;
};

const MAX_ENTRIES = 40;

/**
 * The last successful read behind each screen, so returning to one paints it
 * at once and refreshes behind it.
 *
 * Memory only, and owned by one connected App: `clear` runs when the phone
 * disconnects, so nothing read from a desktop outlives the pairing. A cached
 * row is a claim about the past. Screens may show and navigate from it, but an
 * approval or a merge waits for the read this visit started.
 */
export class ScreenCache {
  private readonly entries = new Map<string, unknown>();

  get<K extends keyof Entries>(key: K): Entries[K] | undefined {
    return this.entries.get(key) as Entries[K] | undefined;
  }

  set<K extends keyof Entries>(key: K, value: Entries[K]): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size <= MAX_ENTRIES) return;
    for (const oldest of this.entries.keys()) {
      if (oldest === "list" || oldest === "listView") continue;
      this.entries.delete(oldest);
      return;
    }
  }

  replaceNode(node: AgentNode): void {
    this.patchNodes((nodes) => nodes.map((row) => (row.id === node.id ? node : row)));
  }

  removeNode(nodeId: number): void {
    this.patchNodes((nodes) => nodes.filter((row) => row.id !== nodeId));
  }

  clear(): void {
    this.entries.clear();
  }

  private patchNodes(patch: (nodes: AgentNode[]) => AgentNode[]): void {
    const list = this.get("list");
    if (list) this.set("list", { ...list, nodes: patch(list.nodes) });
  }
}

const ScreenCacheContext = createContext<ScreenCache | null>(null);
export const ScreenCacheProvider = ScreenCacheContext.Provider;

/** `null` outside a connected App: the screen then always starts from a read. */
export function useScreenCache(): ScreenCache | null {
  return useContext(ScreenCacheContext);
}
