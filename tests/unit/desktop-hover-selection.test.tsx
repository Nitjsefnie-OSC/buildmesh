import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { AccountCard } from '../../src/components/AppSettings/AccountCard';
import { SegmentedRadio } from '../../src/components/AppSettings/SegmentedRadio';
import { ChatRoster, type ChatView } from '../../src/components/Mesh/chat/ChatRoster';
import { ViewSelector } from '../../src/components/TitleBar/ViewSelector';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { makeAgentNode } from './helpers/makeAgentNode';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { Mesh } from '../../src/types/generated/Mesh';

const SURFACE_HOVER = 'hover:bg-bg-card-hover';
const SELECTION = 'bg-bg-selection';

const SECONDARY_BUTTON_FILES = [
  'ConfirmDialog/ConfirmDialog.tsx',
  'WorktreeCloseDialog/WorktreeCloseDialog.tsx',
  'UpdatePrompt/UpdatePrompt.tsx',
  'BlockedCleanupDialog/BlockedCleanupDialog.tsx',
  'ExitConfirmationModal/ExitConfirmationModal.tsx',
  'shared/Modal.tsx',
  'Circuits/CircuitFlowEditor.tsx',
  'AppSettings/RemoteAccessPane.tsx',
  'AppSettings/AccountCard.tsx',
  'AppSettings/DataRecoverySection.tsx',
];

const QUIET_CONTROL_FILES = [
  'AppSettings/SegmentedRadio.tsx',
  'RemoteAccess/RemoteAccessModal.tsx',
  'TitleBar/HeaderPillButton.tsx',
  'TitleBar/NotificationButton.tsx',
  'TitleBar/ViewSelector.tsx',
  'TitleBar/ScopeIndicator.tsx',
  'Probe/AgentChangedFilesList.tsx',
  'Probe/ProbeRow.tsx',
  'AgentNodeView/PrPill.tsx',
  'Sidebar/Sidebar.tsx',
  'Sidebar/MeshItem.tsx',
  'Mesh/chat/ChatRoster.tsx',
];

const source = (file: string) => readFileSync(join(__dirname, '../../src/components', file), 'utf8');

