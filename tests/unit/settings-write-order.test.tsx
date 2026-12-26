import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ComponentProps } from 'react';
import type { AccountOrderList } from '../../src/components/AppSettings/AccountOrderList';
import type { HarnessConfigList } from '../../src/components/AppSettings/HarnessConfigList';
import type { HarnessOrderList } from '../../src/components/AppSettings/HarnessOrderList';
import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { createWriteOrder } from '../../src/components/AppSettings/writeOrder';
import { __resetProviderCachesForTests, type ProviderAccount } from '../../src/lib/tauri';

const shown = vi.hoisted(() => ({
  accounts: null as unknown, harnesses: null as unknown, pairings: null as unknown,
}));
vi.mock('../../src/components/AppSettings/AccountOrderList', () => ({
  AccountOrderList: (props: unknown) => { shown.accounts = props; return null; },
}));
vi.mock('../../src/components/AppSettings/HarnessOrderList', () => ({
  HarnessOrderList: (props: unknown) => { shown.harnesses = props; return null; },
}));
vi.mock('../../src/components/AppSettings/HarnessConfigList', () => ({
  HarnessConfigList: (props: unknown) => { shown.pairings = props; return null; },
}));
vi.mock('../../src/components/AppSettings/HarnessDefaultsSection', () => ({ HarnessDefaultsSection: () => null }));
const accountList = () => shown.accounts as ComponentProps<typeof AccountOrderList>;
const harnessList = () => shown.harnesses as ComponentProps<typeof HarnessOrderList>;
const pairingList = () => shown.pairings as ComponentProps<typeof HarnessConfigList>;

const account = (id: string): ProviderAccount => ({
  id, name: id, enabled: true, billing_mode: 'pay_as_you_go', claude_compatible: true, api_key: null,
});
const pairing = (id: string) => ({
  harness_id: 'claude', provider_id: id, surface: 'anthropic', base_url: null, model_tiers: {},
});
const provider = (id: string) => ({ id, harness_id: id, label: id, provider: id });

interface Pending { args: Record<string, unknown>; resolve: () => void; reject: (e: Error) => void }
let reads: Record<string, unknown>;
let hungReads: Set<string>;
let writes: Pending[];
const WRITES = ['upsert_provider_account', 'set_provider_account_order', 'set_proxied_provider_order', 'set_harness_order'];

async function openSettings() {
  render(<AppSettingsModal onClose={() => {}} />);
  await waitFor(() => {
    expect(accountList()?.accounts).toHaveLength(3);
    expect(pairingList()?.pairings).toHaveLength(3);
    expect(harnessList()).toBeTruthy();
  });
  await act(async () => {});
}
const settle = (index: number, error?: string) => act(async () => {
  if (error) writes[index].reject(new Error(error));
  else writes[index].resolve();
});

beforeEach(() => {
  Object.assign(shown, { accounts: null, harnesses: null, pairings: null });
  __resetProviderCachesForTests();
  writes = [];
  hungReads = new Set();
  reads = {
    get_app_preferences: { default_provider: null },
    list_providers: ['claude', 'codex', 'pi'].map(provider),
    get_provider_accounts: ['a', 'b', 'c'].map(account),
    get_provider_accounts_with_preferences_keys: [],
    get_keyed_first_class_catalog: [],
    get_provider_pairings: ['a', 'b', 'c'].map(pairing),
    get_pairing_verifications: [],
    compatible_providers_by_harness: {},
    get_coordinator_status: { enabled: false, has_token: false },
    list_device_sessions: [],
    get_network_status: { lan_exposure_enabled: false, port: 1992, tls_active: false, exposed_interfaces: [] },
  };
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    if (WRITES.includes(cmd)) {
      return new Promise<void>((resolve, reject) => {
        writes.push({ args: args as Record<string, unknown>, resolve: () => resolve(), reject });
      });
    }
    if (hungReads.has(cmd)) return new Promise(() => {});
    return Promise.resolve(cmd in reads ? reads[cmd] : {});
  });
});

describe('createWriteOrder', () => {
  it('settles on the last stored value once every write to a key has finished', () => {
    const order = createWriteOrder<string>();
    const first = order.begin('k', 'stored', 'one');
    const second = order.begin('k', 'one', 'two');
    expect(second(false)).toBeNull();
    expect(order.idle()).toBe(false);
    expect(first(false)).toEqual({ stored: 'stored' });
    expect(order.idle()).toBe(true);
  });
});

