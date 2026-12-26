#!/usr/bin/env node
/**
 * Times the wait between a click and the screen answering it, in Chromium,
 * against production bundles with a slow, large or failing mock backend.
 *
 *   npx vite build --outDir <dir>/desktop --emptyOutDir
 *   npx vite build --mode mobile --outDir <dir>/mobile --emptyOutDir
 *   node scripts/interaction-timings.mjs <dir> [--runs 3] [--only text] [--out file.json] [--video dir]
 *
 * Run it on two bundles to compare them. The backend is a mock, so this shows
 * what the interface does with a given delay, not how long the backend takes.
 */
import { createServer } from 'node:http';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { chromium } from 'playwright';
import { buildInitScript, defaultFixtures } from './ui-mock/tauri-mock.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const root = resolve(args[0]);
const runs = Number(flag('--runs', 3));
const only = flag('--only', '');
const videoDir = flag('--video', null);

const READ = 600; // a local read or write
const GITHUB = 1500; // a call that reaches GitHub or a provider
const GIVE_UP = 9000;

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const serve = async dir => {
  const server = createServer(async (request, response) => {
    const path = normalize(new URL(request.url, 'http://x').pathname);
    try {
      const body = await readFile(join(dir, path === '/' ? 'index.html' : path));
      response.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? (path === '/' ? 'text/html' : 'application/octet-stream') }).end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
};

const feed = items => ({
  items, next_cursor: null, remote_state: 'github',
  completeness: { returned: items.length, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: items.length },
});
const pull = number => ({
  author: 'octo', body: '', checks_state: null, draft: false, head_ref: `feat/${number}`, head_repo_clone_url: null,
  head_repo_owner: 'octo', head_sha: `sha${number}`, mergeable: true, mergeable_state: 'clean', number,
  review_decision: null, state: 'open', title: `Pull request ${number}`, url: `https://github.com/octo/r/pull/${number}`,
});
const issue = number => ({
  author: 'octo', blocked_by: [], body: '', labels: ['bug'], number, state: 'open', title: `Issue ${number}`,
  url: `https://github.com/octo/r/issues/${number}`,
});
const many = (count, make) => Array.from({ length: count }, (_, index) => make(index + 1));

/** Clicks through `act`, then counts frames until `until` holds in the page. */
async function time(page, act, until, arg) {
  await page.evaluate(() => {
    window.__clickedAt = null;
    // The last click is the one being answered; earlier ones only got there.
    addEventListener('click', () => { window.__clickedAt = performance.now(); }, { capture: true });
  });
  // The watcher starts before the click so a fast answer is not missed.
  const answered = page.evaluate(({ source, value, limit }) => new Promise(done => {
    const holds = new Function(`return (${source})`)();
    const started = performance.now();
    const look = () => {
      if (window.__clickedAt !== null && holds(value)) return done(performance.now() - window.__clickedAt);
      if (performance.now() - started > limit) return done(null);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }), { source: until.toString(), value: arg, limit: GIVE_UP });
  await act();
  return answered;
}

const shows = text => document.body.innerText.includes(text);
const lacks = text => !document.body.innerText.includes(text);

async function desktop(browser, url, { large = false, video } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...(video ? { recordVideo: { dir: video, size: { width: 1440, height: 900 } } } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const count = large ? 200 : 20;
  const [mesh] = defaultFixtures.list_meshes;
  const probe = defaultFixtures.list_circuit_probe;
  const queued = probe.queue[0];
  const fixtures = {
    ...defaultFixtures,
    get_repo_pulls: feed(many(count, pull)), get_repo_issues: feed(many(count, issue)),
    get_repo_labels: ['bug', 'docs', 'feature'], set_issue_label: null, merge_pr: 'Merged',
    list_circuit_probe: { ...probe, queue: many(large ? 100 : 5, n => ({ ...queued, queue_rank: n, run: { ...queued.run, id: 2000 + n, mesh_id: mesh.id } })) },
    move_circuit_run: null, set_circuit_enabled: null, set_circuit_run_capacity: null, update_mesh_circuit_run_capacity: null,
    get_provider_accounts: many(3, n => ({ id: `p${n}`, name: `Provider ${n}`, enabled: true, billing_mode: 'pay_as_you_go', claude_compatible: true, api_key: null })),
    upsert_provider_account: null, warmup_provider_accounts: null,
  };
  await page.addInitScript({ content: buildInitScript(fixtures) });
  await page.addInitScript(({ read, github }) => {
    const slow = new Set(['get_repo_pulls', 'get_repo_issues', 'get_repo_labels', 'set_issue_label', 'merge_pr', 'get_provider_meters']);
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__FAIL__ = new Set();
    window.__DELAY__ = false;
    window.__TAURI_INTERNALS__.invoke = async (command, payload) => {
      if (window.__DELAY__ && !command.startsWith('plugin:')) await new Promise(done => setTimeout(done, slow.has(command) ? github : read));
      if (window.__FAIL__.has(command)) throw new Error('backend refused');
      return invoke(command, payload);
    };
  }, { read: READ, github: GITHUB });
  await page.goto(url);
  await page.locator(`[data-mesh-card="${mesh.id}"]`).first().waitFor();
  await page.getByRole('button', { name: mesh.name, exact: true }).click();
  await page.getByTestId('titlebar-inspector').click();
  await page.getByTestId('probe-tool-rail').waitFor();
  // Issues and pull requests share one tool; its switcher opens the other.
  const open = async tab => {
    const switcher = page.getByRole('tab', { name: /^(Issues|Pull requests|PRs)/i });
    if (tab !== 'pulls' || !await switcher.count()) {
      await page.getByTestId('probe-rail-all-tools').click();
      await page.getByTestId(`probe-tool-menu-${tab === 'pulls' ? 'issues' : tab}`).click();
    }
    if (tab === 'pulls') await page.getByRole('tab', { name: /^(Pull requests|PRs)/i }).click();
  };
  const slow = () => page.evaluate(() => { window.__DELAY__ = true; });
  const fail = (...commands) => page.evaluate(names => { window.__FAIL__ = new Set(names); }, commands);
  return { page, context, open, slow, fail };
}

const wire = name => JSON.parse(readFileSync(new URL(`../android/app/src/test/resources/mobile-wire/${name}.json`, import.meta.url), 'utf8'));

async function phone(browser, url, { large = false, video, assetDelay = 0 } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, ...(video ? { recordVideo: { dir: video, size: { width: 390, height: 844 } } } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const [mesh] = wire('meshes');
  const [node] = wire('nodes');
  const meshes = many(large ? 20 : 2, n => ({ ...mesh, id: n, name: `mesh-${n}` }));
  const nodes = many(large ? 300 : 10, n => ({ ...node, id: n, mesh_id: ((n - 1) % meshes.length) + 1, name: `agent-${n}`, status: 'ready', process_running: true }));
  const state = { delay: false, fail: null };
  const files = many(large ? 400 : 12, n => ({ path: `src/file-${n}.ts`, status: 'modified', additions: 3, deletions: 1, group: 'source' }));
  const reply = (path, method) => {
    if (path === '/api/meshes') return [meshes, READ];
    if (path === '/api/nodes') return [nodes, READ];
    if (path === '/api/providers') return [wire('providers'), READ];
    if (path === '/api/usage') return [wire('usage'), GITHUB];
    if (path === '/api/gh/auth') return [{ ok: true }, GITHUB];
    if (path.endsWith('/pulls')) return [feed(many(large ? 100 : 5, pull)), GITHUB];
    if (path.endsWith('/issues')) return [feed(many(large ? 100 : 5, issue)), GITHUB];
    if (path.endsWith('/rename')) return [{ ...nodes[0], name: 'renamed-agent' }, READ];
    if (path.endsWith('/git/status')) return [files, READ];
    if (path.endsWith('/git/summary')) return [{ total: files.length, added: 0, modified: files.length, deleted: 0 }, GITHUB];
    if (path.endsWith('/git/branch')) return [wire('git_branch'), GITHUB];
    if (path.endsWith('/glance')) return [wire('node_glance_unsupported'), READ];
    if (path === '/api/ws-ticket') return [wire('ws_ticket'), 0];
    return [method === 'GET' ? [] : {}, READ];
  };
  await page.routeWebSocket(/\/ws\/events/, () => {});
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith('/api/')) {
      if (assetDelay && pathname.startsWith('/assets/')) await new Promise(done => setTimeout(done, assetDelay));
      return route.continue();
    }
    if (pathname === '/api/session') return route.fulfill({ status: 204 });
    const [body, wait] = reply(pathname, route.request().method());
    if (state.delay && wait) await new Promise(done => setTimeout(done, wait));
    if (state.fail?.test(pathname)) return route.abort('connectionrefused').catch(() => {});
    return route.fulfill({ json: body }).catch(() => {});
  });
  await page.goto(url);
  await page.getByTestId('node-list').waitFor();
  return { page, context, state };
}

const jump = page => page.getByRole('button', { name: 'Jump to a mesh, issue, pull request or agent' });
const nav = (page, name) => page.getByRole('button', { name, exact: true });

const scenarios = [
  ...[false, true].map(large => ({
    name: `Desktop: reopen Pull requests (${large ? 200 : 20} rows)`,
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, { large, ...options });
      await app.open('pulls');
      await app.page.getByText('Pull request 1', { exact: true }).waitFor();
      await app.open('usage');
      await app.slow();
      return [app, await time(app.page, () => app.open('pulls'), shows, 'Pull request 1')];
    },
  })),
  {
    name: 'Desktop: reopen Issues',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, options);
      await app.open('issues');
      await app.page.getByText('Issue 1', { exact: true }).waitFor();
      await app.open('usage');
      await app.slow();
      return [app, await time(app.page, () => app.open('issues'), shows, 'Issue 1')];
    },
  },
  {
    name: 'Desktop: confirm a merge until its row leaves',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, options);
      await app.open('pulls');
      await app.page.getByRole('button', { name: 'Merge pull request #7', exact: true }).click();
      await app.slow();
      // The merged list is what GitHub serves once the merge is in.
      await app.page.evaluate(rows => { window.__BUILDMESH_MOCK__.on('get_repo_pulls', rows); }, feed(many(20, pull).filter(row => row.number !== 7)));
      return [app, await time(app.page, () => app.page.getByRole('button', { name: 'Confirm squash merge of pull request #7' }).click(), lacks, 'Pull request 7')];
    },
  },
  ...[false, true].map(failing => ({
    name: failing ? 'Desktop: refused queue move until the order is back' : 'Desktop: move a queued run to the top (100 queued)',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, { large: true, ...options });
      await app.open('circuits');
      await app.page.getByTestId('circuits-view-queue').click();
      const move = app.page.getByRole('button', { name: 'Move run 2004 to top', exact: true });
      await move.waitFor();
      await app.slow();
      if (failing) await app.fail('move_circuit_run');
      else {
        await app.page.evaluate(() => {
          const invoke = window.__TAURI_INTERNALS__.invoke;
          window.__TAURI_INTERNALS__.invoke = async (command, payload) => {
            const result = await invoke(command, payload);
            if (command !== 'list_circuit_probe') return result;
            return { ...result, queue: [...result.queue.filter(row => row.run.id === 2004), ...result.queue.filter(row => row.run.id !== 2004)] };
          };
        });
      }
      const until = failing
        ? () => document.body.innerText.includes('backend refused') && document.querySelector('[data-testid^="queue-run-"]')?.dataset.testid === 'queue-run-2001'
        : () => document.querySelector('[data-testid^="queue-run-"]')?.dataset.testid === 'queue-run-2004';
      return [app, await time(app.page, () => move.click(), until)];
    },
  })),
  {
    name: 'Desktop: add a tag to an issue',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, options);
      await app.open('issues');
      await app.page.getByRole('button', { name: 'Edit tags for issue #1', exact: true }).click();
      const box = app.page.getByRole('group', { name: 'Tags for issue #1' }).getByText('docs', { exact: true });
      await box.waitFor();
      await app.slow();
      return [app, await time(app.page, () => box.click(), () => !!document.querySelector('[data-issue-label="docs"]'))];
    },
  },
  {
    name: 'Desktop: first open of Settings',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, options);
      await app.page.waitForTimeout(1500);
      await app.page.getByTestId('titlebar-overflow').click();
      return [app, await time(app.page, () => app.page.getByTestId('titlebar-overflow-settings').click(), () => !!document.querySelector('[role="dialog"] [role="tab"]'))];
    },
  },
  {
    name: 'Desktop: first open of the Circuits tab',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, options);
      await app.page.waitForTimeout(1500);
      return [app, await time(app.page, () => app.open('circuits'), () => !!document.querySelector('[data-testid="circuits-view-queue"]'))];
    },
  },
  {
    // At base the re-read replaces every card, so an open one closes.
    name: 'Desktop: save a provider key until the cards are usable',
    async run(browser, urls, options) {
      const app = await desktop(browser, urls.desktop, options);
      await app.page.getByTestId('titlebar-overflow').click();
      await app.page.getByTestId('titlebar-overflow-settings').click();
      await app.page.getByRole('tab', { name: 'Providers', exact: true }).first().click();
      await app.page.getByRole('button', { name: 'Provider 1', exact: true }).click();
      await app.page.getByLabel('Provider 1 API key').fill('fixture-key');
      await app.slow();
      return [app, await time(app.page, () => app.page.getByRole('button', { name: 'Save', exact: true }).click(), () => {
        const field = document.querySelector('[aria-label="Provider 1 API key"]');
        const other = document.querySelector('[aria-label="Enable Provider 2"]');
        window.__saving ||= field?.disabled;
        return !!(window.__saving && !field?.disabled && other && !other.disabled && !document.body.innerText.includes('Loading'));
      })];
    },
  },
  ...[false, true].map(large => ({
    name: `Phone: open Jump and find an agent (${large ? '20 meshes, 300 agents' : '2 meshes'})`,
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, { large, ...options });
      app.state.delay = true;
      return [app, await time(app.page, async () => {
        await jump(app.page).click();
        await app.page.getByPlaceholder('Search meshes, issues, PRs, agents…').fill('agent-9');
      }, () => !!document.querySelector('[data-testid^="jump-result-"]'))];
    },
  })),
  {
    name: 'Phone: return to Agents from Usage (300 agents)',
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, { large: true, ...options });
      await nav(app.page, 'Usage').click();
      await app.page.getByTestId('usage-label-row').first().waitFor();
      app.state.delay = true;
      return [app, await time(app.page, () => nav(app.page, 'Agents').click(), () => !!document.querySelector('[data-testid="node-list"]') && document.body.innerText.includes('agent-1'))];
    },
  },
  {
    name: 'Phone: return to Usage',
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, options);
      await nav(app.page, 'Usage').click();
      await app.page.getByTestId('usage-label-row').first().waitFor();
      await nav(app.page, 'Agents').click();
      await app.page.getByTestId('node-list').waitFor();
      app.state.delay = true;
      return [app, await time(app.page, () => nav(app.page, 'Usage').click(), () => !!document.querySelector('[data-testid="usage-label-row"]'))];
    },
  },
  {
    name: 'Phone: first visit to Usage, 400 ms per script',
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, { assetDelay: 400, ...options });
      await app.page.waitForTimeout(2500);
      return [app, await time(app.page, () => nav(app.page, 'Usage').click(), () => !!document.querySelector('[data-testid="usage-label-row"]'))];
    },
  },
  {
    name: 'Phone: open Changes until a file shows (400 files)',
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, { large: true, ...options });
      await app.page.getByTestId('node-1').click();
      const button = app.page.getByRole('button', { name: 'Review changes' });
      await button.waitFor();
      app.state.delay = true;
      return [app, await time(app.page, () => button.click(), () => !!document.querySelector('[data-testid^="changes-file-"], [data-testid^="changes-group-toggle-"]'))];
    },
  },
  ...[false, true].map(failing => ({
    name: failing ? 'Phone: refused rename until the old name is back' : 'Phone: rename an agent',
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, options);
      await app.page.getByTestId('node-1').click();
      await app.page.getByRole('button', { name: 'Rename' }).click();
      const field = app.page.locator('input').last();
      await field.fill('renamed-agent');
      app.state.delay = true;
      if (failing) app.state.fail = /rename$/;
      return [app, await time(app.page, () => field.press('Enter').then(() => app.page.evaluate(() => { window.__clickedAt = performance.now(); })),
        failing
          ? () => !!document.querySelector('[role="alert"]') && document.body.innerText.includes('agent-1')
          : () => document.body.innerText.includes('renamed-agent'))];
    },
  })),
  {
    name: 'Phone: rows still shown after a refresh fails (1 = yes)',
    async run(browser, urls, options) {
      const app = await phone(browser, urls.mobile, options);
      await nav(app.page, 'Usage').click();
      app.state.fail = /./;
      await nav(app.page, 'Agents').click();
      await app.page.waitForTimeout(1500);
      return [app, await app.page.evaluate(() => Number(document.body.innerText.includes('agent-1') && !document.querySelector('[data-testid="offline-overlay"]')))];
    },
  },
];

