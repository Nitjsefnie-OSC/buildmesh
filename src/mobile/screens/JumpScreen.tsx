import { useCallback, useEffect, useMemo, useState } from "react";
import {
  isAuthError,
  listIssues,
  listMeshes,
  listNodes,
  listPulls,
  type AgentNode,
  type Mesh,
} from "../api";
import { useScreenCache, type ScreenCache } from "../screenCache";
import type { GitHubIssue } from "../../types/generated/GitHubIssue";
import type { GitHubPullRequest } from "../../types/generated/GitHubPullRequest";
import {
  IssueIcon,
  MeshIcon,
  PullRequestIcon,
  AgentsIcon,
} from "../icons";
import { buildJumpIndex, parseJumpId, searchJump } from "../jumpSearch";
import { AppBar, CenterNote, PulseDots } from "../ui";

type JumpData = {
  meshes: Mesh[];
  nodes: AgentNode[];
  issues: { meshId: number; items: GitHubIssue[] }[];
  pullRequests: { meshId: number; items: GitHubPullRequest[] }[];
};

type FeedRows<T> = { meshId: number; items: T[] }[];

// Browsers open six connections per host and the desktop takes one request on
// each, so this leaves room for a tap that needs an answer now.
const GITHUB_READS_AT_ONCE = 4;

function rowsFor<T>(meshes: Mesh[], rows: FeedRows<T>): FeedRows<T> {
  const known = new Map(rows.map((row) => [row.meshId, row.items]));
  return meshes.map((mesh) => ({ meshId: mesh.id, items: known.get(mesh.id) ?? [] }));
}

function withRows<T>(rows: FeedRows<T>, meshId: number, items: T[]): FeedRows<T> {
  return rows.map((row) => (row.meshId === meshId ? { meshId, items } : row));
}

function fromCache(cache: ScreenCache | null, meshes: Mesh[], nodes: AgentNode[]): JumpData {
  return {
    meshes,
    nodes,
    issues: meshes.map(({ id }) => ({ meshId: id, items: cache?.get(`issues:${id}`)?.items ?? [] })),
    pullRequests: meshes.map(({ id }) => ({ meshId: id, items: cache?.get(`pulls:${id}:open`)?.items ?? [] })),
  };
}

function describe(cause: unknown, what: string): unknown {
  return isAuthError(cause) ? cause : new Error(`${what}: ${(cause as Error).message}`);
}

function categoryLabel(category: string): string {
  if (category === "mesh") return "Mesh";
  if (category === "issue") return "Issue";
  if (category === "pull") return "Pull request";
  if (category === "node") return "Agent";
  return category;
}

function CategoryIcon({ category }: { category: string }) {
  if (category === "mesh") return <MeshIcon size={18} />;
  if (category === "issue") return <IssueIcon size={18} />;
  if (category === "pull") return <PullRequestIcon size={18} />;
  return <AgentsIcon size={18} />;
}