function classLists(file: string): string[][] {
  return [...source(file).matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)]
    .map(match => (match[1] ?? match[2] ?? match[3]).split(/[\s'"${}]+/).filter(Boolean));
}

function buttonClassLists(file: string): string[][] {
  const text = source(file);
  return [...text.matchAll(/<(?:button|a)\s[\s\S]*?className=(?:"([^"]*)"|\{`([^`]*)`\}|\{(\w+)\})/g)]
    .map(([, plain, template, constant]) => plain ?? template
      ?? new RegExp(`const ${constant} =\\s*'([^']*)'`).exec(text)?.[1] ?? '')
    .map(classes => classes.split(/\s+/).filter(Boolean));
}

function isSecondaryButton(classes: string[]): boolean {
  const has = (pattern: RegExp) => classes.some(name => pattern.test(name));
  return has(/^px-/) && has(/^rounded-md$/) && has(/^text-text-(primary|secondary)$/)
    && has(/^(border-border-(subtle|strong)|bg-bg-card)$/);
}

const isWeakHover = (name: string) =>
  /^(hover|focus-within):bg-(border-subtle|bg-base|bg-card(-hover)?\/\d+|bg-card)$/.test(name);

const STATIC_STATES: [string, string, string[], string[]][] = [
  ['an inactive Remote Access tab', 'RemoteAccess/RemoteAccessModal.tsx', ['text-text-muted', 'hover:text-text-primary'], [SURFACE_HOVER]],
  ['a title-bar pill', 'TitleBar/HeaderPillButton.tsx', ['text-text-secondary', 'hover:text-text-primary'], [SURFACE_HOVER]],
  ['the Notifications button', 'TitleBar/NotificationButton.tsx', ['text-text-secondary', 'hover:text-text-primary'], [SURFACE_HOVER]],
  ['a sidebar footer button', 'Sidebar/Sidebar.tsx', ['flex-1', 'text-text-secondary', 'hover:text-text-primary'], [SURFACE_HOVER]],
  ['a Probe row', 'Probe/ProbeRow.tsx', ['relative', 'flex-col', 'rounded-md'], [SURFACE_HOVER, 'focus-within:bg-bg-card-hover']],
  ['a pull request menu action', 'AgentNodeView/PrPill.tsx', ['w-full', 'text-text-primary'], [SURFACE_HOVER, 'hover:text-accent-cyan-strong']],
  ['the pull request menu Cancel', 'AgentNodeView/PrPill.tsx', ['w-full', 'text-text-muted', 'hover:text-text-secondary'], [SURFACE_HOVER]],
  ['the Merge glyph', 'Probe/GitPullRequestsTab.tsx', ['rounded-l-md', 'bg-accent-cyan/10'], ['text-accent-cyan-strong']],
  ['the merge strategy arrow', 'Probe/GitPullRequestsTab.tsx', ['rounded-r-md', 'bg-accent-cyan/10'], ['text-accent-cyan-strong/80', 'hover:text-accent-cyan-strong']],
  ['the View changes glyph', 'Probe/GitPullRequestsTab.tsx', ['text-text-secondary', 'hover:bg-accent-cyan/10'], ['hover:text-accent-cyan-strong']],
  ['the prompt actions button', 'Prompts/PromptActions.tsx', ['min-h-7', 'disabled:opacity-40'],
    ['hover:bg-bg-overlay', 'hover:text-text-primary', 'disabled:hover:bg-transparent', 'disabled:hover:text-text-secondary']],
  ['a prompt library button', 'Prompts/PromptLibrary.tsx', ['min-h-6', 'disabled:opacity-40'],
    [SURFACE_HOVER, 'hover:text-text-primary', 'disabled:hover:bg-transparent', 'disabled:hover:text-text-secondary']],
  ['Customise for this launch', 'Prompts/PromptLibrary.tsx', ['mb-1', 'buttonClass'], ['group-hover/row:hover:bg-bg-overlay']],
  ['the health badge of a selected mesh', 'Sidebar/MeshItem.tsx', ['bg-status-warning/15'], ['isSelected', 'text-status-warning-strong']],
];

const classesOf = (element: Element) => (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);

function rowClasses(control: Element): string[] {
  return [control, control.closest('li')].flatMap(element => (element ? classesOf(element) : []));
}

const hoverFills = (classes: string[]) => classes.filter(name => name.startsWith('hover:bg-'));

function expectRowStates(selected: Element, unselected: Element) {
  expect(rowClasses(selected)).toContain(SELECTION);
  expect(hoverFills(rowClasses(selected))).toEqual([]);
  expect(rowClasses(unselected)).not.toContain(SELECTION);
  expect(hoverFills(rowClasses(unselected))).toEqual([SURFACE_HOVER]);
}

afterEach(cleanup);

describe('secondary and cancel buttons', () => {
  it.each(SECONDARY_BUTTON_FILES)('raise the surface fill and primary text on hover in %s', file => {
    const buttons = buttonClassLists(file).filter(isSecondaryButton);
    expect(buttons.length).toBeGreaterThan(0);
    for (const classes of buttons) {
      expect(classes, classes.join(' ')).toContain(SURFACE_HOVER);
      expect(classes.some(name => name === 'text-text-primary' || name === 'hover:text-text-primary'), classes.join(' ')).toBe(true);
      if (classes.includes('disabled:opacity-50')) {
        expect(classes.some(name => name.startsWith('disabled:hover:bg-')), classes.join(' ')).toBe(true);
      }
    }
  });
});

describe('hover fills', () => {
  it.each([...SECONDARY_BUTTON_FILES, ...QUIET_CONTROL_FILES])('are not weak in %s', file => {
    expect(source(file).split(/[\s"'`]+/).filter(isWeakHover)).toEqual([]);
  });

  it.each(STATIC_STATES)('%s has its documented state', (_name, file, identifiedBy, required) => {
    const matches = classLists(file).filter(classes => identifiedBy.every(name => classes.includes(name)));
    expect(matches).not.toEqual([]);
    for (const classes of matches) expect(classes).toEqual(expect.arrayContaining(required));
  });
});

describe('selected rows keep the selection fill and take no hover fill', () => {
  it('in a segmented radio', () => {
    render(<SegmentedRadio id="density" name="density" label="Density" value="b" onChange={vi.fn()}
      options={[{ value: 'a', label: 'A', testId: 'a' }, { value: 'b', label: 'B', testId: 'b' }]} />);
    const option = (testId: string) => screen.getByTestId(testId).closest('label')!;
    expectRowStates(option('b'), option('a'));
    expect(classesOf(option('a'))).toContain('hover:text-text-primary');
  });

  it('and a disabled segmented radio offers no hover at all', () => {
    render(<SegmentedRadio id="density" name="density" label="Density" value="b" onChange={vi.fn()} disabled
      options={[{ value: 'a', label: 'A', testId: 'a' }, { value: 'b', label: 'B', testId: 'b' }]} />);
    const option = screen.getByTestId('a').closest('label')!;
    expect(classesOf(option).filter(name => name.startsWith('hover:'))).toEqual([]);
  });

  describe('in the View menu', () => {
    const mesh = (id: number): Mesh => ({
      id, name: `demo-${id}`, path: `/repo/${id}`, branch: 'main', position: id,
      color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
      github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
    });

    beforeEach(() => {
      const meshes = [mesh(1), mesh(2)];
      useMeshStore.setState({
        meshes, meshesById: new Map(meshes.map(item => [item.id, item])), selectedMeshId: 1, loading: false, error: null,
      });
      useAgentNodeStore.setState({ activeNodeId: null });
      seedAgentNodes([]);
      useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh', openScopePickerRequest: 0 });
      render(<ViewSelector />);
      fireEvent.click(screen.getByTestId('view-selector'));
    });

    it('for the View Mode', () => {
      const views = within(screen.getByRole('group', { name: 'View' }));
      expectRowStates(views.getByRole('button', { pressed: true }), views.getAllByRole('button', { pressed: false })[0]);
    });

    it('for the Mesh', () => {
      expectRowStates(screen.getByTestId('scope-picker-mesh-1'), screen.getByTestId('scope-picker-mesh-2'));
    });
  });

  it('in the Mesh Channel roster', () => {
    const roster = (view: ChatView) => (
      <ChatRoster members={[makeAgentNode({ id: 1, mesh_id: 1, position: 0 }), makeAgentNode({ id: 2, mesh_id: 1, position: 1 })]}
        messages={[]} openPrs={{}} view={view} onSelect={vi.fn()} companionLine="Ready" companionBusy={false}
        now={0} readAt={undefined} memberReadAt={undefined} />
    );
    const row = (name: string) => screen.getByRole('button', { name: `Conversation with ${name}` });
    const { rerender } = render(roster({ kind: 'node', nodeId: 1 }));
    expectRowStates(row('agent-1'), row('agent-2'));
    expectRowStates(row('agent-1'), row('Companion'));
    rerender(roster({ kind: 'companion' }));
    expectRowStates(row('Companion'), row('agent-1'));
  });
});

describe('the account expander', () => {
  it('fills behind the name and lifts the chevron on hover', () => {
    render(<AccountCard onSave={vi.fn()} account={{
      id: 'minimax', name: 'MiniMax', enabled: true, billing_mode: 'plan', claude_compatible: true, api_key: null,
    }} />);
    const expander = screen.getByRole('button', { name: 'MiniMax' });
    expect(hoverFills(classesOf(expander))).toEqual([SURFACE_HOVER]);
    expect(classesOf(expander.querySelector('svg')!)).toContain('group-hover:text-text-primary');
    expect(classesOf(expander)).toContain('focus-visible:outline-accent-cyan');
  });
});

describe('the Data & Diagnostics pane', () => {
  const pane = 'AppSettings/DataRecoverySection.tsx';

  it('has one accent-filled action', () => {
    expect(classLists(pane).filter(classes => classes.includes('bg-accent-cyan/80'))).toHaveLength(1);
  });

  it('takes the heading style of the shared Settings section', () => {
    const heading = (file: string) => /<h3 className="([^"]+)"/.exec(source(file))?.[1];
    expect(heading(pane)).toBe(heading('AppSettings/SettingsRow.tsx'));
  });
});
