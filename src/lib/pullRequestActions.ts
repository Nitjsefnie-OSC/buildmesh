import { refreshOpenPrByPath } from '../hooks/useOpenPr';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { markPullMerged } from '../stores/openPullsStore';
import type { AgentNode } from '../types/generated/AgentNode';
import type { GitHubPullRequest } from '../types/generated/GitHubPullRequest';
import { getNodeGitPath } from './paths';
import type { MergeMethod } from './pullRequests';
import { createPrNode, mergePr } from './tauri/github';

export function nodesOnPullRequest(pr: GitHubPullRequest, meshIds: readonly number[], nodes: readonly AgentNode[]): AgentNode[] {
  const owner = pr.url.match(/github\.com\/([^/]+)/)?.[1];
  if (!pr.head_ref || (pr.head_repo_owner && owner && pr.head_repo_owner.toLowerCase() !== owner.toLowerCase())) return [];
  return nodes.filter(node => node.status !== 'archived' && meshIds.includes(node.mesh_id)
    && (node.branch === pr.head_ref || (node.use_worktree !== false && node.worktree_name === pr.head_ref)));
}

export async function mergePullRequest(pr: GitHubPullRequest, meshIds: readonly number[], method: MergeMethod, expectedHead: string): Promise<void> {
  await mergePr(pr.url, method, expectedHead);
  markPullMerged(pr.url, meshIds);
  for (const node of nodesOnPullRequest(pr, meshIds, useAgentNodeStore.getState().getAgentNodes())) {
    refreshOpenPrByPath(getNodeGitPath(node));
  }
}

export async function spawnOnPullRequest(meshId: number, pr: GitHubPullRequest, provider: string, configurationId?: string, loginId?: string): Promise<void> {
  await createPrNode(meshId, pr.number, pr.title, pr.head_ref, pr.head_sha, provider, pr.head_repo_owner, pr.head_repo_clone_url,
    configurationId, undefined, loginId);
}
