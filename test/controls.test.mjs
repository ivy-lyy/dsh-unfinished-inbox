// v0.4.2 controls: date/project scope, permanent per-conversation exclusion
// and stopping a running pass. All data here is fictional and isolated in a
// temporary DSH_HOME with an in-memory host mock; no network or real model.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-controls-'));
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');

let route = null;
const cleanups = [];
const day = 86_400_000;
const now = Date.now();
const sessionIds = ['A', 'B', 'D'];
const headers = new Map([
  ['A', { id: 'A', cwd: '/work/alpha', createdAt: now - 2 * day }],
  ['B', { id: 'B', cwd: '/work/beta', createdAt: now - 2 * day }],
  ['D', { id: 'D', cwd: '/work/beta', createdAt: now - 40 * day }],
  ['C', { id: 'C', cwd: '/work/beta', createdAt: now - day }],
]);
const eventsFor = (id) => [
  { type: 'user/message', time: now - day, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `这是标记${id}的对话，需要核对账单，回头再处理。` }] } },
];
const sent = [];
let slow = false;
let emitUsage = true;
const archived = new Set();

const ctx = {
  webServer: { register(value) { route = value; return () => { route = null; }; } },
  effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
  get(key) {
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) };
    if (key === 'workspaceRegistry') return { archivedSessionIds: archived };
    if (key === 'agents') return { get: () => ({ status: 'idle' }) };
    return undefined;
  },
  sessionQuery: {
    async listSessions() {
      return sessionIds.map((id) => ({ header: { ...headers.get(id) }, live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: `对话${id}` } } }));
    },
    async readSession(id) {
      return { session: { ...headers.get(id) }, events: eventsFor(id) };
    },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          const prompt = options.messages[0].content[0].text;
          const match = /标记([A-Z])/.exec(prompt);
          const id = match ? match[1] : '?';
          sent.push(id);
          if (slow) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, 5000);
              const onAbort = () => {
                clearTimeout(timer);
                const error = new Error('stopped by user');
                error.name = 'AbortError';
                reject(error);
              };
              if (options.signal.aborted) onAbort();
              else options.signal.addEventListener('abort', onAbort, { once: true });
            });
          }
          yield {
            type: 'text-delta', index: 0,
            text: JSON.stringify({
              overview: `对话${id}的概览`,
              items: [{
                kind: 'pending_action',
                title: `核对${id}项目的账单`,
                detail: '还需要核对。',
                evidence: '需要核对账单',
                nextStep: '打开账单核对',
                priority: 'normal',
              }],
            }),
          };
          if (emitUsage) yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  },
};

async function api(suffix, body) {
  const req = new PassThrough();
  req.method = 'POST';
  req.url = `/unfinished-inbox/api${suffix}`;
  req.headers = { 'content-type': 'application/json', 'x-dsh-unfinished-inbox': '1' };
  req.end(JSON.stringify(body || {}));
  let output = '';
  const res = {
    statusCode: 0, headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    get writableEnded() { return this.ended === true; },
    end(chunk) { output += chunk || ''; this.ended = true; },
  };
  await route.handler(req, res);
  return { status: res.statusCode, json: JSON.parse(output) };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitIdle() {
  for (let i = 0; i < 300; i += 1) {
    const r = await api('/state', {});
    if (r.status === 200 && r.json.state.scanning === false) return r.json.state;
    await sleep(10);
  }
  throw new Error('scan did not become idle');
}
async function scanWithPlan(extra) {
  const planned = await api('/plan', {});
  assert.equal(planned.status, 200);
  const token = planned.json.plan.token;
  const start = await api('/scan', { planToken: token, ...(extra || {}) });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  assert.equal(start.json.started, true);
  const state = await waitIdle();
  await sleep(25);
  return { plan: planned.json.plan, state };
}
const disk = async () => JSON.parse(await readFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), 'utf8'));
const takeSent = () => sent.splice(0);