const desktopSite = await serve(join(root, 'desktop'));
const phoneSite = await serve(join(root, 'mobile'));
const urls = { desktop: desktopSite.url, mobile: phoneSite.url };
const browser = await chromium.launch();
const results = {};
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const scenario of scenarios.filter(entry => entry.name.includes(only))) {
  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    let app;
    try {
      const [opened, value] = await scenario.run(browser, urls, videoDir ? { video: videoDir } : {});
      app = opened;
      samples.push(value);
      if (videoDir) await app.page.waitForTimeout(600);
    } catch (error) {
      samples.push(null);
      console.error(`${scenario.name}: ${String(error).split('\n').slice(0, 4).join(' ')}`);
    }
    const contexts = app ? [app.context] : browser.contexts();
    const clip = videoDir && app ? await app.page.video().path() : null;
    for (const context of contexts) await context.close();
    if (clip) await rename(clip, join(videoDir, `${scenario.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.webm`));
  }
  // One failed sample makes the row unusable; never report a median without it.
  results[scenario.name] = samples.includes(null) ? null : Math.round(median([...samples]));
  console.log(`${String(results[scenario.name]).padStart(6)}  ${scenario.name}  [${samples.map(value => (value === null ? 'none' : Math.round(value))).join(', ')}]`);
}
await browser.close();
desktopSite.server.close();
phoneSite.server.close();
const out = flag('--out', null);
if (out) await writeFile(out, `${JSON.stringify(results, null, 2)}\n`);
