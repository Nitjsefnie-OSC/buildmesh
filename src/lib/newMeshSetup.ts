import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { addToast } from '../stores/toastStore';
import { useUIStore } from '../stores/uiStore';
import type { Mesh } from '../types/generated/Mesh';
import { formatError } from './errorUtils';
import { applyMeshCreateSettings, type MeshCreateSettings } from './meshCreateSettings';
import { startMeshSetup } from './startMeshSetup';
import { rememberMeshSetup } from './wantedMeshSetups';

type NewMesh = Pick<Mesh, 'id' | 'name' | 'path' | 'use_worktree'>;

export async function applyNewMeshSettings(mesh: NewMesh, settings: MeshCreateSettings): Promise<void> {
  const failures = await applyMeshCreateSettings(mesh.id, settings);
  if (failures.length > 0) {
    addToast(
      'New mesh',
      `${mesh.name} was created, but not every setting was applied: ${failures.join('; ')}`,
      'error',
    );
  }
}

export async function startNewMeshSetup(mesh: NewMesh, settings: MeshCreateSettings): Promise<void> {
  if (settings.setupWanted) rememberMeshSetup(mesh.path);
  if (settings.setupProvider === null) return;
  const viewingMesh = () =>
    useUIStore.getState().viewMode === 'mesh' && useMeshStore.getState().selectedMeshId === mesh.id;
  const activeAtStart = useAgentNodeStore.getState().activeNodeId;
  const shouldFocus = () =>
    viewingMesh() && useAgentNodeStore.getState().activeNodeId === activeAtStart;
  const use_worktree = settings.useWorktree === settings.derivedUseWorktree
    ? mesh.use_worktree
    : settings.useWorktree;
  try {
    await startMeshSetup(
      { ...mesh, use_worktree },
      { providerId: settings.setupProvider, shouldFocus },
    );
    if (!viewingMesh()) addToast('Mesh setup', `The setup agent is running in ${mesh.name}.`, 'info');
  } catch (cause) {
    addToast('Mesh setup', `Could not start the setup agent in ${mesh.name}. ${formatError(cause)}`, 'error');
  }
}
