import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentWindowsState } from '../../src/types/generated/AgentWindowsState';

const api = vi.hoisted(() => ({
  dismissAgentPage: vi.fn(async () => {}),
  listAgentWindows: vi.fn(async () => []),
  captureAgentWindow: vi.fn(async () => new ArrayBuffer(4)),
}));
const openLink = vi.hoisted(() => vi.fn());
const openBrowserTab = vi.hoisted(() => vi.fn());
const savePreference = vi.hoisted(() => vi.fn(async (_enabled: boolean) => {}));
const handover = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../src/lib/tauri/agentWindows', () => api);
vi.mock('../../src/lib/openLink', () => ({ openLink }));
vi.mock('../../src/lib/browserTabs', () => ({ openBrowserTab }));
vi.mock('../../src/lib/tauri/agent', () => ({ handoverToAgent: handover }));
vi.mock('../../src/lib/tauri/preferences', () => ({ setAppBackgroundAgentWindows: savePreference }));

import { AgentWindowsNotice } from '../../src/components/AgentNodeView/AgentWindowsNotice';
import { AgentWindowsPill } from '../../src/components/AgentNodeView/AgentWindowsPill';
import { useAgentWindowsStore } from '../../src/stores/agentWindowsStore';

const put = (state: Partial<AgentWindowsState>) => act(() => useAgentWindowsStore.getState().put({
  node_id: 7, windows: [], pages: [], instructed: true, took_focus: false, revision: 0, ...state,
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useAgentWindowsStore.setState({ byNode: {}, offerClosed: false });
  URL.createObjectURL = vi.fn(() => 'blob:picture');
  URL.revokeObjectURL = vi.fn();
});

describe('AgentWindowsNotice', () => {
  it('opens a waiting page only when asked, and then clears it', () => {
    render(<AgentWindowsNotice nodeId={7} />);
    put({ pages: ['https://login.example.com/device?code=1'] });
    expect(screen.getByRole('status').textContent).toContain('login.example.com');
    expect(openLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open page' }));
    expect(openLink).toHaveBeenCalledWith('https://login.example.com/device?code=1', { nodeId: 7 });
    expect(api.dismissAgentPage).toHaveBeenCalledWith(7, 'https://login.example.com/device?code=1');
  });

  it('opens a local file in the node’s Browser tab', () => {
    render(<AgentWindowsNotice nodeId={7} />);
    put({ pages: ['file:///C:/work/my%20page.html'] });
    expect(screen.getByRole('status').textContent).toContain('my page.html');
    fireEvent.click(screen.getByRole('button', { name: 'Open page' }));
    expect(openBrowserTab).toHaveBeenCalledWith(7, 'file:///C:/work/my%20page.html');
  });

  it('turns the setting on from the focus offer', async () => {
    render(<AgentWindowsNotice nodeId={7} />);
    put({ took_focus: true });
    fireEvent.click(screen.getByRole('button', { name: 'Keep in background' }));
    await waitFor(() => expect(screen.queryByTestId('agent-focus-offer')).toBeNull());
    expect(savePreference).toHaveBeenCalledWith(true);
  });

  it('keeps the offer when saving fails', async () => {
    savePreference.mockRejectedValueOnce(new Error('disk full'));
    render(<AgentWindowsNotice nodeId={7} />);
    put({ took_focus: true });
    fireEvent.click(screen.getByRole('button', { name: 'Keep in background' }));
    await waitFor(() => expect(savePreference).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByRole('button', { name: 'Keep in background' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('does not offer again after No thanks', () => {
    render(<AgentWindowsNotice nodeId={7} />);
    put({ took_focus: true });
    fireEvent.click(screen.getByRole('button', { name: 'No thanks' }));
    put({ took_focus: true });
    expect(screen.queryByTestId('agent-focus-offer')).toBeNull();
    expect(localStorage.getItem('buildmesh.agent-windows-offer-declined')).toBe('true');
  });
});

describe('AgentWindowsPill', () => {
  const onRun = vi.fn();
  const windows = [{ id: 1, title: 'My game' }, { id: 2, title: '' }];

  it('appears only while the agent has a hidden window', () => {
    render(<AgentWindowsPill nodeId={7} compact={false} onRun={onRun} />);
    expect(screen.queryByRole('button')).toBeNull();
    put({ windows });
    expect(screen.getByRole('button').textContent).toContain('2 windows');
    put({ windows: [] });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows a live picture of the chosen window and runs the app on request', async () => {
    render(<AgentWindowsPill nodeId={7} compact={false} onRun={onRun} />);
    put({ windows });
    fireEvent.click(screen.getByRole('button'));
    await screen.findByAltText('Live picture of My game');
    fireEvent.click(screen.getByRole('button', { name: 'Untitled window' }));
    await screen.findByAltText('Live picture of Untitled window');
    expect(api.captureAgentWindow).toHaveBeenLastCalledWith(7, 2);
    expect(screen.queryByRole('button', { name: /Tell the agent/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run on my screen' }));
    expect(onRun).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays closed when the app is started again', async () => {
    render(<AgentWindowsPill nodeId={7} compact={false} onRun={onRun} />);
    put({ windows });
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('dialog');
    put({ windows: [] });
    put({ windows });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('ignores an update that arrives out of order', () => {
    render(<AgentWindowsPill nodeId={7} compact={false} onRun={onRun} />);
    put({ windows: [], revision: 5 });
    put({ windows, revision: 4 });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('can tell an agent that got no instructions, and says why a picture is missing', async () => {
    api.captureAgentWindow.mockRejectedValueOnce('This window is minimized');
    render(<AgentWindowsPill nodeId={7} compact={false} onRun={onRun} />);
    put({ windows, instructed: false });
    fireEvent.click(screen.getByRole('button'));
    await screen.findByText('This window is minimized');
    fireEvent.click(screen.getByRole('button', { name: 'Tell the agent how to look' }));
    expect(handover).toHaveBeenCalledWith(7, expect.stringContaining('BUILDMESH_WINDOWS_URL'));
  });
});
