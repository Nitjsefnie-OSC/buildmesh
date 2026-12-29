import type { GitHubPullRequest } from '../types/generated/GitHubPullRequest';

export const MERGE_METHODS = [
  { value: 'squash', label: 'Squash and merge', shortLabel: 'Squash', confirm: 'squash merge' },
  { value: 'merge', label: 'Create a merge commit', shortLabel: 'Merge commit', confirm: 'merge commit' },
  { value: 'rebase', label: 'Rebase and merge', shortLabel: 'Rebase', confirm: 'rebase merge' },
] as const;

export type MergeMethod = (typeof MERGE_METHODS)[number]['value'];

export type MergeStatus =
  | { kind: 'checking' }
  | { kind: 'mergeable' }
  | { kind: 'blocked'; label: string }
  | { kind: 'unknown' };

const BLOCKED_WORDING: Record<string, string> = {
  dirty: 'Conflicts',
  blocked: 'Blocked',
  behind: 'Behind',
  unstable: 'Unstable',
};
const CLEAN_STATES = new Set(['clean', 'has_hooks', 'unstable']);

export const MAX_MERGEABILITY_READS = 3;
export const mergeabilityDelay = (attempt: number) => 1500 * (attempt + 1);

export function deriveMergeStatus(pr: GitHubPullRequest, pollExhausted: boolean): MergeStatus {
  if (pr.draft) return { kind: 'blocked', label: 'Draft' };
  const state = pr.mergeable_state ?? 'unknown';
  const mergeable = pr.mergeable ?? null;
  if (mergeable === null) return { kind: pollExhausted ? 'unknown' : 'checking' };
  if (!mergeable || state === 'blocked' || state === 'behind' || state === 'dirty') {
    return { kind: 'blocked', label: BLOCKED_WORDING[state] ?? 'Conflicts' };
  }
  return { kind: 'mergeable' };
}

export const isMergeabilityPending = (pr: GitHubPullRequest) => !pr.draft && (pr.mergeable ?? null) === null;

export function checksCaution(pr: GitHubPullRequest): string | null {
  switch (pr.checks_state) {
    case 'failure':
    case 'error': return 'Checks failed';
    case 'pending':
    case 'expected': return 'Checks running';
    default: return null;
  }
}

function reviewCaution(pr: GitHubPullRequest): string | null {
  if (pr.review_decision === 'changes_requested') return 'Changes requested';
  return pr.review_decision === 'review_required' ? 'Review required' : null;
}

export function isReadyToMerge(pr: GitHubPullRequest): boolean {
  return pr.state === 'open' && !pr.draft && pr.mergeable === true && CLEAN_STATES.has(pr.mergeable_state)
    && checksCaution(pr) === null && reviewCaution(pr) === null;
}

export function pullRequestState(pr: GitHubPullRequest, pollExhausted: boolean): string {
  if (isReadyToMerge(pr)) return 'Ready to merge';
  const status = deriveMergeStatus(pr, pollExhausted);
  const caution = [checksCaution(pr), reviewCaution(pr)].filter(Boolean).join(', ');
  if (status.kind === 'blocked' && (status.label !== 'Blocked' || caution === '')) return status.label;
  if (caution !== '') return caution;
  return status.kind === 'checking' ? 'Checking…' : 'Mergeability unknown';
}
