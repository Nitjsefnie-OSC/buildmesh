import { Suspense } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { CircuitEditorOverlay } from '../../src/components/Circuits/CircuitEditorOverlay';
import { ConfirmDialog } from '../../src/components/ConfirmDialog/ConfirmDialog';
import { lazyComponent } from '../../src/lib/preload';
import { useProviderList } from '../../src/hooks/useProviderList';
import { createProbeResource, type ProbeLoader } from '../../src/lib/probeResource';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { Mesh } from '../../src/types/generated/Mesh';

vi.mock('../../src/components/Circuits/CircuitFlowEditor', () => ({
  CircuitFlowEditor: () => <input aria-label="Unsaved canvas edit" />,
}));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

type Handler = (args?: Record<string, unknown>) => unknown;
function backend(handlers: Record<string, Handler>) {
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    const handler = handlers[cmd];
    return handler ? Promise.resolve(handler(args as Record<string, unknown>)) : Promise.resolve(null);
  });
}

const mesh = { id: 1, name: 'before', path: '/repo', color: '#111111', layout: 'grid', position: 0 } as unknown as Mesh;

describe('mesh edits', () => {
  beforeEach(() => {
    useMeshStore.setState({ meshes: [mesh], meshesById: new Map([[1, mesh]]), selectedMeshId: 1, error: null });
  });
  const shown = () => useMeshStore.getState().meshesById.get(1);

  it('shows a rename at once and puts the old name back when it is refused', async () => {
    const write = deferred();
    backend({ update_mesh_name: () => write.promise });
    const rename = useMeshStore.getState().updateMeshName(1, 'after');
    expect(shown()?.name).toBe('after');
    write.reject(new Error('disk full'));
    await expect(rename).rejects.toThrow('disk full');
    expect(shown()?.name).toBe('before');
  });

  it('does not let a failed edit undo a newer one', async () => {
    const first = deferred();
    backend({ update_mesh_color: args => (args?.color === '#222222' ? first.promise : undefined) });
    const older = useMeshStore.getState().updateMeshColor(1, '#222222');
    await useMeshStore.getState().updateMeshColor(1, '#333333');
    first.reject(new Error('late refusal'));
    await expect(older).rejects.toThrow('late refusal');
    expect(shown()?.color).toBe('#333333');
  });

  it('keeps the saved value when a list read starts and ends inside the write', async () => {
    const write = deferred();
    backend({ update_mesh_color: () => write.promise, list_meshes: () => [mesh] });
    const save = useMeshStore.getState().updateMeshColor(1, '#222222');
    await useMeshStore.getState().refreshMeshes();
    write.resolve();
    await save;
    expect(shown()?.color).toBe('#222222');
  });

  it.each([[0, 1], [1, 0]])('returns to the stored value when overlapping writes are refused in order %i, %i', async (...order) => {
    const writes = [deferred(), deferred()];
    let started = 0;
    backend({ update_mesh_color: () => writes[started++].promise });
    const saves = ['#222222', '#333333'].map(color => (
      useMeshStore.getState().updateMeshColor(1, color).catch(() => undefined)
    ));
    for (const index of order) {
      writes[index].reject(new Error('refused'));
      await saves[index];
    }
    expect(shown()?.color).toBe('#111111');
  });

  it('shows the write that was stored when a newer one is refused first', async () => {
    const writes = [deferred(), deferred()];
    let started = 0;
    backend({ update_mesh_color: () => writes[started++].promise });
    const older = useMeshStore.getState().updateMeshColor(1, '#222222');
    const newer = useMeshStore.getState().updateMeshColor(1, '#333333').catch(() => undefined);
    writes[1].reject(new Error('refused'));
    await newer;
    writes[0].resolve();
    await older;
    expect(shown()?.color).toBe('#222222');
  });

  it('does not let a list read that overlaps the edit bring the old value back', async () => {
    const read = deferred<Mesh[]>();
    const write = deferred();
    let reads = 0;
    backend({
      list_meshes: () => (++reads === 1 ? read.promise : [{ ...mesh, name: 'after' }]),
      update_mesh_name: () => write.promise,
    });
    const refresh = useMeshStore.getState().fetchMeshes();
    const rename = useMeshStore.getState().updateMeshName(1, 'after');
    read.resolve([mesh]);
    await act(async () => { await Promise.resolve(); });
    expect(shown()?.name).toBe('after');
    write.resolve();
    await Promise.all([refresh, rename]);
    expect(shown()?.name).toBe('after');
  });
});

