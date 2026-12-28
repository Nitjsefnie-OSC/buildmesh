import type { ReactElement } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AccountOrderList } from '../../src/components/AppSettings/AccountOrderList';
import { HarnessConfigList } from '../../src/components/AppSettings/HarnessConfigList';
import { HarnessOrderList } from '../../src/components/AppSettings/HarnessOrderList';
import { LaunchConfigurations } from '../../src/components/Providers/LaunchConfigurations';
import { Modal } from '../../src/components/shared/Modal';
import type { ProviderAccount, ProviderInfo, ProviderPairing } from '../../src/lib/tauri';
import { Sheet } from '../../src/mobile/ui';

const provider = (id: string, label: string): ProviderInfo => ({
  id, label, color: '#fff', icon: id, resumable: false,
  harness_id: id, provider_id: null, is_proxied: false, group_key: id,
});

const account = (id: string, name: string): ProviderAccount => ({
  id, name, enabled: true, billing_mode: 'pay_as_you_go', claude_compatible: true, api_key: null,
});

const pairing = (provider_id: string): ProviderPairing => ({
  harness_id: 'claude', provider_id, surface: 'anthropic', base_url: 'https://api.example.com/anthropic',
  model_tiers: { default: null, small_fast: null, sonnet: null, opus: null, fable: null, haiku: null },
});

const accounts = [account('minimax', 'MiniMax'), account('kimi', 'Kimi')];

const harnessOrder = (onReorder: () => void) => (
  <HarnessOrderList providers={[provider('claude', 'Claude Code'), provider('codex', 'Codex')]} onReorder={onReorder} />
);

const accountOrder = (onReorder: () => void) => (
  <AccountOrderList
    accounts={accounts}
    keysInPreferences={new Set()}
    onReorder={onReorder}
    onSave={vi.fn()}
    onRemove={vi.fn()}
    onDirtyChange={vi.fn()}
  />
);

const pairingOrder = (onReorder: () => void) => (
  <HarnessConfigList
    harnesses={[{ id: 'claude', label: 'Claude Code' }]}
    compatibleByHarness={{ claude: accounts }}
    pairings={[pairing('minimax'), pairing('kimi')]}
    storedKeys={new Set(['claude:minimax', 'claude:kimi'])}
    accounts={accounts}
    onAttach={vi.fn()}
    onDetach={vi.fn()}
    onReorderProxied={onReorder}
  />
);

const configurationOrder = (onReorder: () => void) => (
  <LaunchConfigurations
    api={{
      list: async () => ['Fast', 'Deep'].map((name) => ({
        id: name, name, spawn_option_id: 'agy', harness_id: 'agy', model: null, effort: null, extra_args: null,
      })),
      targets: async () => [],
      save: vi.fn(),
      remove: vi.fn(),
      reorder: async () => onReorder(),
    }}
    onChanged={vi.fn()}
  />
);

const inModal = (list: ReactElement, onClose: () => void) => <Modal ariaLabel="Settings" onClose={onClose}>{list}</Modal>;
const inSheet = (list: ReactElement, onClose: () => void) => <Sheet label="New Agent Node" onClose={onClose}>{list}</Sheet>;

describe('Escape while an entry is moved with the keyboard (issue #3494)', () => {
  it.each([
    ['harnesses in Settings', harnessOrder, inModal],
    ['accounts in Settings', accountOrder, inModal],
    ['proxied providers in Settings', pairingOrder, inModal],
    ['launch configurations in Settings', configurationOrder, inModal],
    ['launch configurations in the phone sheet', configurationOrder, inSheet],
  ])('cancels only the move: %s', async (_, list, surround) => {
    const onClose = vi.fn();
    const onReorder = vi.fn();
    render(surround(list(onReorder), onClose));
    const [handle] = await screen.findAllByRole('button', { name: /^Reorder / });

    handle.focus();
    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(handle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(handle, { key: 'Escape', code: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(handle.getAttribute('aria-pressed')).not.toBe('true');
    expect(onReorder).not.toHaveBeenCalled();

    fireEvent.keyDown(handle, { key: 'Escape', code: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
