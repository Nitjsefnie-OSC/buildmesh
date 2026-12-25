#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { failedStep, jobVerdict } from './job-verdict.mjs';

const LABEL = 'ci-alert';
const MARKER = /<!-- main-alert (\{.*\}) -->/;
const MAX_COMMITS = 20;
const marker = (run, names) => `<!-- main-alert ${JSON.stringify({ run, names })} -->`;
const quote = text => `\`${String(text).replace(/[`\r\n]/g, "'").slice(0, 120)}\``;

export function decide({ jobs, issue, runNumber }) {
  const { failed, passed } = jobVerdict(jobs);
  const names = failed.map(job => job.name);
  if (!issue) return names.length ? { action: 'open', names, failed } : { action: 'none' };
  const outdated = runNumber < issue.run;
  const known = issue.names;
  const added = names.filter(name => !known.includes(name));
  const remaining = outdated ? known : known.filter(name => !passed.includes(name));
  if (added.length) return { action: 'update', names: [...remaining, ...added], failed: failed.filter(job => added.includes(job.name)) };
  if (outdated) return { action: 'none' };
  if (!remaining.length) return { action: 'close' };
  const confirmed = runNumber > issue.run && names.length > 0;
  if (confirmed || remaining.length < known.length) return { action: 'record', names: remaining };
  return { action: 'none' };
}

function report(run, failed, commits) {
  return [
    `[Build run ${run.run_number}](${run.html_url}) failed on \`main\` at ${run.head_sha} (\`${run.event}\`).`,
    '', '**Failed jobs**', '',
    ...failed.map(job => `- [${job.name}](${job.html_url})${failedStep(job) ? `: ${quote(failedStep(job))}` : ''}`),
    ...(commits.length ? ['', '**Commits since the previous tested run**', '',
      ...commits.slice(0, MAX_COMMITS).map(row => `- ${row.sha} ${quote(row.commit.message.split('\n')[0])}`),
      ...(commits.length > MAX_COMMITS ? [`- and ${commits.length - MAX_COMMITS} more`] : [])] : []),
    '', 'Fix forward or revert through a pull request. This issue closes itself when these jobs pass on `main`.',
  ].join('\n');
}

export function run(runId, { repository, exec = execFileSync } = {}) {
  const api = (args, body) => {
    const output = exec('gh', ['api', '--hostname', 'github.com', ...args, ...(body ? ['--input', '-'] : [])], {
      encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024, input: body ? JSON.stringify(body) : undefined, stdio: ['pipe', 'pipe', 'inherit'],
    });
    return output.trim() ? JSON.parse(output) : null;
  };
  const base = `repos/${repository}`;
  const current = api([`${base}/actions/runs/${runId}`]);
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const rows = api([`${base}/actions/runs/${runId}/jobs?per_page=100&page=${page}`]).jobs;
    jobs.push(...rows);
    if (rows.length < 100) break;
  }
  const open = api([`${base}/issues?state=open&labels=${LABEL}&per_page=100`])
    .find(row => !row.pull_request && MARKER.test(row.body ?? ''));
  const issue = open ? { number: open.number, body: open.body, ...JSON.parse(MARKER.exec(open.body)[1]) } : null;
  const latestRun = Math.max(issue?.run ?? 0, current.run_number);
  const decision = decide({ jobs, issue, runNumber: current.run_number });

  if (decision.action === 'open' || decision.action === 'update') {
    const previous = current.event !== 'push' ? null
      : api([`${base}/actions/workflows/${current.workflow_id}/runs?branch=main&event=push&status=completed&per_page=50`]).workflow_runs
        .find(row => row.run_number < current.run_number && row.conclusion !== 'cancelled');
    const commits = previous ? api([`${base}/compare/${previous.head_sha}...${current.head_sha}`]).commits.reverse() : [];
    const text = report(current, decision.failed, commits);
    if (decision.action === 'open') {
      const created = api(['-X', 'POST', `${base}/issues`], { title: 'CI alert: main is broken', body: `${text}\n\n${marker(latestRun, decision.names)}`, labels: [LABEL] });
      return `opened #${created.number}`;
    }
    api(['-X', 'PATCH', `${base}/issues/${issue.number}`], { body: issue.body.replace(MARKER, () => marker(latestRun, decision.names)) });
    api(['-X', 'POST', `${base}/issues/${issue.number}/comments`], { body: text });
    return `updated #${issue.number}`;
  }
  if (decision.action === 'record') {
    api(['-X', 'PATCH', `${base}/issues/${issue.number}`], { body: issue.body.replace(MARKER, () => marker(latestRun, decision.names)) });
    return `#${issue.number} still waits for ${decision.names.join(', ')}`;
  }
  if (decision.action === 'close') {
    api(['-X', 'POST', `${base}/issues/${issue.number}/comments`], { body: `Every job named here has passed again, the last of them in [Build run ${current.run_number}](${current.html_url}) at ${current.head_sha}.` });
    api(['-X', 'PATCH', `${base}/issues/${issue.number}`], { state: 'closed', state_reason: 'completed' });
    return `closed #${issue.number}`;
  }
  return 'no change';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(`main alert: ${run(process.env.GITHUB_RUN_ID, { repository: process.env.GITHUB_REPOSITORY })}`);
}
