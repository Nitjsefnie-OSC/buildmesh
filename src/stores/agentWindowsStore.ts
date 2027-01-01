import { create } from 'zustand';
import { subscribeAgentWindows } from '../lib/streams/agentWindowsStream';
import * as api from '../lib/tauri/agentWindows';
import { setAppBackgroundAgentWindows } from '../lib/tauri/preferences';
import type { AgentWindowsState } from '../types/generated/AgentWindowsState';

const OFFER_KEY = 'buildmesh.agent-windows-offer-declined';

function offerDeclined(): boolean {
  try { return localStorage.getItem(OFFER_KEY) === 'true'; } catch { return false; }
}

interface AgentWindowsStore {
  byNode: Record<number, AgentWindowsState>;
  offerClosed: boolean;
  put: (state: AgentWindowsState) => void;
  hydrate: (states: AgentWindowsState[]) => void;
  declineOffer: () => void;
  acceptOffer: () => Promise<void>;
}

export const useAgentWindowsStore = create<AgentWindowsStore>((set) => ({
  byNode: {},
  offerClosed: offerDeclined(),
  put: (state) => set(s => state.revision < (s.byNode[state.node_id]?.revision ?? 0)
    ? s : { byNode: { ...s.byNode, [state.node_id]: state } }),
  hydrate: (states) => set(s => ({
    byNode: { ...Object.fromEntries(states.map(state => [state.node_id, state])), ...s.byNode },
  })),
  declineOffer: () => {
    try { localStorage.setItem(OFFER_KEY, 'true'); } catch {}
    set({ offerClosed: true });
  },
  acceptOffer: async () => {
    await setAppBackgroundAgentWindows(true);
    set({ offerClosed: true });
  },
}));

export function startAgentWindows(): () => void {
  const { put, hydrate } = useAgentWindowsStore.getState();
  const stop = subscribeAgentWindows(put);
  api.listAgentWindows().then(states => hydrate(states ?? [])).catch(console.error);
  return stop;
}
