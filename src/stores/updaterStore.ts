import { create } from 'zustand';
import { relaunch } from '@tauri-apps/plugin-process';
import type { Update } from '@tauri-apps/plugin-updater';
import {
  runUpdateCheck,
  downloadUpdate,
  installUpdate,
  updaterEnabled,
  type UpdateSummary,
  type DownloadProgress,
  type CheckResult,
} from '../lib/updater';
import { describeActiveSessions, useExitPromptStore } from './exitPromptStore';
import { useAgentNodeStore } from './agentNodeStore';
import { getMidTurnNodes, type ExitNonResumableEntry } from '../lib/exitGuard';

export type UpdatePhase =
  | { kind: 'idle' }
  | { kind: 'checking'; manual: boolean }
  | { kind: 'current' }
  | { kind: 'unreachable'; error: string }
  | { kind: 'available'; update: Update; summary: UpdateSummary }
  | { kind: 'downloading'; update: Update; summary: UpdateSummary; progress: DownloadProgress }
  | {
      kind: 'ready_to_install';
      update: Update;
      summary: UpdateSummary;
      activeCount: number;
      midTurn: string[];
      nonResumable: ExitNonResumableEntry[];
    }
  | { kind: 'waiting_for_agents'; update: Update; summary: UpdateSummary }
  | { kind: 'installing'; update: Update; summary: UpdateSummary }
  | { kind: 'ready_to_restart'; update: Update; summary: UpdateSummary }
  | { kind: 'failed'; failedAt: 'download' | 'install'; update: Update | null; summary: UpdateSummary | null; error: string };

export interface UpdateCheckApi {
  state: UpdatePhase;
  enabled: boolean | null;
  installProgressHidden: boolean;
  check: () => Promise<void>;
  install: () => Promise<void>;
  installNow: () => Promise<void>;
  installWhenIdle: () => void;
  retry: () => Promise<void>;
  restart: () => Promise<void>;
  hideInstallProgress: () => void;
  dismiss: () => void;
}

function applyQuietCheck(_prev: UpdatePhase, result: CheckResult): UpdatePhase {
  switch (result.phase) {
    case 'available':
      return { kind: 'available', update: result.update, summary: result.summary };
    case 'current':
    case 'unreachable':
    case 'disabled':
      return { kind: 'idle' };
  }
}

function applyManualCheck(_prev: UpdatePhase, result: CheckResult): UpdatePhase {
  switch (result.phase) {
    case 'available':
      return { kind: 'available', update: result.update, summary: result.summary };
    case 'current':
      return { kind: 'current' };
    case 'unreachable':
      return { kind: 'unreachable', error: result.error };
    case 'disabled':
      return { kind: 'idle' };
  }
}

interface UpdaterState {
  phase: UpdatePhase;
  enabled: boolean | null;
  seq: number;
  hiddenInstallSeq: number | null;
  quietCheckStarted: boolean;
  enabledCheckStarted: boolean;
  startEnabledCheck: () => Promise<void>;
  startQuietCheck: () => Promise<void>;
  setPhase: (next: UpdatePhase) => void;
  bumpSeq: () => number;
  check: () => Promise<void>;
  install: () => Promise<void>;
  installNow: () => Promise<void>;
  installWhenIdle: () => void;
  retry: () => Promise<void>;
  restart: () => Promise<void>;
  hideInstallProgress: () => void;
  dismiss: () => void;
}

function midTurnNodes() {
  return getMidTurnNodes(useAgentNodeStore.getState().getAgentNodes());
}

function checkAllowedFrom(kind: UpdatePhase['kind']): boolean {
  return kind === 'idle' || kind === 'current' || kind === 'unreachable' || kind === 'available' || kind === 'failed';
}