describe('overlapping settings writes', () => {
  it('keeps a newer account save when an older one is refused after it', async () => {
    await openSettings();
    const row = () => accountList().accounts.find(a => a.id === 'a')!;
    await act(async () => { void accountList().onSave({ ...account('a'), enabled: false }); });
    await act(async () => { void accountList().onSave({ ...account('a'), enabled: false, billing_mode: 'subscription' }); });
    hungReads.add('get_provider_accounts');
    await settle(1);
    await settle(0, 'late refusal');
    expect(row()).toMatchObject({ enabled: false, billing_mode: 'subscription' });
  });

  it('keeps a newer account order when an older one is refused after it', async () => {
    await openSettings();
    await act(async () => { void accountList().onReorder(['b', 'a', 'c']); });
    await act(async () => { void accountList().onReorder(['c', 'b', 'a']); });
    hungReads.add('get_provider_accounts');
    await settle(1);
    await settle(0, 'late refusal');
    expect(accountList().accounts.map(a => a.id)).toEqual(['c', 'b', 'a']);
  });

  it('keeps a newer pairing order when an older one is refused after it', async () => {
    await openSettings();
    const ids = () => pairingList().pairings.map(p => p.provider_id);
    await act(async () => { void pairingList().onReorderProxied('claude', ['b', 'a', 'c']); });
    await act(async () => { void pairingList().onReorderProxied('claude', ['c', 'b', 'a']); });
    hungReads.add('get_provider_pairings');
    await settle(1);
    await settle(0, 'late refusal');
    expect(ids()).toEqual(['c', 'b', 'a']);
  });

  it('restores the stored pairing order when the only write is refused', async () => {
    await openSettings();
    await act(async () => { void pairingList().onReorderProxied('claude', ['c', 'b', 'a']); });
    hungReads.add('get_provider_pairings');
    await settle(0, 'refused');
    expect(pairingList().pairings.map(p => p.provider_id)).toEqual(['a', 'b', 'c']);
  });

  it('restores the stored spawn menu order and reads it again when refused', async () => {
    await openSettings();
    const before = harnessList().providers.map(p => p.harness_id);
    await act(async () => { void harnessList().onReorder([...before].reverse()); });
    expect(harnessList().providers.map(p => p.harness_id)).toEqual([...before].reverse());
    await settle(0, 'refused');
    expect(harnessList().providers.map(p => p.harness_id)).toEqual(before);
  });
});

describe('a refused reorder followed by an older one that succeeds', () => {
  const accountIds = () => accountList().accounts.map(a => a.id);
  const pairingIds = () => pairingList().pairings.map(p => p.provider_id);
  const harnessIds = () => harnessList().providers.map(p => p.harness_id);
  it.each([
    ['accounts', 'get_provider_accounts', ['b', 'a', 'c'], ['c', 'b', 'a'], (o: string[]) => accountList().onReorder(o), accountIds],
    ['pairings', 'get_provider_pairings', ['b', 'a', 'c'], ['c', 'b', 'a'], (o: string[]) => pairingList().onReorderProxied('claude', o), pairingIds],
    ['spawn menu', 'list_providers', ['codex', 'claude', 'pi'], ['pi', 'codex', 'claude'], (o: string[]) => harnessList().onReorder(o), harnessIds],
  ] as const)('shows the stored order for %s', async (_name, read, older, newer, reorder, ids) => {
    await openSettings();
    await act(async () => { void reorder([...older]); });
    await act(async () => { void reorder([...newer]); });
    expect(ids()).toEqual(newer);
    hungReads.add(read);
    await settle(1, 'newer refused');
    await settle(0);
    expect(ids()).toEqual(older);
  });
});

it('shows an attached provider before its verification checks finish, from one read', async () => {
  await openSettings();
  const count = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_provider_pairings').length;
  const before = count();
  hungReads.add('get_pairing_verifications');
  reads.get_provider_pairings = ['a', 'b', 'c', 'd'].map(pairing);
  await act(async () => { await pairingList().onAttach('claude', 'd', null, null, null); });
  await waitFor(() => expect(pairingList().pairings.map(p => p.provider_id)).toEqual(['a', 'b', 'c', 'd']));
  expect(count()).toBe(before + 1);
});
