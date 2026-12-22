import { create } from 'zustand';
import type { AgentNode } from '../types/generated/AgentNode';
import type { LinkTarget } from '../types/generated/LinkTarget';

const TABS_KEY = 'buildmesh.node-browsers';
const PAGES_KEY = 'buildmesh.page-nodes';

export interface BrowserTab {
  url: string;
  title: string;
  loading: boolean;
  error: string | null;
}

type BrowserTabs = Record<number, BrowserTab>;

const blankTab = (url: string): BrowserTab => ({ url, title: '', loading: false, error: null });

function loadTabs(): BrowserTabs {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TABS_KEY) ?? '{}');
    if (typeof saved !== 'object' || saved === null) return {};
    return Object.fromEntries(Object.entries(saved)
      .filter((entry): entry is [string, string] =>
        Number.isSafeInteger(Number(entry[0])) && typeof entry[1] === 'string')
      .map(([id, url]) => [Number(id), blankTab(url)]));
  } catch { return {}; }
}

function saveTabs(tabs: BrowserTabs) {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(
      Object.fromEntries(Object.entries(tabs).map(([id, tab]) => [id, tab.url]))));
  } catch {}
}

function loadPageNodeIds(): number[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PAGES_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id): id is number => Number.isSafeInteger(id)) : [];
  } catch { return []; }
}

function savePageNodeIds(ids: readonly number[]) {
  try { localStorage.setItem(PAGES_KEY, JSON.stringify(ids)); } catch {}
}

export const useBrowserStore = create<{
  tabs: BrowserTabs;
  pageNodeIds: readonly number[];
  addPageNode: (nodeId: number) => void;
  linkTarget: LinkTarget;
  linkTargetRevision: number;
  setLinkTarget: (target: LinkTarget) => void;
  put: (nodeId: number, url: string) => void;
  patch: (nodeId: number, patch: Partial<BrowserTab>) => void;
  remove: (nodeIds: readonly number[]) => void;
}>((set, get) => ({
  tabs: loadTabs(),
  pageNodeIds: loadPageNodeIds(),
  addPageNode: (nodeId) => {
    if (get().pageNodeIds.includes(nodeId)) return;
    set(s => ({ pageNodeIds: [...s.pageNodeIds, nodeId] }));
    savePageNodeIds(get().pageNodeIds);
  },
  linkTarget: 'system',
  linkTargetRevision: 0,
  setLinkTarget: (linkTarget) => set(s => ({ linkTarget, linkTargetRevision: s.linkTargetRevision + 1 })),
  put: (nodeId, url) => {
    set(s => ({ tabs: { ...s.tabs, [nodeId]: { ...blankTab(url), loading: url !== '' } } }));
    saveTabs(get().tabs);
  },
  patch: (nodeId, patch) => {
    const tab = get().tabs[nodeId];
    if (!tab) return;
    set(s => ({ tabs: { ...s.tabs, [nodeId]: { ...tab, ...patch } } }));
    if (patch.url !== undefined && patch.url !== tab.url) saveTabs(get().tabs);
  },
  remove: (nodeIds) => {
    if (!nodeIds.some(id => get().tabs[id])) return;
    set(s => ({
      tabs: Object.fromEntries(Object.entries(s.tabs).filter(([id]) => !nodeIds.includes(Number(id)))),
      pageNodeIds: s.pageNodeIds.filter(id => !nodeIds.includes(id)),
    }));
    saveTabs(get().tabs);
    savePageNodeIds(get().pageNodeIds);
  },
}));

export const isPageNode = (
  node: Pick<AgentNode, 'id' | 'provider' | 'status'> | undefined,
  { tabs, pageNodeIds }: { tabs: BrowserTabs; pageNodeIds: readonly number[] },
): boolean => !!node && node.provider === 'terminal' && node.status === 'idle'
  && pageNodeIds.includes(node.id) && !!tabs[node.id];
