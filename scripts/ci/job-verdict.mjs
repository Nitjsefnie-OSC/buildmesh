const AGGREGATES = /(?:^|\/ )(?:Quality \(Linux\)|Rust tests \+ TS bindings)$/;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

const stoppedStep = job => job.steps?.find(step => step.conclusion === 'cancelled');
const isCancelled = job => ['cancelled', 'abandoned'].includes(job.conclusion);

export function jobVerdict(jobs) {
  const failed = jobs.filter(job => FAILED.has(job.conclusion) || (isCancelled(job) && stoppedStep(job)));
  const roots = failed.filter(job => !AGGREGATES.test(job.name));
  const cancelled = jobs.filter(job => isCancelled(job) && !stoppedStep(job));
  return {
    failed: roots.length || cancelled.length ? roots : failed,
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