describe('remembered Probe data', () => {
  const context = { meshId: 1 };
  async function visit(load: ProbeLoader<string>, options = {}) {
    const resource = createProbeResource(load, context, { remember: true, key: '1', ...options });
    resource.activate();
    return resource;
  }

  it('starts from the last read, marked stale until a read confirms it', async () => {
    const second = deferred<string>();
    const load = vi.fn<ProbeLoader<string>>().mockResolvedValueOnce('first').mockReturnValueOnce(second.promise);
    const before = await visit(load);
    await before.reload();
    before.dispose();
    const again = await visit(load);
    expect(again.getSnapshot()).toMatchObject({ data: 'first', stale: true, attempted: false });
    const read = again.reload();
    expect(again.getSnapshot()).toMatchObject({ data: 'first', loading: true });
    second.resolve('second');
    await read;
    expect(again.getSnapshot()).toMatchObject({ data: 'second', stale: false, loading: false });
  });

  it('stays stale after a failed read, and a write during the read reads again', async () => {
    const held = deferred<string>();
    const load = vi.fn<ProbeLoader<string>>()
      .mockResolvedValueOnce('first')
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce('confirmed');
    const before = await visit(load);
    await before.reload();
    before.dispose();
    const again = await visit(load);
    await again.reload();
    expect(again.getSnapshot()).toMatchObject({ data: 'first', error: 'offline', stale: true });
    void again.reload();
    again.mutate(value => `${value} edited`);
    expect(again.getSnapshot().data).toBe('first edited');
    await waitFor(() => expect(again.getSnapshot()).toMatchObject({ data: 'confirmed', stale: false }));
  });

  it('marks confirmed rows stale when a refresh fails, and keeps them so while it is retried', async () => {
    const held = deferred<string>();
    const load = vi.fn<ProbeLoader<string>>()
      .mockResolvedValueOnce('rows').mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(held.promise);
    const resource = await visit(load);
    await resource.reload();
    expect(resource.getSnapshot().stale).toBe(false);
    await resource.reload();
    const retry = resource.reload({ manual: true });
    expect(resource.getSnapshot()).toMatchObject({ data: 'rows', error: null, stale: true });
    held.resolve('rows');
    await retry;
    expect(resource.getSnapshot().stale).toBe(false);
  });

  it('never remembers data that must be absent after an error, or another subject', async () => {
    const load = vi.fn<ProbeLoader<string>>().mockResolvedValue('rows');
    const strict = await visit(load, { discardOnError: true });
    await strict.reload();
    expect((await visit(load, { discardOnError: true })).getSnapshot().data).toBeNull();
    const plain = await visit(load);
    await plain.reload();
    expect((await visit(load, { key: '2' })).getSnapshot().data).toBeNull();
  });
});

describe('shared provider list', () => {
  it('keeps offering its rows while a changed list loads', async () => {
    const provider = (id: string) => ({ id, label: id, harness_id: id, group_key: id, provider_id: null, is_proxied: false, icon: 'X', color: '#fff', resumable: true });
    const next = deferred<unknown[]>();
    let reads = 0;
    backend({ list_providers: () => (++reads === 1 ? [provider('codex')] : next.promise) });
    const { result } = renderHook(() => useProviderList());
    await waitFor(() => expect(result.current.map(row => row.id)).toEqual(['codex']));
    await act(async () => { await emit('provider-list-changed'); });
    expect(reads).toBe(2);
    expect(result.current.map(row => row.id)).toEqual(['codex']);
    await act(async () => next.resolve([provider('claude')]));
    expect(result.current.map(row => row.id)).toEqual(['claude']);
  });
});

