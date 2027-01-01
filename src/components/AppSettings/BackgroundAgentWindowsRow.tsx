import { useState } from 'react';
import { setAppBackgroundAgentWindows } from '../../lib/tauri/preferences';
import { formatError } from '../../lib/errorUtils';
import { isWindows } from '../../lib/platform';
import { SettingsRow } from './SettingsRow';
import { useSettingsData } from './SettingsDataContext';

export function BackgroundAgentWindowsRow() {
  const { prefsLoaded, preferences, loadPreferences, setError } = useSettingsData();
  const [pending, setPending] = useState<boolean | null>(null);

  if (!isWindows) return null;

  const toggle = async (enabled: boolean) => {
    setPending(enabled);
    setError(null);
    try {
      await setAppBackgroundAgentWindows(enabled);
      await loadPreferences();
    } catch (error) {
      setError(formatError(error));
    } finally {
      setPending(null);
    }
  };

  return (
    <SettingsRow
      label="Keep agent windows in the background"
      htmlFor="background-agent-windows"
      controlClassName="shrink-0"
      details="Apps, games and browsers that an agent starts open on a hidden desktop, so they cannot take your focus. The node shows a live picture of them, and the agent can take screenshots. Pages an agent opens wait on its node until you open them. Build, Run and Terminal panes still open windows normally. While this is on, Windows Console Host is your default terminal, so new agent consoles stay hidden too; turning it off restores your choice. Applies to agents started or resumed after the change."
    >
      <input
        id="background-agent-windows"
        type="checkbox"
        checked={pending ?? preferences?.background_agent_windows ?? false}
        disabled={!prefsLoaded || pending !== null}
        onChange={event => void toggle(event.target.checked)}
        className="accent-accent-cyan h-4 w-4 disabled:opacity-50"
      />
    </SettingsRow>
  );
}
