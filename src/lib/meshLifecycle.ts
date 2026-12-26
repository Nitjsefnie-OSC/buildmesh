import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { useUIStore } from '../stores/uiStore';
import { addToast } from '../stores/toastStore';
import { SCOPE_NOTICE_PROVIDER, meshDeletedScopeNotice } from './scopeNotices';

export async function deleteMeshWithCleanup(meshId: number): Promise<void> {
  const agentsBefore = useAgentNodeStore.getState();
  const doomedNodeIds: number[] = [];
  for (const nodeId of agentsBefore.nodeIds) {
    const node = agentsBefore.nodesById[nodeId];
    if (node && node.mesh_id === meshId) doomedNodeIds.push(nodeId);
  }
  const doomedMeshName = useMeshStore.getState().meshesById.get(meshId)?.name ?? `Mesh #${meshId}`;

  await useMeshStore.getState().deleteMesh(meshId);

  // The backend deleted the mesh's agents with it, so take them off screen now
  // and let the re-read confirm it.
  for (const nodeId of doomedNodeIds) useAgentNodeStore.getState().removeAgentNode(nodeId);

  const meshAfter = useMeshStore.getState();
  if (meshAfter.selectedMeshId === meshId) {
    useUIStore.getState().setViewMode('all');
    addToast(SCOPE_NOTICE_PROVIDER, meshDeletedScopeNotice(doomedMeshName), 'info');
  }

  void useAgentNodeStore.getState().fetchAgentNodes();
}
