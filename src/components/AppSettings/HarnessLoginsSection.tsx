import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  addHarnessLogin,
  cancelHarnessLoginSignIn,
  listHarnessLogins,
  removeHarnessLogin,
  renameHarnessLogin,
  startHarnessLoginSignIn,
  type HarnessLoginStatus,
} from '../../lib/tauri/provider';
import { formatError } from '../../lib/errorUtils';
import { publishHarnessLogins } from '../../hooks/useHarnessLogins';
import { SettingsSection } from './SettingsRow';
import { SafeLink } from '../shared/SafeLink';

export interface HarnessLoginsApi {
  list: () => Promise<HarnessLoginStatus[]>;
  add: (harnessId: string, label: string) => Promise<unknown>;
  rename: (id: string, label: string) => Promise<unknown>;
  remove: (id: string) => Promise<void>;
  startSignIn: (harnessId: string, id: string) => Promise<unknown>;
  cancelSignIn: (harnessId: string, id: string) => Promise<void>;
}

const defaultApi: HarnessLoginsApi = {
  list: listHarnessLogins,
  add: addHarnessLogin,
  rename: renameHarnessLogin,
  remove: removeHarnessLogin,
  startSignIn: startHarnessLoginSignIn,
  cancelSignIn: cancelHarnessLoginSignIn,
};

export const SIGN_IN_POLL_MS = 2000;

const secondaryButton = 'px-2.5 py-1 border border-border-strong text-text-secondary text-meta rounded-md hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50';
const primaryButton = 'px-2.5 py-1 border border-transparent bg-accent-cyan/80 text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted font-medium text-meta rounded-md';
const inputClass = 'min-w-0 flex-1 rounded-md border border-border-default bg-bg-card px-2 py-1 text-meta text-text-primary';

function statusLine(login: HarnessLoginStatus): string {
  if (!login.signed_in) return 'Not signed in';
  const who = login.email ?? 'Signed in';
  return login.plan ? `${who} · ${login.plan}` : who;
}

interface LoginHarnessCopy {
  id: string;
  name: string;
  description: ReactNode;
  signInHint: string;
  switchWarning?: string;
}

const LOGIN_HARNESSES: LoginHarnessCopy[] = [
  {
    id: 'codex',
    name: 'Codex',
    description: <>
      Sign Codex in to more than one ChatGPT account. Each login keeps its own
      Codex folder (sign-in, settings and sessions). With more than one login,
      the spawn menu asks which login to launch with and the Usage tab shows a
      meter per login. Logins apply to native Windows launches; WSL launches
      keep their own default login.
    </>,
    signInHint: 'Signing in opens your browser on whichever ChatGPT account it is already signed in to. Switch accounts there first, or open the sign-in link in a private window.',
  },
  {
    id: 'mcode',
    name: 'MiniMax Code',
    description: <>
      Sign MiniMax Code in to more than one MiniMax account. Each login keeps its
      own MiniMax folder (sign-in, settings and sessions). With more than one
      login, the spawn menu asks which login to launch with. The Usage tab does
      not show a meter per MiniMax login. Logins apply to native launches; WSL
      launches keep their own default login.
    </>,
    signInHint: 'Signing in opens your browser on whichever MiniMax account it is already signed in to. Switch accounts there first, or open the sign-in link in a private window.',
    switchWarning: 'To use both accounts at the same time, add another login instead. Switching replaces the account in this login only: MiniMax Code signs out of it first, so agents running on this login lose access until you finish signing in. Other logins are not affected.',
  },
];

const loginKey = (login: HarnessLoginStatus) => `${login.harness_id}/${login.id}`;