export const useUpdaterStore = create<UpdaterState>((set, get) => {
  const runDownloadAndInstall = async (update: Update, summary: UpdateSummary) => {
    const startSeq = get().seq + 1;
    set({ seq: startSeq, hiddenInstallSeq: null, phase: { kind: 'downloading', update, summary, progress: { downloaded: 0, total: null } } });
    try {
      await downloadUpdate(update, (progress) => {
        if (get().seq !== startSeq) return;
        set({ phase: { kind: 'downloading', update, summary, progress } });
      });
      if (get().seq !== startSeq) return;
      const sessions = await describeActiveSessions();
      if (get().seq !== startSeq) return;
      const midTurn = midTurnNodes().map((n) => n.name);
      const { confirmBeforeQuit } = useExitPromptStore.getState();
      if (midTurn.length > 0 || (confirmBeforeQuit && sessions.activeCount > 0)) {
        set({ phase: { kind: 'ready_to_install', update, summary, midTurn, ...sessions } });
        keepSessionsCurrent(startSeq);
        return;
      }
    } catch (e) {
      if (get().seq !== startSeq) return;
      const message = e instanceof Error ? e.message : String(e);
      set({ phase: { kind: 'failed', failedAt: 'download', update, summary, error: message } });
      return;
    }
    await runInstall(update, summary);
  };

  const keepSessionsCurrent = (startSeq: number) => {
    let refresh = 0;
    const unsubscribe = useAgentNodeStore.subscribe(() => {
      const asking = () => get().seq === startSeq && get().phase.kind === 'ready_to_install';
      if (!asking()) {
        unsubscribe();
        return;
      }
      const midTurn = midTurnNodes().map((n) => n.name);
      set((s) => (s.phase.kind === 'ready_to_install' ? { phase: { ...s.phase, midTurn } } : s));
      const current = ++refresh;
      void describeActiveSessions().then((sessions) => {
        if (current !== refresh || !asking()) return;
        set((s) => (s.phase.kind === 'ready_to_install' ? { phase: { ...s.phase, ...sessions } } : s));
      });
    });
  };

  const runInstall = async (update: Update, summary: UpdateSummary) => {
    const startSeq = get().seq;
    set({ phase: { kind: 'installing', update, summary } });
    try {
      await installUpdate(update);
      if (get().seq !== startSeq) return;
      set({ phase: { kind: 'ready_to_restart', update, summary } });
    } catch (e) {
      if (get().seq !== startSeq) return;
      const message = e instanceof Error ? e.message : String(e);
      set({ phase: { kind: 'failed', failedAt: 'install', update, summary, error: message } });
    }
  };

  return {
    phase: { kind: 'idle' },
    enabled: null,
    seq: 0,
    hiddenInstallSeq: null,
    quietCheckStarted: false,
    enabledCheckStarted: false,

    startEnabledCheck: async () => {
      if (get().enabledCheckStarted) return;
      set({ enabledCheckStarted: true });
      const enabled = await updaterEnabled();
      set({ enabled });
    },

    startQuietCheck: async () => {
      if (get().quietCheckStarted) return;
      set({ quietCheckStarted: true });
      const startSeq = get().seq;
      const result = await runUpdateCheck();
      if (get().seq !== startSeq) return;
      set((s) => ({ phase: applyQuietCheck(s.phase, result) }));
    },

    setPhase: (next) => set({ phase: next }),
    bumpSeq: () => {
      const next = get().seq + 1;
      set({ seq: next });
      return next;
    },

    check: async () => {
      const current = get().phase;
      if (!checkAllowedFrom(current.kind)) return;
      const startSeq = get().seq + 1;
      set({ seq: startSeq, phase: { kind: 'checking', manual: true } });
      const result = await runUpdateCheck();
      if (get().seq !== startSeq) return;
      set((s) => ({ phase: applyManualCheck(s.phase, result) }));
    },

    install: async () => {
      const current = get().phase;
      if (current.kind !== 'available') return;
      await runDownloadAndInstall(current.update, current.summary);
    },

    installNow: async () => {
      const current = get().phase;
      if (current.kind !== 'ready_to_install' && current.kind !== 'waiting_for_agents') return;
      await runInstall(current.update, current.summary);
    },

    installWhenIdle: () => {
      const current = get().phase;
      if (current.kind !== 'ready_to_install') return;
      const { update, summary } = current;
      const startSeq = get().seq;
      set({ phase: { kind: 'waiting_for_agents', update, summary } });
      let unsubscribe: (() => void) | null = null;
      const stillWaiting = () =>
        get().seq === startSeq && get().phase.kind === 'waiting_for_agents';
      const installIfIdle = async () => {
        if (!stillWaiting()) {
          unsubscribe?.();
          return;
        }
        if (midTurnNodes().length > 0) return;
        unsubscribe?.();
        await runInstall(update, summary);
        if (get().seq !== startSeq || get().phase.kind !== 'ready_to_restart') return;
        if (midTurnNodes().length > 0) return;
        try {
          await relaunch();
        } catch (e) {
          console.error('[updater] relaunch after waiting failed:', e);
        }
      };
      unsubscribe = useAgentNodeStore.subscribe(() => void installIfIdle());
      void installIfIdle();
    },

    retry: async () => {
      const failed = get().phase;
      if (failed.kind !== 'failed') return;
      if (failed.update && failed.summary) {
        await runDownloadAndInstall(failed.update, failed.summary);
        return;
      }
      await get().check();
    },

    restart: async () => {
      const current = get().phase;
      if (current.kind !== 'ready_to_restart') return;
      if (useExitPromptStore.getState().pending?.mode === 'update-restart') return;
      const prompted = await useExitPromptStore.getState().requestExit('update-restart');
      if (get().phase.kind !== 'ready_to_restart') return;
      if (!prompted) {
        try {
          await relaunch();
        } catch (e) {
          console.error('[updater] direct relaunch failed:', e);
        }
      }
    },

    hideInstallProgress: () => {
      const current = get().phase;
      if (current.kind !== 'downloading' && current.kind !== 'installing') return;
      set({ hiddenInstallSeq: get().seq });
    },

    dismiss: () => {
      const startSeq = get().seq + 1;
      set({ seq: startSeq, hiddenInstallSeq: null, phase: { kind: 'idle' } });
    },
  };
});

export function resetUpdaterStateForTests(): void {
  useUpdaterStore.setState({
    phase: { kind: 'idle' },
    enabled: null,
    seq: 0,
    hiddenInstallSeq: null,
    quietCheckStarted: false,
    enabledCheckStarted: false,
  });
}