export default function JumpScreen({
  onBack,
  onAuthFailed,
  onOpenNode,
  onOpenMesh,
  onOpenIssue,
  onOpenPull,
}: {
  onBack: () => void;
  onAuthFailed: () => void;
  onOpenNode: (node: AgentNode) => void;
  onOpenMesh: (mesh: Mesh) => void;
  onOpenIssue: (mesh: Mesh, issueNumber: number) => void;
  onOpenPull: (mesh: Mesh, prNumber: number) => void;
}) {
  const [query, setQuery] = useState("");
  const cache = useScreenCache();
  const [data, setData] = useState<JumpData | null>(() => {
    const list = cache?.get("list");
    return list ? fromCache(cache, list.meshes, list.nodes) : null;
  });
  const [pendingReads, setPendingReads] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [reload, setReload] = useState(0);

  const load = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setError(null);
      setPartialErrors([]);
      try {
        const [meshes, nodes] = await Promise.all([
          listMeshes(signal),
          listNodes(signal),
        ]);
        if (signal.aborted) return;
        // Meshes and agents are searchable now. Each mesh's issues and pull
        // requests join them as GitHub answers.
        setData((current) => ({
          meshes,
          nodes,
          issues: rowsFor(meshes, current?.issues ?? []),
          pullRequests: rowsFor(meshes, current?.pullRequests ?? []),
        }));
        const reads = meshes.flatMap((mesh) => [
          async () => {
            const feed = await listIssues(mesh.id, signal).catch((cause: unknown) => {
              throw describe(cause, `Could not load issues for ${mesh.name}`);
            });
            cache?.set(`issues:${mesh.id}`, feed);
            if (signal.aborted) return;
            setData((current) => current && {
              ...current, issues: withRows(current.issues, mesh.id, feed.items),
            });
          },
          async () => {
            const feed = await listPulls(mesh.id, "open", signal).catch((cause: unknown) => {
              throw describe(cause, `Could not load pull requests for ${mesh.name}`);
            });
            cache?.set(`pulls:${mesh.id}:open`, feed);
            if (signal.aborted) return;
            setData((current) => current && {
              ...current, pullRequests: withRows(current.pullRequests, mesh.id, feed.items),
            });
          },
        ]);
        setPendingReads(reads.length);
        const next = reads.values();
        const worker = async () => {
          for (const read of next) {
            if (signal.aborted) return;
            try {
              await read();
            } catch (cause) {
              if (signal.aborted) return;
              if (isAuthError(cause)) throw cause;
              setPartialErrors((current) => [...current, (cause as Error).message]);
            }
            setPendingReads((count) => count - 1);
          }
        };
        await Promise.all(Array.from({ length: GITHUB_READS_AT_ONCE }, worker));
      } catch (cause) {
        if (signal.aborted) return;
        if (isAuthError(cause)) {
          onAuthFailed();
          return;
        }
        setError((cause as Error).message);
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          setPendingReads(0);
        }
      }
    },
    [onAuthFailed, cache],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load, reload]);

  const index = useMemo(
    () => (data ? buildJumpIndex(data) : []),
    [data],
  );
  const results = useMemo(() => searchJump(index, query), [index, query]);
  const meshById = useMemo(
    () => new Map((data?.meshes ?? []).map((mesh) => [mesh.id, mesh])),
    [data],
  );

  function openResult(id: string) {
    const parsed = parseJumpId(id);
    if (!parsed || !data) return;
    if (parsed.kind === "mesh") {
      const mesh = meshById.get(parsed.meshId);
      if (mesh) onOpenMesh(mesh);
      return;
    }
    if (parsed.kind === "node") {
      const node = data.nodes.find((candidate) => candidate.id === parsed.nodeId);
      if (node) onOpenNode(node);
      return;
    }
    const mesh = meshById.get(parsed.meshId);
    if (!mesh) return;
    if (parsed.kind === "issue") onOpenIssue(mesh, parsed.number);
    else onOpenPull(mesh, parsed.number);
  }

  return (
    <div className="screen" data-testid="jump-screen">
      <AppBar title="Jump" subtitle="Meshes, issues, pull requests and agents" onBack={onBack} />
      <main className="mobile-page list-scroll jump-page">
        <label htmlFor="jump-search" className="visually-hidden">Jump to</label>
        <input
          id="jump-search"
          className="field jump-search"
          type="search"
          autoFocus
          autoComplete="off"
          placeholder="Search meshes, issues, PRs, agents…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {loading && !data && (
          <div className="jump-loading"><PulseDots /></div>
        )}
        {error && (
          <div role="alert" className="inline-error">
            {error}{" "}
            <button className="chip-btn" onClick={() => setReload((n) => n + 1)}>Retry</button>
          </div>
        )}
        {partialErrors.length > 0 && (
          <div role="status" className="health-note">
            {partialErrors.map((message) => <p key={message}>{message}</p>)}
          </div>
        )}
        {data && (
          <>
            {query.trim() === "" && (
              <CenterNote>
                Type to jump to a mesh, an issue, a pull request or an agent.
              </CenterNote>
            )}
            {query.trim() !== "" && pendingReads > 0 && (
              <p role="status" className="health-note" data-testid="jump-searching">
                Still loading issues and pull requests…
              </p>
            )}
            {query.trim() !== "" && results.length === 0 && pendingReads === 0 && !loading && (
              <CenterNote>No matches for “{query.trim()}”.</CenterNote>
            )}
            <div className="jump-results" role="list" aria-label="Jump results">
              {results.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className="jump-result"
                  data-testid={`jump-result-${item.id}`}
                  onClick={() => openResult(item.id)}
                >
                  <span className="jump-result-icon"><CategoryIcon category={item.category} /></span>
                  <span className="jump-result-text">
                    <strong>{item.label}</strong>
                    {(item.subtitle || categoryLabel(item.category)) && (
                      <small>
                        {categoryLabel(item.category)}
                        {item.subtitle ? ` · ${item.subtitle}` : ""}
                      </small>
                    )}
                  </span>
                </button>
              ))}
            </div>
            <div className="settings-actions jump-refresh">
              <button
                type="button"
                className="btn-ghost"
                disabled={loading}
                onClick={() => setReload((n) => n + 1)}
              >
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
