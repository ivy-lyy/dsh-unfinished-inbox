// An automatic retry after a failed pass must only retry failed conversations;
// new sessions wait for the normal cadence. A one-off manual scan without
// explicit auto consent must not create a background retry at all.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-autoretry-'));
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');
let route = null;
const cleanups = [];
let phase = 1;
let retryCallback = null;
const sent = [];
const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now;
const userTime = Date.now() - 3 * 24 * 60 * 60 * 1000;
const headerFor = (id) => ({ id, cwd: '/work/demo', createdAt: userTime - 1000 });
const ctx = {
  webServer: { register(value) { route = value; return () => { route = null; }; } },
  effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
  get(key) {
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake' }) };
    if (key === 'workspaceRegistry') return { archivedSessionIds: new Set() };
    if (key === 'agents') return { get: () => ({ status: 'idle' }) };
    return undefined;
  },
  sessionQuery: {
    async listSessions() {
      const ids = phase === 1 ? ['A'] : ['A', 'B'];
      return ids.map((id) => ({ header: headerFor(id), live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) { return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: `对话 ${id}` } } })); },
    async readSession(id) {
      return { events: [{ type: 'user/message', time: userTime, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `会话内容 ${id}` }] } }] };
    },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          const payload = JSON.parse(options.messages[0].content[0].text);
          sent.push([phase, payload.messages[0].text]);
          if (phase === 1) throw new Error('simulated outage');
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ items: [{ title: '四月的事项', evidence: `会话内容 ${payload.messages[0].text.split(' ').pop()}` }] }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  },
};
async function api(suffix, body) {
  const req = new PassThrough();
  req.method = 'POST'; req.url = `/unfinished-inbox/api${suffix}`;
  req.headers = { 'content-type': 'application/json', 'x-dsh-unfinished-inbox': '1' };
  req.end(JSON.stringify(body || {}));
  let output = '';
  const res = { statusCode: 0, headers: {}, setHeader() {}, get writableEnded() { return this.ended === true; }, end(chunk) { output += chunk || ''; this.ended = true; } };
  await route.handler(req, res);
  return { status: res.statusCode, json: JSON.parse(output) };
}
async function waitIdle() {
  for (let i = 0; i < 200; i += 1) {
    const r = await api('/state', {});
    if (r.status === 200 && r.json.state.scanning === false) return r.json.state;
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  throw new Error('scan did not become idle');
}
try {
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay > 590_000 && delay <= 600_000) { retryCallback = fn; return { unref() {} }; }
    return realSetTimeout(fn, delay, ...args);
  };
  plugin.apply(ctx);
  await api('/scan', {});
  const failed = await waitIdle();
  assert.equal(failed.lastScan.status, 'error');
  assert.equal(failed.settings.auto, false);
  assert.equal(retryCallback, null, 'a one-off failed scan without consent must not schedule a retry');

  assert.equal((await api('/settings', { auto: true, intervalMinutes: 360 })).status, 200);
  assert.equal(typeof retryCallback, 'function', 'explicit auto opt-in schedules the failed-pass retry');
  phase = 2;
  const later = realNow() + 10 * 60_000 + 5_000;
  Date.now = () => later;
  retryCallback();
  const retried = await waitIdle();
  await new Promise((resolve) => realSetTimeout(resolve, 25));
  assert.equal(retried.lastScan.status, 'ok');
  assert.deepEqual(sent, [[1, '会话内容 A'], [2, '会话内容 A']], 'new session B must wait for the normal cadence');
  assert.equal(retried.sessions.find((s) => s.sessionId === 'A').items.length, 1);
  assert.equal(retried.sessions.some((s) => s.sessionId === 'B'), false);
  console.log('auto retry test passed');
} finally {
  Date.now = realNow;
  globalThis.setTimeout = realSetTimeout;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  route = null;
  await rm(tempHome, { recursive: true, force: true });
}
