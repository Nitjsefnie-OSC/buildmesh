import { readdirSync, readFileSync } from 'node:fs';

function signalable(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function kernelStat(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { exited: ['Z', 'X', 'x'].includes(state), group: Number(group) };
}

export function processAlive(pid) {
  if (!signalable(pid)) return false;
  if (process.platform !== 'linux') return true;
  try { return !kernelStat(pid).exited; }
  catch { return signalable(pid); }
}

export function processGroupAlive(group) {
  if (!signalable(-group)) return false;
  if (process.platform !== 'linux') return true;
  let pids;
  try { pids = readdirSync('/proc').filter(name => /^\d+$/.test(name)); }
  catch { return signalable(-group); }
  return pids.some(pid => {
    try { const stat = kernelStat(pid); return stat.group === group && !stat.exited; }
    catch { return false; }
  });
}
