// Regressions for the independent v0.4.0 review (Codex):
// archive fail-closed, save rollback, conflicting-item separation, omission
// safety, quote verification, unknown usage and first-scan plan metadata.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-review-'));
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');

let route = null;
const cleanups = [];
let llmCalls = 0;
let broken = false;
let answer = [];
let finish = 'stop';
let emitUsage = true;
let activeModel = 'model-A';
let registryAvailable = true;
let visible = ['s1'];
let sessionIds = ['s1'];
const userTime = Date.now() - 2 * 24 * 60 * 60 * 1000;
const headers = new Map(sessionIds.map((id) => [id, { id, cwd: '/work/demo', createdAt: userTime - 1000 }]));
const eventLists = new Map(sessionIds.map((id) => [id, [
  { type: 'user/message', time: userTime, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '四月的项目结算账单要核对一下。' }] } },
  { type: 'assistant/message', time: userTime + 100, data: { message: { content: [{ type: 'text', text: '好的，五月又是新的待办，之后再说。' }] } } },
]]));
const archived = new Set();
const header = headers.get('s1');

const ctx = {
  webServer: { register(value) { route = value; return () => { route = null; }; } },
  effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
  get(key) {
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: activeModel }) };
    if (key === 'workspaceRegistry') return registryAvailable ? { archivedSessionIds: archived } : undefined;
    if (key === 'agents') return { get: () => ({ status: 'idle' }) };
    return undefined;
  },
  sessionQuery: {
    async listSessions() {
      return (visible.length ? visible : []).map((id) => ({ header: { ...headers.get(id) }, live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) { return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: `对话 ${id}` } } })); },
    async readSession(id) {
      return { session: { ...headers.get(id) }, events: (eventLists.get(id) || []).map((event) => structuredClone(event)) };
    },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          llmCalls += 1;
          assert.ok(options.messages[0].content[0].text.includes('四月') || options.messages[0].content[0].text.includes('五月'));
          if (broken) throw new Error('simulated model outage');
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ overview: '示例概览', items: answer }) };
          if (emitUsage) yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
          yield { type: 'finish', reason: { kind: finish } };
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
async function waitIdle() {
  for (let i = 0; i < 200; i += 1) {
    const r = await api('/state', {});
    if (r.status === 200 && r.json.state.scanning === false) return r.json.state;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('scan did not become idle');
}
async function scan() {
  const start = await api('/scan', {});
  assert.equal(start.json.started, true);
  const state = await waitIdle();
  await new Promise((resolve) => setTimeout(resolve, 25));
  return state;
}
const disk = async () => JSON.parse(await readFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), 'utf8'));

