import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ isWindows: true }));
const save = vi.hoisted(() => vi.fn(async (_enabled: boolean) => {}));
const settings = vi.hoisted(() => ({
  prefsLoaded: true,
  preferences: { background_agent_windows: false },
  loadPreferences: vi.fn(async () => {}),
  setError: vi.fn(),
}));
vi.mock('../../src/lib/platform', () => ({
  isMac: false,
  get isWindows() {
    return platform.isWindows;
  },
}));
vi.mock('../../src/lib/tauri/preferences', async (original) => ({
  ...(await original<object>()),
  setAppBackgroundAgentWindows: save,
}));
vi.mock('../../src/components/AppSettings/SettingsDataContext', () => ({ useSettingsData: () => settings }));

import { BackgroundAgentWindowsRow } from '../../src/components/AppSettings/BackgroundAgentWindowsRow';

const LABEL = 'Keep agent windows in the background';
const box = () => screen.getByRole('checkbox', { name: LABEL }) as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  platform.isWindows = true;
  settings.preferences = { background_agent_windows: false };
});

describe('BackgroundAgentWindowsRow', () => {
  it('saves the choice and reloads preferences', async () => {
    settings.loadPreferences.mockImplementationOnce(async () => {
      settings.preferences = { background_agent_windows: true };
    });
    render(<BackgroundAgentWindowsRow />);
    expect(box().checked).toBe(false);
    fireEvent.click(box());
    await waitFor(() => expect(box().disabled).toBe(false));
    expect(save).toHaveBeenCalledWith(true);
    expect(box().checked).toBe(true);
  });

  it('returns to the saved value and reports a failed save', async () => {
    save.mockRejectedValueOnce(new Error('disk full'));
    render(<BackgroundAgentWindowsRow />);
    fireEvent.click(box());
    await waitFor(() => expect(settings.setError).toHaveBeenCalledWith(expect.stringContaining('disk full')));
    await waitFor(() => expect(box().checked).toBe(false));
  });

  it('is absent where agents have no second desktop', () => {
    platform.isWindows = false;
    render(<BackgroundAgentWindowsRow />);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