export function HarnessLoginsSection({ harnessIds, api = defaultApi }: { harnessIds: string[]; api?: HarnessLoginsApi }) {
  const [logins, setLogins] = useState<HarnessLoginStatus[] | null>(null);
  const [error, setError] = useState<{ harnessId: string | null; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const reply: unknown = await api.list();
      const list = Array.isArray(reply) ? reply as HarnessLoginStatus[] : [];
      if (!mounted.current) return;
      setLogins(list);
      publishHarnessLogins(list);
    } catch (e) {
      if (mounted.current) setError({ harnessId: null, message: formatError(e) });
    }
  }, [api]);

  const shown = LOGIN_HARNESSES.filter((harness) => harnessIds.includes(harness.id));
  const offered = shown.length > 0;
  useEffect(() => { if (offered) void refresh(); }, [offered, refresh]);

  const signingIn = logins?.some((login) => login.sign_in?.running) ?? false;
  useEffect(() => {
    if (!signingIn) return;
    const timer = window.setInterval(() => { void refresh(); }, SIGN_IN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [signingIn, refresh]);

  const run = async (harnessId: string, action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (e) {
      if (mounted.current) setError({ harnessId, message: formatError(e) });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return <>
    {shown.map((harness) => (
      <LoginHarnessSection
        key={harness.id}
        harness={harness}
        logins={logins?.filter((login) => login.harness_id === harness.id) ?? null}
        error={error && (error.harnessId ?? shown[0].id) === harness.id ? error.message : null}
        failed={error !== null && logins === null}
        busy={busy}
        signingIn={signingIn}
        api={api}
        run={(action) => run(harness.id, action)}
      />
    ))}
  </>;
}

function LoginHarnessSection({ harness, logins, error, failed, busy, signingIn, api, run }: {
  harness: LoginHarnessCopy;
  logins: HarnessLoginStatus[] | null;
  error: string | null;
  failed: boolean;
  busy: boolean;
  signingIn: boolean;
  api: HarnessLoginsApi;
  run: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const [newLabel, setNewLabel] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [confirmSwitch, setConfirmSwitch] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const newLabelInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setCopyError(null);
      window.setTimeout(() => { if (mounted.current) setCopied(null); }, 2000);
    } catch (e) {
      setCopyError(formatError(e));
    }
  };

  return (
    <SettingsSection
      title={`${harness.name} logins`}
      testId={`${harness.id}-logins`}
      description={harness.description}
    >
      <p className="mb-3 text-meta text-text-muted">
        {harness.signInHint}
      </p>
      {logins === null && !failed && <p className="text-meta text-text-muted">Loading logins…</p>}
      {logins && (
        <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle" aria-label={`${harness.name} logins`}>
          {logins.map((login) => {
            const signIn = login.sign_in;
            const isRenaming = renaming?.id === login.id;
            const switches = login.signed_in && harness.switchWarning !== undefined;
            return (
              <li key={loginKey(login)} className="px-3 py-2.5" data-login-id={login.id}>
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    {isRenaming ? (
                      <form className="flex gap-2" onSubmit={(e) => {
                        e.preventDefault();
                        const label = renaming.label;
                        void run(async () => { await api.rename(login.id, label); setRenaming(null); });
                      }}>
                        <input aria-label={`New name for ${login.label}`} autoFocus className={inputClass} maxLength={40}
                          value={renaming.label} onChange={(e) => setRenaming({ id: login.id, label: e.target.value })} />
                        <button type="submit" className={primaryButton} disabled={busy || !renaming.label.trim()}>Save</button>
                        <button type="button" className={secondaryButton} onClick={() => setRenaming(null)}>Cancel</button>
                      </form>
                    ) : (
                      <p className="text-base font-medium text-text-primary">{login.label}</p>
                    )}
                    <p className="text-meta text-text-secondary">{statusLine(login)}</p>
                    <p className="truncate text-micro text-text-muted" title={login.home}>{login.home}</p>
                    {login.same_account_as && (
                      <p role="note" className="text-meta text-status-warning">
                        Signed in to the same {harness.id === 'codex' ? 'ChatGPT' : 'MiniMax'} account as {login.same_account_as}. {switches ? 'Switch account on one of them to use the other.' : 'Sign in again with the other account.'}
                      </p>
                    )}
                  </div>
                  {!isRenaming && (
                    <div className="flex shrink-0 gap-2">
                      {signIn?.running ? (
                        <button type="button" className={secondaryButton} disabled={busy}
                          onClick={() => void run(() => api.cancelSignIn(harness.id, login.id))}>Cancel sign-in</button>
                      ) : (
                        <button type="button" className={switches ? secondaryButton : primaryButton} disabled={busy || signingIn}
                          onClick={() => {
                            if (switches) setConfirmSwitch(login.id);
                            else void run(() => api.startSignIn(harness.id, login.id));
                          }}>
                          {switches ? 'Switch account' : login.signed_in ? 'Sign in again' : 'Sign in'}
                        </button>
                      )}
                      {!login.is_default && <>
                        <button type="button" className={secondaryButton} disabled={busy}
                          onClick={() => setRenaming({ id: login.id, label: login.label })}>Rename</button>
                        <button type="button" className={secondaryButton} disabled={busy}
                          onClick={() => setConfirmRemove(login.id)}>Remove</button>
                      </>}
                    </div>
                  )}
                </div>
                {signIn?.running && (
                  <div className="mt-2 rounded-md bg-bg-card px-2.5 py-2 text-meta text-text-secondary" role="status">
                    {signIn.url ? (
                      <>
                        Waiting for the browser sign-in. If the wrong account opened, open this link in a private window:
                        <div className="mt-1 flex items-center gap-2">
                          <SafeLink url={signIn.url} className="min-w-0 truncate text-accent-cyan hover:underline">{signIn.url}</SafeLink>
                          <button type="button" className={secondaryButton} onClick={() => void copy(signIn.url!)}>
                            {copied === signIn.url ? 'Copied' : 'Copy link'}
                          </button>
                        </div>
                      </>
                    ) : `Starting ${harness.id} login…`}
                  </div>
                )}
                {signIn && !signIn.running && signIn.error && (
                  <div role="alert" className="mt-2 flex items-start gap-2 text-meta text-status-error">
                    <p className="min-w-0 flex-1">{signIn.error}</p>
                    <button type="button" className={secondaryButton} disabled={busy}
                      onClick={() => void run(() => api.cancelSignIn(harness.id, login.id))}>Dismiss</button>
                  </div>
                )}
                {confirmSwitch === login.id && (
                  <div className="mt-2 rounded-md border border-border-subtle px-2.5 py-2 text-meta text-text-secondary" role="group" aria-label={`Switch account for ${login.label}`}>
                    {harness.switchWarning}
                    <div className="mt-2 flex gap-2">
                      <button type="button" className={primaryButton}
                        onClick={() => {
                          setConfirmSwitch(null);
                          newLabelInput.current?.focus();
                        }}>Add another login</button>
                      <button type="button" className={secondaryButton} disabled={busy || signingIn}
                        onClick={() => {
                          setConfirmSwitch(null);
                          void run(() => api.startSignIn(harness.id, login.id));
                        }}>Sign out and switch</button>
                      <button type="button" className={secondaryButton} onClick={() => setConfirmSwitch(null)}>Cancel</button>
                    </div>
                  </div>
                )}
                {confirmRemove === login.id && (
                  <div className="mt-2 rounded-md border border-border-subtle px-2.5 py-2 text-meta text-text-secondary" role="group" aria-label={`Remove ${login.label}`}>
                    Remove {login.label}? Launch Configurations pinned to it fall back to the menu pick. Its folder stays at {login.home}; adding a login with the same name later reuses it.
                    <div className="mt-2 flex gap-2">
                      <button type="button" className={primaryButton} disabled={busy}
                        onClick={() => void run(async () => { await api.remove(login.id); setConfirmRemove(null); })}>Remove login</button>
                      <button type="button" className={secondaryButton} onClick={() => setConfirmRemove(null)}>Keep</button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <form className="mt-3 flex gap-2" onSubmit={(e) => {
        e.preventDefault();
        const label = newLabel;
        void run(async () => { await api.add(harness.id, label); setNewLabel(''); });
      }}>
        <input ref={newLabelInput} aria-label={`New ${harness.name} login name`} placeholder="Login name, e.g. Work" className={inputClass} maxLength={40}
          value={newLabel} onChange={(e) => setNewLabel(e.target.value)} />
        <button type="submit" className={secondaryButton} disabled={busy || !newLabel.trim()}>Add login</button>
      </form>
      {(error ?? copyError) && <p role="alert" className="mt-2 text-meta text-status-error">{error ?? copyError}</p>}
    </SettingsSection>
  );
}
