import type { Mesh } from '../types/generated/Mesh';
import type { AgentNode } from '../types/generated/AgentNode';
import { BUILT_IN_PROMPTS, MESH_SETUP_PROMPT_ID } from './promptLibrary';
import { armMeshSetupNode } from './tauri/mesh';
import { getDefaultProvider } from './tauri/provider';
import { focusNode } from './navigation';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { forgetMeshSetup } from './wantedMeshSetups';

export interface MeshSetupLaunch {
  providerId?: string;
  configurationId?: string;
  loginId?: string;
  shouldFocus?: () => boolean;
}

const startingMeshes = new Set<number>();

export function meshSetupPromptBody(): string {
  const prompt = BUILT_IN_PROMPTS.find(item => item.id === MESH_SETUP_PROMPT_ID);
  if (!prompt) throw new Error('The Mesh setup prompt is missing from the built-in library.');
  return prompt.body;
}

async function launchMeshSetup(
  mesh: Pick<Mesh, 'id' | 'name' | 'path' | 'use_worktree'>,
  launch: MeshSetupLaunch = {},
): Promise<AgentNode> {
  const body = meshSetupPromptBody();
  const providerId = launch.providerId ?? await getDefaultProvider(mesh.id);
  const store = useAgentNodeStore.getState();
  const node = await store.createAgentNode(mesh.id, mesh.name, mesh.path, 'main', providerId,
    mesh.use_worktree, launch.configurationId, body, launch.loginId);
  try {
    await armMeshSetupNode(node.id);
  } catch (cause) {
    await store.deleteAgentNode(node.id).catch(() => undefined);
    throw cause;
  }
  if (launch.shouldFocus?.() ?? true) focusNode(node.id, { view: 'mesh', scope: 'node' });
  await store.spawnAgent(node.id, node.provider, { prefill: body });
  return node;
}

export async function startMeshSetup(
  mesh: Pick<Mesh, 'id' | 'name' | 'path' | 'use_worktree'>,
  launch: MeshSetupLaunch = {},
): Promise<AgentNode> {
  if (startingMeshes.has(mesh.id)) {
    throw new Error(`The setup agent is already starting in ${mesh.name}.`);
  }
  startingMeshes.add(mesh.id);
  try {
    const node = await launchMeshSetup(mesh, launch);
    forgetMeshSetup(mesh.path);
    return node;
  } finally {
    startingMeshes.delete(mesh.id);
  }
}
