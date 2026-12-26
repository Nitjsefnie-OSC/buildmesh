import { useState } from 'react';
import { saveCompanionSettings } from '../../lib/tauri/companion';
import { formatError } from '../../lib/errorUtils';
import { SettingsRow, SettingsSection } from './SettingsRow';
import { useSettingsData } from './SettingsDataContext';

export function CompanionSettingsSection() {
  const { preferences, prefsLoaded, loadPreferences, setError } = useSettingsData();
  // The chosen limit shows at once; null defers to the stored preference.
  const [chosenLimit, setChosenLimit] = useState<number | null>(null);
  const settings = preferences?.companion ?? { launch_configuration: null, spawn_limit: 5 };
  const saveLimit = async (limit: number) => {
    setChosenLimit(limit);
    setError(null);
    try {
      await saveCompanionSettings({ spawn_limit: limit });
      await loadPreferences();
    } catch (error) {
      setError(formatError(error));
    } finally {
      setChosenLimit(null);
    }
  };
  return <SettingsSection title="Companion AI">
    <p className="text-meta text-text-secondary">Choose the AI Assistant Launch Configuration in Providers &gt; Provider defaults.</p>
    <SettingsRow label="Maximum nodes per task" htmlFor="companion-limit" summary="Default 5. Hard limit 10, shared across every spawn in a task.">
      <select id="companion-limit" disabled={!prefsLoaded || chosenLimit !== null} value={chosenLimit ?? settings.spawn_limit}
        className="rounded-md border border-border-default bg-bg-card p-2 text-text-primary"
        onChange={event => void saveLimit(Number(event.target.value))}>
        {Array.from({ length: 10 }, (_, index) => index + 1).map(limit => <option key={limit}>{limit}</option>)}
      </select>
    </SettingsRow>
  </SettingsSection>;
}
