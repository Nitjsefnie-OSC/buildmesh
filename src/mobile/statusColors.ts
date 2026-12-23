import type { FileDiffStatusMeta, STATUS_CONFIG } from '../lib/status';

interface StatusColor {
  text: string;
  graphic: string;
}

const CYAN: StatusColor = { text: 'var(--accent-strong)', graphic: 'var(--accent)' };
const GREEN: StatusColor = { text: 'var(--green-strong)', graphic: 'var(--green)' };
const AMBER: StatusColor = { text: 'var(--amber-strong)', graphic: 'var(--amber)' };
const RED: StatusColor = { text: 'var(--red-strong)', graphic: 'var(--red)' };
const VIOLET: StatusColor = { text: 'var(--violet-strong)', graphic: 'var(--violet)' };
const NEUTRAL: StatusColor = { text: 'var(--text-dim)', graphic: 'var(--text-dim)' };
const MUTED: StatusColor = { text: 'var(--text-faint)', graphic: 'var(--text-faint)' };

const STATUS_COLORS: Record<keyof typeof STATUS_CONFIG, StatusColor> = {
  pending: MUTED,
  spawning: MUTED,
  running: CYAN,
  idle: NEUTRAL,
  awaiting_input: AMBER,
  error: RED,
  lost: RED,
  suspended: VIOLET,
  completed: GREEN,
  ready: GREEN,
  archived: MUTED,
};

export function statusColor(status: string | undefined | null): StatusColor {
  return STATUS_COLORS[status as keyof typeof STATUS_COLORS] ?? STATUS_COLORS.idle;
}

export const FILE_DIFF_BADGE_COLORS: Record<FileDiffStatusMeta['letter'], { text: string; wash: string }> = {
  A: { text: GREEN.text, wash: 'var(--green-dim)' },
  M: { text: AMBER.text, wash: 'var(--amber-dim)' },
  D: { text: RED.text, wash: 'var(--red-dim)' },
  R: { text: VIOLET.text, wash: 'var(--violet-strong-dim)' },
  '?': { text: MUTED.text, wash: 'var(--surface-3)' },
};
