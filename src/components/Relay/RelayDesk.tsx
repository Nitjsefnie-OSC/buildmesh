import { useEffect } from 'react';
import { useMinuteClock } from '../../hooks/useMinuteClock';
import { initializeCompanion } from '../../stores/companionStore';
import { loadRelay } from '../../stores/relayStore';
import { RelayAttention } from './RelayAttention';
import { RelayBriefing, useBriefing } from './RelayBriefing';
import { useUIStore } from '../../stores/uiStore';
import { CenterDiffOverlay } from '../AgentNodeView/CenterDiffOverlay';
import { RelayComposer } from './RelayComposer';
import { RelayPulls } from './RelayPulls';
import { RelayStreamHeader, RelayStreamPane } from './RelayStreamPane';
import { RelayWorking } from './RelayWorking';

export default function RelayDesk() {
  const now = useMinuteClock();
  const briefing = useBriefing(now);
  const diff = useUIStore(state => state.diffShell === 'relay' ? state.activeDiffFile : null);
  const briefed = briefing?.briefing.open === true;

  useEffect(() => {
    void loadRelay();
    void initializeCompanion().catch(() => undefined);
  }, []);

  return <section aria-label="Relay" data-testid="relay-desk" className="@container/relay relative flex min-w-[320px] flex-1 flex-col overflow-hidden bg-bg-base">
    {diff && <CenterDiffOverlay diff={diff} />}
    <RelayStreamHeader />
    <div className={`${briefed ? 'max-h-[65%]' : 'max-h-[40%] has-[[data-pulls-open]]:max-h-[65%]'} shrink-0 divide-y divide-border-subtle overflow-y-auto border-b border-border-subtle empty:hidden`}>
      <RelayAttention now={now} />
      {briefing && <RelayBriefing {...briefing} now={now} />}
      {!briefed && <RelayWorking now={now} />}
      <RelayPulls />
    </div>
    <RelayStreamPane now={now} />
    <RelayComposer />
  </section>;
}