describe('Settings', () => {
  it('keeps a draft on one provider card while another card saves and re-reads', async () => {
    const account = (id: string, name: string) => ({ id, name, enabled: true, billing_mode: 'pay_as_you_go', claude_compatible: true, api_key: null });
    let accountReads = 0;
    backend({
      get_app_preferences: () => ({ default_provider: null, provider_pairings: [] }),
      list_providers: () => [], get_provider_pairings: () => [], list_device_sessions: () => [],
      get_keyed_first_class_catalog: () => [], get_provider_meters: () => [],
      get_coordinator_status: () => ({ enabled: false, has_token: false }),
      get_network_status: () => ({ lan_exposure_enabled: false, port: 1992, tls_active: false, exposed_interfaces: [] }),
      get_provider_accounts: () => (++accountReads === 1 ? [account('minimax', 'MiniMax'), account('kimi', 'Kimi')] : new Promise(() => {})),
    });
    render(<AppSettingsModal onClose={() => {}} initialTab="providers" />);
    for (const name of ['MiniMax', 'Kimi']) fireEvent.click(await screen.findByRole('button', { name }));
    const [saved, draft] = ['MiniMax API key', 'Kimi API key'].map(label => screen.getByLabelText(label) as HTMLInputElement);
    fireEvent.change(draft, { target: { value: 'unsaved-draft' } });
    fireEvent.change(saved, { target: { value: 'saved-key' } });
    const [save] = screen.getAllByRole('button', { name: 'Save' }) as HTMLButtonElement[];
    fireEvent.click(save);
    await waitFor(() => expect(accountReads).toBe(2));
    expect(draft.isConnected && draft.value).toBe('unsaved-draft');
    await waitFor(() => expect(save.disabled).toBe(false));
  });
});

describe('Companion spawn limit', () => {
  it('shows the chosen limit at once and returns to the stored one when refused', async () => {
    const write = deferred();
    backend({
      get_app_preferences: () => ({ default_provider: null, provider_pairings: [], companion: { launch_configuration: null, spawn_limit: 5 } }),
      list_providers: () => [], get_provider_pairings: () => [], list_device_sessions: () => [],
      get_keyed_first_class_catalog: () => [], get_provider_accounts: () => [],
      companion_save_settings: () => write.promise, save_companion_settings: () => write.promise,
      get_coordinator_status: () => ({ enabled: false, has_token: false }),
      get_network_status: () => ({ lan_exposure_enabled: false, port: 1992, tls_active: false, exposed_interfaces: [] }),
    });
    render(<AppSettingsModal onClose={() => {}} />);
    const limit = await screen.findByLabelText('Maximum nodes per task') as HTMLSelectElement;
    await waitFor(() => expect(limit.disabled).toBe(false));
    fireEvent.change(limit, { target: { value: '8' } });
    expect(limit.value).toBe('8');
    await act(async () => write.reject(new Error('disk full')));
    expect(limit.value).toBe('5');
    expect(limit.disabled).toBe(false);
  });
});

describe('circuit editor', () => {
  it('opens on the circuit alone and survives a failed re-read', async () => {
    const circuit = { id: 7, mesh_id: 1, name: 'nightly', description: '', enabled: true, is_preset: false, created_at: '', updated_at: '', graph_json: '{"version":3,"nodes":[],"edges":[]}' };
    const runs = deferred<unknown[]>();
    backend({ get_circuit: () => circuit, list_circuit_runs: () => runs.promise, list_providers: () => [] });
    useUIStore.setState({ activeCircuitEditorId: 7 });
    render(<CircuitEditorOverlay />);
    const canvas = await screen.findByLabelText('Unsaved canvas edit') as HTMLInputElement;
    fireEvent.change(canvas, { target: { value: 'my edit' } });
    await act(async () => runs.reject(new Error('ledger busy')));
    expect(screen.getByRole('alert').textContent).toContain('ledger busy');
    expect(canvas.isConnected && canvas.value).toBe('my edit');
    useUIStore.setState({ activeCircuitEditorId: null });
  });
});

describe('confirm dialog', () => {
  it('says the confirmed action is running and cannot be confirmed twice', () => {
    const confirm = vi.fn();
    render(<ConfirmDialog title="Delete Mesh" message="Sure?" busyLabel="Deleting…" onConfirm={confirm} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Deleting…' }));
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('lazy screens', () => {
  const screenOf = (Component: React.ComponentType) => (
    <Suspense fallback={<p>loading</p>}><Component /></Suspense>
  );

  it('renders a preloaded screen in the same tick, with no fallback', async () => {
    const load = vi.fn().mockResolvedValue({ default: () => <p>ready</p> });
    const { Component, preload } = lazyComponent(load);
    await preload();
    render(screenOf(Component));
    expect(screen.queryByText('loading')).toBeNull();
    expect(screen.getByText('ready')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('forgets a lost preload, so the tap loads the screen again', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ default: () => <p>ready</p> });
    const { Component, preload } = lazyComponent(load);
    await expect(preload()).rejects.toThrow('offline');
    render(screenOf(Component));
    expect(await screen.findByText('ready')).toBeTruthy();
  });
});
