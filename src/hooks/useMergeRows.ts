import { useCallback, useState } from 'react';
import { dropdownId } from '../lib/dropdownId';
import { formatError } from '../lib/errorUtils';
import { mergePullRequest } from '../lib/pullRequestActions';
import type { MergeMethod } from '../lib/pullRequests';
import type { GitHubPullRequest } from '../types/generated/GitHubPullRequest';
import { useClickOutside } from './useClickOutside';

export interface MergeRows {
  armed: { url: string; head: string } | null;
  merging: string | null;
  menuFor: string | null;
  errorFor: (pr: GitHubPullRequest) => string | undefined;
  methodFor: (pr: GitHubPullRequest) => MergeMethod;
  arm: (pr: GitHubPullRequest, method?: MergeMethod) => void;
  disarm: () => void;
  toggleMenu: (pr: GitHubPullRequest) => void;
  closeMenu: () => void;
  merge: (pr: GitHubPullRequest, meshIds: readonly number[]) => Promise<boolean>;
  reset: () => void;
}

export const mergeMenuKey = (pr: GitHubPullRequest) => dropdownId('pr-method', pr.url);

export function useMergeRows(): MergeRows {
  const [armed, setArmed] = useState<MergeRows['armed']>(null);
  const [merging, setMerging] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [methods, setMethods] = useState<Record<string, MergeMethod>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const closeMenu = useCallback(() => setMenuFor(null), []);
  const disarm = useCallback(() => setArmed(null), []);
  const reset = useCallback(() => {
    setArmed(null);
    setErrors({});
  }, []);
  useClickOutside<string>(menuFor === null ? null : dropdownId('pr-method', menuFor), closeMenu);

  const methodFor = (pr: GitHubPullRequest) => methods[pr.url] ?? 'squash';
  return {
    armed, merging, menuFor, closeMenu, disarm, reset, methodFor,
    errorFor: pr => errors[pr.url],
    arm: (pr, method) => {
      if (method) setMethods(previous => ({ ...previous, [pr.url]: method }));
      setMenuFor(null);
      setArmed({ url: pr.url, head: pr.head_sha });
    },
    toggleMenu: pr => setMenuFor(menuFor === pr.url ? null : pr.url),
    merge: async (pr, meshIds) => {
      if (armed?.url !== pr.url) return false;
      setMerging(pr.url);
      setArmed(null);
      setErrors(previous => Object.fromEntries(Object.entries(previous).filter(([url]) => url !== pr.url)));
      try {
        await mergePullRequest(pr, meshIds, methodFor(pr), armed.head);
        return true;
      } catch (error) {
        console.error('Failed to merge PR:', error);
        setErrors(previous => ({ ...previous, [pr.url]: formatError(error) }));
        return false;
      } finally {
        setMerging(null);
      }
    },
  };
}
