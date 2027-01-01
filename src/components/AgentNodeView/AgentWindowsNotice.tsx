import { useState } from 'react';
import { openBrowserTab } from '../../lib/browserTabs';
import { formatError } from '../../lib/errorUtils';
import { openLink } from '../../lib/openLink';
import { dismissAgentPage } from '../../lib/tauri/agentWindows';
import { useAgentWindowsStore } from '../../stores/agentWindowsStore';
import { addToast } from '../../stores/toastStore';

const BUTTON = 'min-h-6 shrink-0 rounded-sm px-2 py-1 font-semibold focus-visible:outline-2 focus-visible:outline-accent-cyan disabled:opacity-50';
const PRIMARY = `${BUTTON} border border-accent-cyan/20 bg-accent-cyan/10 text-accent-cyan hover:bg-accent-cyan/15`;
const QUIET = `${BUTTON} text-text-secondary hover:bg-bg-card-hover hover:text-text-primary`;
const BAR = 'flex min-h-9 shrink-0 items-center gap-2 border-b border-accent-cyan/30 bg-accent-cyan/10 px-2 py-1 text-micro text-text-primary';

function pageName(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url);
    return protocol === 'file:' ? decodeURIComponent(pathname.split('/').pop() ?? url) : host;
  } catch { return url; }
}

export function AgentWindowsNotice({ nodeId }: { nodeId: number }) {
  const state = useAgentWindowsStore(s => s.byNode[nodeId]);
  const offerClosed = useAgentWindowsStore(s => s.offerClosed);
  const [saving, setSaving] = useState(false);
  const page = state?.pages[state.pages.length - 1];

  const settle = (url: string) => { dismissAgentPage(nodeId, url).catch(console.error); };

  const open = (url: string) => {
    if (url.startsWith('file:')) openBrowserTab(nodeId, url);
    else openLink(url, { nodeId });
    settle(url);
  };

  const accept = async () => {
    setSaving(true);
    try {
      await useAgentWindowsStore.getState().acceptOffer();
      addToast('Agent windows', 'Agents you start or restart from now on keep their windows in the background. Undo this in Settings → General.', 'info');
    } catch (error) {
      addToast('Agent windows', formatError(error), 'error');
    } finally {
      setSaving(false);
    }
  };

  if (page) {
    return (
      <div role="status" data-testid="agent-page-notice" className={BAR} onClick={event => event.stopPropagation()}>
        <span className="min-w-0 flex-1 truncate" title={page}>
          The agent opened a page: <span className="font-medium">{pageName(page)}</span>
        </span>
        <button type="button" className={PRIMARY} onClick={() => open(page)}>Open page</button>
        <button type="button" className={QUIET} onClick={() => settle(page)}>Dismiss</button>
      </div>
    );
  }
  if (!state?.took_focus || offerClosed) return null;
  return (
    <div role="status" data-testid="agent-focus-offer" className={`${BAR} flex-wrap`} onClick={event => event.stopPropagation()}>
      <span className="min-w-0 flex-1 basis-64">
        <span className="font-medium">An agent’s window took your focus.</span>{' '}
        Buildmesh can keep them in the background. This also makes Windows Console Host your default terminal.
      </span>
      <button type="button" className={PRIMARY} disabled={saving} onClick={() => void accept()}>Keep in background</button>
      <button type="button" className={QUIET} disabled={saving}
        onClick={() => useAgentWindowsStore.getState().declineOffer()}>No thanks</button>
    </div>
  );
}
