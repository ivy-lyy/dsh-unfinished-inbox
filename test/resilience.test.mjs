// Regression: a truncated model reply (finish kind max-tokens) is retried once
// with a higher output cap, and both attempts' usage is counted.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-resilience-'));
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');

let route = null;
const cleanups = [];
let llmCalls = 0;
let retryNoteSeen = false;
const userTime = Date.now() - 2 * 24 * 60 * 60 * 1000;
const header = { id: 'session-cut', cwd: '/work/demo', createdAt: userTime - 1000 };
const events = [
  { type: 'user/message', time: userTime, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把方案定下来。' }] } },
  { type: 'assistant/message', time: userTime + 100, data: { message: { content: [{ type: 'text', text: '你确认方案后我继续。' }] } } },
];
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
    async listSessions() { return [{ header: { ...header }, live: false, persisted: true }]; },
    async readTitleSnapshots(ids) { return ids.map(() => ({ status: 'fulfilled', value: { title: { title: '截断重试测试' } } })); },
    async readSession() { return { session: { ...header }, events: events.map((event) => structuredClone(event)) }; },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          const index = llmCalls;
          llmCalls += 1;
          if (index === 1) retryNoteSeen = options.messages[0].content[0].text.includes('达到长度上限');
          const text = index === 0
            ? '{"overview":"没写完","items":[{"kind":"unfinished","title":"确'
            : JSON.stringify({ overview: '已完整返回。', items: [{ kind: 'pending_action', title: '确认方案并继续', detail: '需要用户确认。', evidence: '你确认方案后我继续。', nextStep: '回复确认', priority: 'normal' }] });
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'usage', usage: { inputTokens: 200, outputTokens: index === 0 ? 2600 : 120 } };
          yield { type: 'finish', reason: { kind: index === 0 ? 'max-tokens' : 'stop' } };
        },
      };
    },
  },
};

plugin.apply(ctx);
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
assert.equal((await api('/scan', {})).json.started, true);
let state = null;
for (let i = 0; i < 150; i += 1) {
  const r = await api('/state', {});
  if (r.json.state.scanning === false) { state = r.json.state; break; }
  await new Promise((resolve) => setTimeout(resolve, 15));
}
assert.ok(state, 'scan should finish');
assert.equal(llmCalls, 2, 'max-tokens reply should be retried once');
assert.equal(retryNoteSeen, true, 'retry prompt should explain the length limit');
assert.equal(state.lastScan.status, 'ok');
assert.equal(state.lastScan.usage.calls, 2);
assert.equal(state.lastScan.usage.usageCalls, 2);
assert.equal(state.lastScan.usage.inputTokens, 400);
assert.equal(state.lastScan.usage.outputTokens, 2720);
assert.equal(state.lastScan.usage.totalTokens, 3120);
assert.equal(state.totals.open, 1);

for (const cleanup of cleanups.reverse()) cleanup();
assert.equal(route, null);
await rm(tempHome, { recursive: true, force: true });
console.log('resilience test passed');