try {
  plugin.apply(ctx);

  // --- Scope validation -----------------------------------------------------
  const badDays = await api('/settings', { scope: { mode: 'days', days: 90 } });
  assert.equal(badDays.status, 400);
  const badMode = await api('/settings', { scope: { mode: 'everything' } });
  assert.equal(badMode.status, 400);
  const badProject = await api('/settings', { scope: { mode: 'project', project: '   ' } });
  assert.equal(badProject.status, 400);

  // --- Last 30 days (created within): A and B, not the 40-day-old D ---------
  let r = await api('/settings', { scope: { mode: 'days', days: 30 } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.state.settings.scope, { mode: 'days', days: 30, project: '' });
  let planned = await api('/plan', {});
  assert.equal(planned.json.plan.scope, 'days-30');
  assert.equal(planned.json.plan.eligibleCount, 2);
  assert.equal(planned.json.plan.scopedCount, 2);
  assert.deepEqual(planned.json.plan.projects, ['alpha', 'beta']);
  let res = await scanWithPlan();
  assert.equal(res.state.lastScan.status, 'ok');
  assert.deepEqual(takeSent().sort(), ['A', 'B']);
  let stateOnDisk = await disk();
  assert.deepEqual(Object.keys(stateOnDisk.sessions).sort(), ['A', 'B']);

  // Changing the scope invalidates the earlier confirmation token (409), and
  // must not send anything by itself.
  const pending = await api('/plan', {});
  const oldToken = pending.json.plan.token;
  r = await api('/settings', { scope: { mode: 'project', project: 'alpha' } });
  assert.equal(r.status, 200);
  const stale = await api('/scan', { planToken: oldToken });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'plan-changed');
  assert.equal(stale.json.started, false);
  assert.equal(stale.json.plan.scope, 'project-alpha');
  assert.equal(stale.json.plan.eligibleCount, 1);
  assert.equal((await api('/state', {})).json.state.scanning, false);
  assert.deepEqual(takeSent(), []);

  // Project alpha only contains A, already processed: nothing to pay for.
  res = await scanWithPlan();
  assert.equal(res.plan.scope, 'project-alpha');
  assert.deepEqual(takeSent(), []);

  // Project beta contains B (cached) and D (new): only D is sent to the model.
  r = await api('/settings', { scope: { mode: 'project', project: 'beta' } });
  assert.equal(r.status, 200);
  planned = await api('/plan', {});
  assert.equal(planned.json.plan.eligibleCount, 2);
  res = await scanWithPlan();
  assert.deepEqual(takeSent(), ['D']);
  stateOnDisk = await disk();
  assert.deepEqual(Object.keys(stateOnDisk.sessions).sort(), ['A', 'B', 'D']);
  // Out-of-scope A must keep its cards and must not be marked archived.
  assert.equal(stateOnDisk.sessions.A.archived, false);
  const visibleBeta = (await api('/state', {})).json.state;
  assert.deepEqual(visibleBeta.sessions.map((s) => s.sessionId).sort(), ['A', 'B', 'D']);

  // Last 7 days: only A and B are in scope; D stays visible but is not scanned.
  r = await api('/settings', { scope: { mode: 'days', days: 7 } });
  assert.equal(r.status, 200);
  planned = await api('/plan', {});
  assert.equal(planned.json.plan.scope, 'days-7');
  assert.equal(planned.json.plan.eligibleCount, 2);
  assert.equal(planned.json.plan.scopedCount, 2);
  res = await scanWithPlan({ force: true });
  assert.deepEqual(takeSent().sort(), ['A', 'B']);

  // Back to all history.
  r = await api('/settings', { scope: { mode: 'all' } });
  assert.equal(r.status, 200);
  planned = await api('/plan', {});
  assert.equal(planned.json.plan.scope, 'all-history');
  assert.equal(planned.json.plan.eligibleCount, 3);
  res = await scanWithPlan();
  assert.deepEqual(takeSent(), []);
  const openBeforeExclude = res.state.totals.open;
  assert.equal(openBeforeExclude, 3);

  // --- Permanent exclusion ---------------------------------------------------
  r = await api('/exclude', { sessionId: 'A', excluded: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.state.exclusions.map((e) => e.sessionId), ['A']);
  assert.equal(r.json.state.sessions.some((s) => s.sessionId === 'A'), false, 'excluded cards are hidden');
  assert.equal(r.json.state.totals.open, openBeforeExclude - 1);
  stateOnDisk = await disk();
  assert.ok(stateOnDisk.exclusions.A, 'exclusion is persisted');
  assert.ok(stateOnDisk.sessions.A, 'excluded source summaries are kept on disk, not deleted');
  assert.equal(stateOnDisk.sessions.A.archived, false);

  planned = await api('/plan', {});
  assert.equal(planned.json.plan.eligibleCount, 2, 'excluded conversations are not part of the plan');
  res = await scanWithPlan({ force: true });
  assert.deepEqual(takeSent().sort(), ['B', 'D'], 'force never sends an excluded conversation');
  assert.equal((await disk()).exclusions.A.sessionId, 'A');

  // Restore: the old cards reappear and no new model call is needed.
  r = await api('/exclude', { sessionId: 'A', excluded: false });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.state.exclusions, []);
  assert.equal(r.json.state.sessions.some((s) => s.sessionId === 'A'), true);
  assert.equal(r.json.state.totals.open, openBeforeExclude);
  assert.deepEqual(takeSent(), []);

  // Excluding without permission to write must fail and leave everything as it was.
  const realRename = fs.rename;
  fs.rename = async () => { throw new Error('模拟排除写入失败'); };
  syncBuiltinESMExports();
  try {
    r = await api('/exclude', { sessionId: 'A', excluded: true });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /保存失败/);
    const still = (await api('/state', {})).json.state;
    assert.deepEqual(still.exclusions, []);
    assert.equal(still.sessions.some((s) => s.sessionId === 'A'), true);
  } finally {
    fs.rename = realRename;
    syncBuiltinESMExports();
  }
  assert.equal((await disk()).exclusions.A, undefined);

  // --- Stop a running pass ---------------------------------------------------
  const idleStop = await api('/stop', {});
  assert.equal(idleStop.status, 200);
  assert.equal(idleStop.json.stopping, false);

  sessionIds.push('C');
  slow = true;
  const beforeStopCalls = (await disk()).usage.calls;
  const plannedStop = await api('/plan', {});
  assert.equal(plannedStop.json.plan.eligibleCount, 4);
  const started = await api('/scan', { planToken: plannedStop.json.plan.token, force: true });
  assert.equal(started.json.started, true);
  for (let i = 0; i < 200 && sent.length < 2; i += 1) await sleep(10);
  assert.equal(sent.length, 2, 'two calls are in flight (concurrency 2)');
  const stop = await api('/stop', {});
  assert.equal(stop.status, 200);
  assert.equal(stop.json.stopping, true);
  const stopped = await waitIdle();
  await sleep(40);
  assert.equal(stopped.lastScan.status, 'stopped');
  assert.ok(stopped.lastScan.finishedAt > 0);
  assert.equal(stopped.lastScan.error, null);
  assert.equal(sent.length, 2, 'queued conversations are not sent after stop');
  assert.equal(new Set(sent).has('C'), false, 'the queued conversation never reached the model');
  takeSent();
  stateOnDisk = await disk();
  assert.equal(stateOnDisk.lastScan.status, 'stopped');
  // Aborted in-flight calls are not recorded as source failures.
  assert.equal(stateOnDisk.sessions.C, undefined);
  // Attempts that actually started are still counted in cumulative usage.
  assert.ok(stateOnDisk.usage.calls >= beforeStopCalls + 2);
  assert.equal((await api('/stop', {})).json.stopping, false);

  // A later pass works normally and picks up the conversation that was queued.
  slow = false;
  res = await scanWithPlan();
  assert.equal(res.state.lastScan.status, 'ok');
  assert.deepEqual(takeSent(), ['C']);
  assert.equal((await disk()).sessions.C.status, 'ok');

  // First-run picker metadata: titles/projects/time only, no model call.
  const candidates = await api('/candidates', {});
  assert.equal(candidates.status, 200);
  assert.equal(candidates.json.total, 4);
  assert.equal(candidates.json.candidates.length, 4);
  assert.ok(candidates.json.candidates.some((entry) => entry.sessionId === 'A' && entry.title === '对话A'));
  assert.ok(candidates.json.candidates.every((entry) => entry.excluded === false && entry.eligible === true));
  assert.deepEqual(takeSent(), [], 'listing candidates never calls the model');

  console.log('scope, exclusion and stop test passed');
} finally {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  route = null;
  await rm(tempHome, { recursive: true, force: true });
}
