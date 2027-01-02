import { formatError } from './errorUtils';
import type { ProviderInfo } from '../types/generated/ProviderInfo';
import { DEFAULT_WORKTREE_MODE } from '../types/generated/WorktreeModeDefaults';
import {
  updateMeshColumn,
  updateMeshPoolSize,
  updateMeshUseWorktree,
  updateWorktreeBaseRef,
} from './tauri/mesh';

export type MeshCreateWorktreeMode = 'branched' | 'detached';

export type MeshCreateBaseRef = 'fresh' | 'head';

export interface MeshCreateSettings {
  useWorktree: boolean;
  derivedUseWorktree: boolean;
  worktreeMode: MeshCreateWorktreeMode;
  baseRef: MeshCreateBaseRef;
  defaultProvider: string;
  setupProvider: string | null;
  setupWanted: boolean;
}

export function setupAgentOption<T extends Pick<ProviderInfo, 'id' | 'harness_id'> & Partial<Pick<ProviderInfo, 'capabilities' | 'unavailable_reason'>>>(
  providers: readonly T[],
  preferred: string,
): T | null {
  const capable = providers.filter(
    option =>
      !option.unavailable_reason &&
      (option.capabilities?.accepts_initial_prompt ?? option.harness_id !== 'terminal'),
  );
  return capable.find(option => option.id === preferred) ?? capable[0] ?? null;
}

export const DEFAULT_MESH_CREATE_SETTINGS: MeshCreateSettings = {
  useWorktree: true,
  derivedUseWorktree: true,
  worktreeMode: DEFAULT_WORKTREE_MODE,
  baseRef: 'fresh',
  defaultProvider: '',
  setupProvider: null,
  setupWanted: false,
};

export async function applyMeshCreateSettings(
  meshId: number,
  settings: MeshCreateSettings,
): Promise<string[]> {
  const failures: string[] = [];
  const attempt = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      failures.push(`${label}: ${formatError(error)}`);
    }
  };

  if (settings.useWorktree !== settings.derivedUseWorktree) {
    await attempt('Isolated worktrees', () =>
      updateMeshUseWorktree(meshId, settings.useWorktree),
    );
    await attempt('Warm worktree pool', () =>
      updateMeshPoolSize(meshId, settings.useWorktree ? 1 : 0),
    );
  }
  if (settings.useWorktree) {
    if (settings.worktreeMode !== DEFAULT_WORKTREE_MODE) {
      await attempt('Worktree mode', () =>
        updateMeshColumn(meshId, 'worktree_mode', settings.worktreeMode),
      );
    }
    if (settings.baseRef === 'head') {
      await attempt('Starting point', () => updateWorktreeBaseRef(meshId, 'head'));
    }
  }
  if (settings.defaultProvider !== '') {
    await attempt('Default provider', () =>
      updateMeshColumn(meshId, 'default_provider', settings.defaultProvider),
    );
  }

  return failures;
}
