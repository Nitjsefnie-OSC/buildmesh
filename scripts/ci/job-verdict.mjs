const QUALITY = ['Detect changes', 'Quality gates (Linux)', 'Quality vitest ('];
export const AGGREGATE_UPSTREAMS = {
  'Quality (Linux)': QUALITY,
  'Rust tests + TS bindings': [...QUALITY, 'Quality (Linux)', 'Rust build (compile)', 'Rust tests (', 'Rust export, doc, and integration tests', 'Rust macOS lint (Linux)'],
};
const baseName = name => name.split(' / ').at(-1);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

const stoppedStep = job => job.steps?.find(step => step.conclusion === 'cancelled');
const isCancelled = job => ['cancelled', 'abandoned'].includes(job.conclusion);

export function jobVerdict(jobs) {
  const failed = jobs.filter(job => FAILED.has(job.conclusion) || (isCancelled(job) && stoppedStep(job)));
  const cancelled = jobs.filter(job => isCancelled(job) && !stoppedStep(job));
  const notGreen = [...failed, ...cancelled].map(job => baseName(job.name));
  const echoes = job => AGGREGATE_UPSTREAMS[baseName(job.name)]?.some(upstream => notGreen.some(name => name.startsWith(upstream)));
  return {
    failed: failed.filter(job => !echoes(job)),
    cancelled,
    passed: jobs.filter(job => job.conclusion === 'success').map(job => job.name),
  };
}

export function failedStep(job) {
  const failed = job.steps?.find(step => FAILED.has(step.conclusion));
  if (failed) return failed.name;
  const stopped = stoppedStep(job);
  return stopped ? `${stopped.name} (stopped before it finished; check for a hang or the job time limit)` : null;
}
