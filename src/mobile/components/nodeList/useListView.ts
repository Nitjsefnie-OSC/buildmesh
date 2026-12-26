import { useCallback, useEffect, useRef, useState } from "react";
import { useScreenCache } from "../../screenCache";
import type { AgentFilter } from "./OverviewSummary";

export function useListView(focusMeshId: number | undefined) {
  const shared = useScreenCache();
  const cache = focusMeshId === undefined ? shared : null;
  const [restored] = useState(() => cache?.get("listView"));
  const [query, setQuery] = useState(restored?.query ?? "");
  const [filter, setFilter] = useState<AgentFilter>(restored?.filter ?? "all");
  const scrollTop = useRef(restored?.scrollTop ?? 0);

  const remember = useCallback(
    () => cache?.set("listView", { query, filter, scrollTop: scrollTop.current }),
    [cache, query, filter],
  );
  useEffect(remember, [remember]);

  const restoreScroll = useCallback((list: HTMLDivElement | null) => {
    if (list && scrollTop.current > 0) list.scrollTop = scrollTop.current;
  }, []);
  const onScroll = (event: { currentTarget: HTMLDivElement }) => {
    scrollTop.current = event.currentTarget.scrollTop;
    remember();
  };

  return { query, setQuery, filter, setFilter, restoreScroll, onScroll };
}
