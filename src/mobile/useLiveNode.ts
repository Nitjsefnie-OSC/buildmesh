import { useCallback, useRef, useState } from "react";
import { isAuthError, listNodes, type AgentNode } from "./api";
import { withLifecycleEvent } from "./nodeControls";
import { useVisibilityPolling } from "./useVisibilityPolling";
import { useWsEvents } from "./useWsEvents";
import { useAsyncEffect } from "../hooks/useAsyncEffect";

export function useLiveNode(initial: AgentNode, onAuthFailed: () => void) {
  const [node, setNode] = useState(initial);
  const revision = useRef(0);
  const lifetime = useRef<AbortSignal>(undefined);
  const nodeId = initial.id;

  const replaceNode = useCallback((next: AgentNode) => {
    revision.current += 1;
    setNode(next);
  }, []);

  const refresh = useCallback(
    async (isLatest: () => boolean, signal?: AbortSignal) => {
      const own = ++revision.current;
      try {
        const listed = (await listNodes(signal)).find((candidate) => candidate.id === nodeId);
        if (listed && isLatest() && own === revision.current) setNode(listed);
      } catch (e) {
        if (isLatest() && isAuthError(e)) onAuthFailed();
      }
    },
    [nodeId, onAuthFailed],
  );
  useVisibilityPolling(refresh, 5000);
  useAsyncEffect((signal) => { lifetime.current = signal; }, []);
  useWsEvents((msg) => {
    if (msg.type !== "agent-lifecycle" || msg.session_id !== nodeId) return;
    setNode((current) => withLifecycleEvent(current, msg));
    const signal = lifetime.current;
    void refresh(() => !signal?.aborted, signal);
  }, onAuthFailed);

  return { node, replaceNode };
}
