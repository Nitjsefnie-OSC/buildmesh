import type { MachineLoad } from '../types/generated/MachineLoad';
import type { LoadUsage } from '../types/generated/LoadUsage';

export type LoadResource = 'cpu' | 'memory';

export const LOAD_WINDOWS = [
  { id: '300', label: '5 min', secs: 300 },
  { id: '900', label: '15 min', secs: 900 },
  { id: '3600', label: '1 hour', secs: 3600 },
] as const;
export type LoadWindowId = (typeof LOAD_WINDOWS)[number]['id'];
export const DEFAULT_LOAD_WINDOW: LoadWindowId = '900';

export function formatCoreNumber(cores: number): string {
  const value = cores.toFixed(1);
  return cores > 0 && value === '0.0' ? '<0.1' : value;
}

export function formatCores(cores: number): string {
  const value = cores >= 10 ? cores.toFixed(0) : formatCoreNumber(cores);
  return `${value} ${value === '1.0' ? 'core' : 'cores'}`;
}

export function formatBytes(bytes: number): string {
  const gb = bytes / 1e9;
  if (gb >= 10) return `${gb.toFixed(0)} GB`;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

export function formatDuration(secs: number): string {
  if (secs >= 3600) return `${Math.round(secs / 360) / 10} h`;
  if (secs >= 60) return `${Math.round(secs / 60)} min`;
  return `${Math.max(0, Math.round(secs))} s`;
}

export function statFor(usage: LoadUsage, resource: LoadResource) {
  return resource === 'cpu' ? usage.cpu_cores : usage.memory_bytes;
}

export function formatAmount(value: number, resource: LoadResource): string {
  return resource === 'cpu' ? formatCores(value) : formatBytes(value);
}

export type VerdictTone = 'good' | 'warning' | 'critical' | 'neutral';

export interface HeadroomCopy {
  headline: string;
  detail: string;
  explain: string;
  assumption: string | null;
  status: string;
  tone: VerdictTone;
}

const VERDICTS: Record<string, { status: string; tone: VerdictTone }> = {
  comfortable: { status: 'Comfortable', tone: 'good' },
  busy: { status: 'Busy', tone: 'warning' },
  saturated: { status: 'Saturated', tone: 'critical' },
  warming_up: { status: 'Measuring', tone: 'neutral' },
};

const MIN_AGENT_CORES = 0.05;
const MIN_AGENT_MEMORY = 64 * 1024 * 1024;
const MAX_ADDITIONAL_AGENTS = 99;

export function headroomCopy(load: MachineLoad): HeadroomCopy {
  const { headroom } = load;
  const verdict = VERDICTS[headroom.verdict] ?? VERDICTS.warming_up;
  const spare = `Spare after a ${Math.round(headroom.reserve_fraction * 100)}% reserve: ${formatCores(headroom.spare_cpu_cores)} and ${formatBytes(headroom.spare_memory_bytes)}.`;
  const warming = headroom.verdict === 'warming_up'
    ? `Early estimate, ${formatDuration(load.covered_secs)} measured · `
    : '';

  const more = headroom.additional_agents;
  if (more === null || headroom.typical_agent_cpu_cores === null || headroom.typical_agent_memory_bytes === null) {
    return {
      headline: `${formatCores(headroom.spare_cpu_cores)} and ${formatBytes(headroom.spare_memory_bytes)} spare`,
      detail: `${warming}No agents ran in this window`,
      explain: `With no agent to measure there is no per-agent cost to estimate from. ${spare}`,
      assumption: null,
      ...verdict,
    };
  }
  const limit = headroom.limited_by === 'memory' ? 'Memory' : 'CPU';
  const agentCores = formatCores(headroom.typical_agent_cpu_cores);
  const agentMemory = formatBytes(headroom.typical_agent_memory_bytes);
  const floored = headroom.limited_by === 'memory'
    ? headroom.typical_agent_memory_bytes < MIN_AGENT_MEMORY
    : headroom.typical_agent_cpu_cores < MIN_AGENT_CORES;
  const capped = more >= MAX_ADDITIONAL_AGENTS;
  const headline = more === 0
    ? 'No room for another agent'
    : `Room for about ${capped ? `${MAX_ADDITIONAL_AGENTS}+` : more} more agent${more === 1 ? '' : 's'}`;
  return {
    headline,
    detail: `${warming}${limit} runs out first · ${agentCores}, ${agentMemory} per agent`,
    explain: `A typical agent here peaks around ${agentCores} and ${agentMemory}, builds and dev servers included. ${spare}`,
    assumption: [
      'Assumes a new agent peaks about as high as your average agent did in this window; a busier one needs more.',
      floored && `Each agent is counted as at least ${MIN_AGENT_CORES} cores and ${MIN_AGENT_MEMORY / 1024 ** 2} MiB.`,
      capped && `The count stops at ${MAX_ADDITIONAL_AGENTS}.`,
    ].filter(Boolean).join(' '),
    ...verdict,
  };
}

export interface LoadSegment {
  key: string;
  label: string;
  value: number;
  color: string;
  hatched?: boolean;
}

export interface MeshIdentity {
  name: string;
  color: string;
}

export function breakdownSegments(
  load: MachineLoad,
  resource: LoadResource,
  meshIdentity: (meshId: number) => MeshIdentity,
): LoadSegment[] {
  const segments: LoadSegment[] = [];
  for (const mesh of load.meshes) {
    const value = statFor(mesh.usage, resource).now;
    if (value <= 0) continue;
    const identity = meshIdentity(mesh.mesh_id);
    segments.push({ key: `mesh-${mesh.mesh_id}`, label: identity.name, value, color: identity.color });
  }
  segments.push({
    key: 'app',
    label: 'Buildmesh app',
    value: statFor(load.app, resource).now,
    color: 'var(--color-accent-cyan)',
  });
  if (load.wsl_vm) {
    segments.push({
      key: 'wsl',
      label: 'WSL VM',
      value: statFor(load.wsl_vm, resource).now,
      color: 'var(--color-text-secondary)',
      hatched: true,
    });
  }
  segments.push({
    key: 'other',
    label: 'Other apps',
    value: statFor(load.other, resource).now,
    color: 'var(--color-text-muted)',
  });
  return segments.filter(segment => segment.value > 0);
}

export function capacity(load: MachineLoad, resource: LoadResource): number {
  return resource === 'cpu' ? load.logical_cores : load.memory_total_bytes;
}

export function binAgeLabel(index: number, bins: number, windowSecs: number): string {
  const secsAgo = ((bins - 1 - index) / bins) * windowSecs;
  return secsAgo < 30 ? 'now' : `${formatDuration(secsAgo)} ago`;
}
