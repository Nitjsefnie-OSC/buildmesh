import { getNodeGitPath } from '../lib/paths';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { agentChangedFilesClient } from './useAgentChangedFiles';
import { gitStatusClient } from './useChangedFiles';
import { invalidateGitSummaryForPath } from './useGitSummary';
import { healthClient } from './useMeshHealth';

export function invalidateWorktreeChanges(gitPath: string): void {
  for (const node of Object.values(useAgentNodeStore.getState().nodesById)) {
    if (getNodeGitPath(node) === gitPath) agentChangedFilesClient.invalidate(node.id);
  }
  agentChangedFilesClient.notifyByPath(gitPath);
  gitStatusClient.invalidate(gitPath);
  gitStatusClient.notifyByPath(gitPath);
  invalidateGitSummaryForPath(gitPath);
  for (const mesh of useMeshStore.getState().meshes) {
    if (mesh.path === gitPath) healthClient.invalidate(mesh.id);
  }
  healthClient.notifyByPath(gitPath);
}