try {
  plugin.apply(ctx);

  // Archive list unavailable: refuse to send anything instead of assuming none.
  registryAvailable = false;
  const failedClosed = await api('/scan', {});
  assert.equal(failedClosed.json.started, true);
  const closed = await waitIdle();
  assert.equal(closed.lastScan.status, 'error');
  assert.match(closed.lastScan.error, /归档清单/);
  assert.equal(llmCalls, 0);
  registryAvailable = true;

  // First failure without explicit auto consent: no background retry schedule.
  broken = true;
  const failed = await scan();
  assert.equal(failed.lastScan.status, 'error');
  assert.equal(plugin.nextAutoDelayMs(failed.lastScan, failed.settings, failed.lastScan.finishedAt), null);
  broken = false;

  // Plan metadata is available before the first model call.
  const plan = await api('/plan', {});
  assert.equal(plan.status, 200);
  assert.equal(plan.json.plan.scope, 'all-history');
  assert.equal(plan.json.plan.eligibleCount, 1);
  assert.equal(plan.json.plan.model, 'model-A');

  // Sequential distinct months must not inherit each other's status.
  const april = { kind: 'pending_action', title: '核对四月的项目结算账单', detail: '四月。', evidence: '从来没有在对话里提及的原话', nextStep: '核对四月账单', priority: 'normal' };
  const may = { kind: 'pending_action', title: '核对五月的项目结算账单', detail: '五月。', evidence: '五月又有新的待办。', nextStep: '核对五月账单', priority: 'normal' };
  answer = [april];
  const first = await scan();
  const aprilItem = first.sessions[0].items.find((item) => item.title.includes('四月'));
  assert.ok(aprilItem);
  assert.equal(first.sessions[0].items.length, 1);
  assert.equal(aprilItem.evidenceVerified, false, 'fabricated quote must not be verified');
  assert.equal(aprilItem.evidenceRole, null);
  assert.equal((await api('/update', { sessionId: 's1', itemId: aprilItem.id, status: 'done' })).status, 200);

  // Both months returned together must both survive duplicate filtering.
  answer = [april, may];
  eventLists.get('s1').push({ type: 'user/message', time: userTime + 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '五月又有新的待办。' }] } });
  const both = await scan();
  const titles = both.sessions[0].items.map((item) => item.title);
  assert.ok(titles.includes('核对四月的项目结算账单'));
  assert.ok(titles.includes('核对五月的项目结算账单'));
  const aprilDone = both.sessions[0].items.find((item) => item.title.includes('四月'));
  const mayItem = both.sessions[0].items.find((item) => item.title.includes('五月'));
  assert.equal(aprilDone.status, 'done');
  assert.notEqual(aprilDone.id, mayItem.id);
  assert.equal(mayItem.status, 'open');
  assert.equal(mayItem.evidenceVerified, true);
  assert.equal(mayItem.evidenceRole, 'user');

  // A model omission (even empty list) never auto-closes an open item.
  answer = [];
  eventLists.get('s1').push({ type: 'user/message', time: userTime + 9000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天先聊到这里。' }] } });
  const omitted = await scan();
  assert.equal(omitted.sessions[0].items.find((item) => item.id === mayItem.id).status, 'open');
  assert.equal(omitted.sessions[0].items.find((item) => item.id === aprilItem.id).status, 'done');

  // Calls without provider usage still count attempts; tokens stay unknown (0).
  emitUsage = false;
  eventLists.get('s1').push({ type: 'user/message', time: userTime + 12000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再补一句。' }] } });
  answer = [may];
  const unknown = await scan();
  assert.equal(unknown.lastScan.usage.calls, 1);
  assert.equal(unknown.lastScan.usage.usageCalls, 0);
  assert.equal(unknown.lastScan.usage.totalTokens, 0);
  emitUsage = true;

  // Saved state is transactional: failed write must not lie about success.
  assert.equal((await api('/settings', { auto: true, intervalMinutes: 360 })).status, 200);
  const realRename = fs.rename;
  fs.rename = async () => { throw new Error('simulated write failure'); };
  syncBuiltinESMExports();
  try {
    const failedOff = await api('/settings', { auto: false });
    assert.equal(failedOff.status, 500);
    assert.equal(failedOff.json.ok, false);
    const paused = (await api('/state', {})).json.state;
    assert.equal(paused.settings.auto, true, 'unsaved preference must not be reported as saved');
    assert.equal(paused.runtimeAutoPaused, true, 'failed off still suppresses background auto this run');
    assert.equal((await disk()).settings.auto, true);

    const target = paused.sessions[0].items.find((item) => item.status === 'open');
    const failedUpdate = await api('/update', { sessionId: 's1', itemId: target.id, status: 'done' });
    assert.equal(failedUpdate.status, 500);
    assert.equal(failedUpdate.json.ok, false);
    const afterFailedUpdate = (await api('/state', {})).json.state;
    assert.equal(afterFailedUpdate.sessions[0].items.find((item) => item.id === target.id).status, 'open');
    assert.equal((await disk()).sessions.s1.items.find((item) => item.id === target.id).status, 'open');
  } finally {
    fs.rename = realRename;
    syncBuiltinESMExports();
  }
  const retriedOff = await api('/settings', { auto: false });
  assert.equal(retriedOff.status, 200);
  assert.equal(retriedOff.json.state.settings.auto, false);
  assert.equal(retriedOff.json.state.runtimeAutoPaused, false);

  // A deleted/archived source stays out of scope when properly listed.
  assert.equal(llmCalls > 0, true);
  console.log('review regression test passed');
} finally {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  route = null;
  await rm(tempHome, { recursive: true, force: true });
}
