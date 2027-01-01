import { listen } from '../tauri/eventListen';
import type { AgentWindowsState } from '../../types/generated/AgentWindowsState';
import { createStreamSubscription } from './streamSubscription';

export const AGENT_WINDOWS_UPDATED_EVENT = 'agent-windows-updated';

const subscription = createStreamSubscription<AgentWindowsState>(
  'agentWindowsStream',
  async (notify) => listen<AgentWindowsState>(AGENT_WINDOWS_UPDATED_EVENT, ({ payload }) => {
    if (typeof payload?.node_id === 'number') notify(payload);
  }),
);

export function subscribeAgentWindows(listener: (state: AgentWindowsState) => void): () => void {
  return subscription.subscribe(listener);
}

export function __resetAgentWindowsStreamForTests(): void {
  subscription.reset();
}
