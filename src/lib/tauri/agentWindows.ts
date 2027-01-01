import { _invoke } from './_invoke';
import type { AgentWindowsState } from '../../types/generated/AgentWindowsState';

export const listAgentWindows = () =>
  _invoke<AgentWindowsState[]>('list_agent_windows');

export const dismissAgentPage = (nodeId: number, url: string) =>
  _invoke<void>('dismiss_agent_page', { nodeId, url });

export const captureAgentWindow = (nodeId: number, windowId: number) =>
  _invoke<ArrayBuffer>('capture_agent_window', { nodeId, windowId });
