import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';

import { AccountCard } from '../../src/components/AppSettings/AccountCard';
import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { SegmentedRadio } from '../../src/components/AppSettings/SegmentedRadio';
import { ChatRoster, type ChatView } from '../../src/components/Mesh/chat/ChatRoster';
import { HeaderPillButton } from '../../src/components/TitleBar/HeaderPillButton';
import { ViewSelector } from '../../src/components/TitleBar/ViewSelector';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { classesOf, expectSurfaceHover, hoverFills, SURFACE_HOVER } from './helpers/hoverStates';
import { makeAgentNode } from './helpers/makeAgentNode';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { Mesh } from '../../src/types/generated/Mesh';

const SELECTION = 'bg-bg-selection';

function rowClasses(control: Element): string[] {
  return [control, control.closest('li')].flatMap(element => (element ? classesOf(element) : []));
}

const rowHoverFills = (control: Element) => rowClasses(control).filter(name => name.startsWith('hover:bg-'));

function expectRowStates(selected: Element, unselected: Element) {
  expect(rowClasses(selected)).toContain(SELECTION);
  expect(rowHoverFills(selected)).toEqual([]);
  expect(rowClasses(unselected)).not.toContain(SELECTION);
  expect(rowHoverFills(unselected)).toEqual([SURFACE_HOVER]);
}

afterEach(cleanup);

describe('a title-bar pill', () => {
  it('fills on hover unless it is open', () => {
    const pill = (active: boolean) => <HeaderPillButton icon={null} label="Usage" title="Usage" onClick={vi.fn()} active={active} />;
    const { rerender } = render(pill(false));
    expectSurfaceHover(screen.getByRole('button', { name: 'Usage' }));
    rerender(pill(true));
    expect(hoverFills(screen.getByRole('button', { name: 'Usage' }))).toEqual([]);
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

  it('in the list of Settings sections', () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      switch (command) {
        case 'get_app_preferences': return { default_provider: null, provider_pairings: [] };
        case 'get_coordinator_status': return { enabled: false, has_token: false };
        case 'get_network_status': return { lan_exposure_enabled: false, exposed_interfaces: [] };
        default: return [];
      }
    });
    render(<AppSettingsModal onClose={vi.fn()} />);
    const section = (name: string) => screen.getByRole('tab', { name });
    expectRowStates(section('General'), section('Providers'));
    fireEvent.click(section('Providers'));
    expectRowStates(section('Providers'), section('General'));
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
    expect(hoverFills(expander)).toEqual([SURFACE_HOVER]);
    expect(classesOf(expander.querySelector('svg')!)).toContain('group-hover:text-text-primary');
    expect(classesOf(expander)).toContain('focus-visible:outline-accent-cyan');
  });
});
