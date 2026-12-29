import { useRef } from 'react';
import { mergeMenuKey, type MergeRows } from '../../hooks/useMergeRows';
import { MERGE_METHODS } from '../../lib/pullRequests';
import type { GitHubPullRequest } from '../../types/generated/GitHubPullRequest';
import { SplitButtonChevron } from '../shared/SplitButtonChevron';
import { splitButtonAction, splitButtonDivider, splitButtonFrame, splitButtonToggle } from '../shared/splitButtonStyles';
import { MergeMethodMenu } from './MergeMethodMenu';

const icon = { className: 'w-3.5 h-3.5', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

export function PullRequestMergeControl({ pr, rows, disabled, name = `pull request #${pr.number}`, onMerge }: {
  pr: GitHubPullRequest;
  rows: MergeRows;
  disabled: boolean;
  name?: string;
  onMerge: () => void;
}) {
  const menuAnchor = useRef<HTMLButtonElement>(null);
  const method = MERGE_METHODS.find(option => option.value === rows.methodFor(pr))!;
  if (rows.merging === pr.url) return <span role="status" className="px-2 py-1 text-micro text-text-muted">Merging...</span>;
  if (rows.armed?.url === pr.url) {
    return <>
      <button type="button" onClick={onMerge} disabled={disabled} aria-label={`Confirm ${method.confirm} of ${name}`} title={`Confirm ${method.confirm}`}
        className="inline-flex items-center gap-1.5 px-2.5 h-[24px] text-micro font-medium rounded-md bg-accent-green/15 text-status-success-strong hover:bg-accent-green/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
        <svg {...icon} strokeWidth="2.25"><polyline points="20 6 9 17 4 12" /></svg>
        <span>{method.shortLabel}</span>
      </button>
      <button type="button" onClick={rows.disarm} aria-label={`Cancel merge of ${name}`} title="Cancel"
        className="grid h-[24px] w-[24px] place-items-center rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-overlay transition-colors">
        <svg {...icon} strokeWidth="2.25"><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </>;
  }
  const menuOpen = rows.menuFor === pr.url;
  const locked = disabled || rows.merging !== null;
  return <div className={splitButtonFrame(menuOpen)} data-dropdown-for={mergeMenuKey(pr)}>
    <button type="button" onClick={() => rows.arm(pr)} disabled={locked} aria-label={`Merge ${name}`}
      title={disabled ? 'Merge is available once this list has refreshed' : `Merge pull request (${method.label} & delete branch)`} className={splitButtonAction(true)}>
      <svg {...icon} strokeWidth="1.75"><circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><path d="M6 21V9a9 9 0 0 0 9 9" /></svg>
    </button>
    <span className={splitButtonDivider(true)} />
    <button type="button" ref={menuAnchor} onClick={() => rows.toggleMenu(pr)} disabled={locked} aria-haspopup="menu" aria-expanded={menuOpen}
      aria-label={`Choose merge strategy for ${name}`} title="Choose merge strategy" className={splitButtonToggle(menuOpen, true)}>
      <SplitButtonChevron isOpen={menuOpen} />
    </button>
    {menuOpen && <MergeMethodMenu label={`Merge strategy for ${name}`} methods={MERGE_METHODS} anchorRef={menuAnchor}
      dropdownKey={mergeMenuKey(pr)} onClose={rows.closeMenu} onSelect={selected => rows.arm(pr, selected)} />}
  </div>;
}
