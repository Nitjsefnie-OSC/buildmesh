import type { OpenPrRemoteState } from '../types/generated/OpenPrRemoteState';

export const NO_GITHUB_REMOTE_LABEL = 'No GitHub remote';
export const NO_GITHUB_REMOTE_ISSUES_HINT = 'Issues need a repository whose origin remote is on GitHub.';
export const NO_GITHUB_REMOTE_PULLS_HINT = 'Pull requests need a repository whose origin remote is on GitHub.';

export function hasNoGitHubRemote(state: OpenPrRemoteState | undefined): boolean {
  return state === 'missing' || state === 'non_github';
}
