import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  applyMeshCreateSettings,
  DEFAULT_MESH_CREATE_SETTINGS,
  setupAgentOption,
  type MeshCreateSettings,
} from '../../src/lib/meshCreateSettings';
import type { ProviderInfo } from '../../src/types/generated/ProviderInfo';

const mockInvoke = invoke as ReturnType<typeof vi.fn>;

function settings(overrides: Partial<MeshCreateSettings> = {}): MeshCreateSettings {
  return { ...DEFAULT_MESH_CREATE_SETTINGS, ...overrides };
}

function commands(): string[] {
  return mockInvoke.mock.calls.map(([cmd]) => cmd as string);
}

describe('applyMeshCreateSettings', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async () => null);
  });

  it('writes nothing when every choice matches what creation decided', async () => {
    const outcome = await applyMeshCreateSettings(9, settings());

    expect(outcome).toEqual([]);
    expect(commands()).toEqual([]);
  });

  it('writes the worktree flag and the warm pool together when the choice differs', async () => {
    await applyMeshCreateSettings(9, settings({ useWorktree: false, derivedUseWorktree: true }));

    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_use_worktree', {
      meshId: 9,
      useWorktree: false,
    });
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_pool_size', {
      meshId: 9,
      poolSize: 0,
    });
  });

  it('turns the warm pool back on when worktrees are chosen over creation\'s answer', async () => {
    await applyMeshCreateSettings(9, settings({ useWorktree: true, derivedUseWorktree: false }));

    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_use_worktree', {
      meshId: 9,
      useWorktree: true,
    });
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_pool_size', {
      meshId: 9,
      poolSize: 1,
    });
  });

  it('writes the worktree mode only when it is not the default', async () => {
    await applyMeshCreateSettings(9, settings({ worktreeMode: 'branched' }));
    expect(commands()).toEqual([]);

    mockInvoke.mockClear();
    await applyMeshCreateSettings(9, settings({ worktreeMode: 'detached' }));
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_column', {
      meshId: 9,
      column: 'worktree_mode',
      value: 'detached',
    });
  });

  it('leaves a fresh starting point alone so the resolved base ref survives', async () => {
    await applyMeshCreateSettings(9, settings({ baseRef: 'fresh' }));
    expect(commands()).toEqual([]);

    mockInvoke.mockClear();
    await applyMeshCreateSettings(9, settings({ baseRef: 'head' }));
    expect(mockInvoke).toHaveBeenCalledWith('update_worktree_base_ref', {
      meshId: 9,
      baseRef: 'head',
    });
  });

  it('ignores the worktree mode and starting point when worktrees are off', async () => {
    const outcome = await applyMeshCreateSettings(
      9,
      settings({
        useWorktree: false,
        derivedUseWorktree: true,
        worktreeMode: 'detached',
        baseRef: 'head',
        defaultProvider: 'codex',
      }),
    );

    expect(outcome).toEqual([]);
    expect(commands()).not.toContain('update_worktree_base_ref');
    expect(
      mockInvoke.mock.calls.filter(
        ([cmd, args]) =>
          cmd === 'update_mesh_column' && (args as { column?: string }).column === 'worktree_mode',
      ),
    ).toHaveLength(0);
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_column', {
      meshId: 9,
      column: 'default_provider',
      value: 'codex',
    });
  });
  it('writes the default provider only when one was chosen', async () => {
    await applyMeshCreateSettings(9, settings({ defaultProvider: '' }));
    expect(commands()).toEqual([]);

    mockInvoke.mockClear();
    await applyMeshCreateSettings(9, settings({ defaultProvider: 'codex' }));
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_column', {
      meshId: 9,
      column: 'default_provider',
      value: 'codex',
    });
  });

  it('attempts every setting even when one fails, and reports each failure', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'update_mesh_use_worktree') throw new Error('database is locked');
      return null;
    });

    const outcome = await applyMeshCreateSettings(
      9,
      settings({
        useWorktree: true,
        derivedUseWorktree: false,
        worktreeMode: 'detached',
        baseRef: 'head',
        defaultProvider: 'codex',
      }),
    );

    expect(commands()).toContain('update_mesh_pool_size');
    expect(commands()).toContain('update_mesh_column');
    expect(commands()).toContain('update_worktree_base_ref');
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toMatch(/Isolated worktrees/);
    expect(outcome[0]).toMatch(/database is locked/);
  });

});

describe('setupAgentOption', () => {
  const row = (id: string, acceptsPrompt: boolean, extra: Partial<ProviderInfo> = {}) =>
    ({ id, label: id, harness_id: id, capabilities: { accepts_initial_prompt: acceptsPrompt }, ...extra }) as ProviderInfo;

  it('uses the preferred agent when it can take a prompt', () => {
    expect(setupAgentOption([row('claude', true), row('codex', true)], 'codex')?.id).toBe('codex');
  });

  it('falls back to an installed agent when the preferred one is missing or cannot take a prompt', () => {
    const rows = [row('terminal', false), row('codex', true)];
    expect(setupAgentOption(rows, 'claude')?.id).toBe('codex');
    expect(setupAgentOption(rows, 'terminal')?.id).toBe('codex');
  });

  it('finds none when only a terminal or an unavailable agent is listed', () => {
    expect(setupAgentOption([row('terminal', false), row('codex', true, { unavailable_reason: 'gone' })], 'codex')).toBeNull();
  });
});
