import { useEffect, useState } from 'react';
import { getPeakState, type PeakState } from '../lib/peakHours';
import type { PeakSchedule } from '../types/generated/PeakSchedule';

export function usePeakStates(schedules: PeakSchedule[]): PeakState[] {
  const [, setTick] = useState(0);
  const now = Date.now();
  const active = schedules.length > 0;
  useEffect(() => {
    if (!active) return undefined;
    const id = window.setTimeout(() => setTick(n => n + 1), 60_000 - (now % 60_000) + 1);
    return () => window.clearTimeout(id);
  });
  return schedules.map(schedule => getPeakState(schedule, now));
}
