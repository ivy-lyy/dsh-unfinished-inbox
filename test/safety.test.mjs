// Safety/cost regression checks: consent gate for the first scan, cheap
// persisted-revision skipping, settings validation, and corrupt-state backup.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

let tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-safety-'));
const firstHome = tempHome;
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');
const { nextAutoDelayMs } = plugin;

// --- Pure scheduler rules ---------------------------------------------------
const T = 1_000_000_000;
assert.equal(nextAutoDelayMs({ status: 'never', finishedAt: null }, { auto: true, intervalMinutes: 360, consentedAt: T }, T), null, 'fresh install must await explicit first scan');
assert.equal(nextAutoDelayMs({ status: 'ok', finishedAt: T }, { auto: false, intervalMinutes: 360 }, T), null, 'off means off');
assert.equal(nextAutoDelayMs({ status: 'ok', finishedAt: T }, { auto: true, intervalMinutes: 360 }, T), null, 'legacy auto flag without explicit consent stays off');
assert.equal(nextAutoDelayMs({ status: 'ok', finishedAt: T }, { auto: true, intervalMinutes: 360, consentedAt: T }, T), 360 * 60_000, 'default cadence is six hours');
assert.equal(nextAutoDelayMs({ status: 'ok', finishedAt: T }, { auto: true, intervalMinutes: 60, consentedAt: T }, T + 30 * 60_000), 30 * 60_000);
assert.equal(nextAutoDelayMs({ status: 'error', finishedAt: T, failed: 1 }, { auto: true, intervalMinutes: 360, consentedAt: T }, T), 10 * 60_000, 'a failed pass retries after ten minutes');
assert.equal(nextAutoDelayMs({ status: 'ok', finishedAt: T }, { auto: true, intervalMinutes: 9999, consentedAt: T }, T), 360 * 60_000, 'unknown intervals normalize to six hours');

// --- Fake host --------------------------------------------------------------
let route = null;
const cleanups = [];
let readCalls = 0;
let titleCalls = 0;
let llmCalls = 0;
let revision = 'rev-1';
let sessionTitle = '示例对话';
let lastPrompt = '';
const usage = { inputTokens: 120, cacheReadTokens: 30, outputTokens: 40, totalTokens: 190 };
const userTime = Date.now() - 3 * 24 * 60 * 60 * 1000;
const events = [
  { type: 'user/message', time: userTime, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这件事我们回头再定。' }] } },
  { type: 'assistant/message', time: userTime + 100, data: { message: { content: [{ type: 'text', text: '好的，等你确认方案后我继续。' }] } } },
];
const header = { id: 'session-cache', cwd: '/work/demo', createdAt: userTime - 1000 };

function makeCtx() {
  return {
    webServer: {
      register(value) {
        route = value;
        return () => { route = null; };
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    },
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) };
      if (key === 'workspaceRegistry') return { archivedSessionIds: new Set() };
      if (key === 'agents') return { get: () => ({ status: 'idle' }) };
      if (key === 'sessionPersistence') {
        return {
          persistenceId: 'fake-store',
          async stat() { return { header: { ...header }, revision }; },
        };
      }
      return undefined;
    },
    sessionQuery: {
      async listSessions() {
        return [{ header: { ...header }, live: false, persisted: true }];
      },
      async readTitleSnapshots(ids) {
        titleCalls += ids.length;
        return ids.map(() => ({ status: 'fulfilled', value: { title: { title: sessionTitle } } }));
      },
      async readSession(id) {
        readCalls += 1;
        assert.equal(id, 'session-cache');
        return { session: { ...header }, events: events.map((event) => structuredClone(event)) };
      },
    },
    llm: {
      async prepareCall(config) {
        return {
          config,
          async *stream(options) {
            lastPrompt = options.messages[0].content[0].text;
            llmCalls += 1;
            yield {
              type: 'text-delta', index: 0,
              text: JSON.stringify({
                overview: '还有一件等你确认。',
                items: [{ kind: 'awaiting_approval', title: '确认示例方案', detail: '等用户确认。', evidence: '等你确认方案后我继续。', nextStep: '回复是否确认', priority: 'normal' }],
              }),
            };
            yield { type: 'usage', usage };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
  };
}

async function api(suffix, body) {
  const req = new PassThrough();
  req.method = 'POST';
  req.url = `/unfinished-inbox/api${suffix}`;
  req.headers = { 'content-type': 'application/json', 'x-dsh-unfinished-inbox': '1' };
  req.end(body === undefined ? '' : JSON.stringify(body));
  let output = '';
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    get writableEnded() { return this.ended === true; },
    end(chunk) { output += chunk || ''; this.ended = true; },
  };
  await route.handler(req, res);
  return { status: res.statusCode, json: JSON.parse(output) };
}

async function waitIdle() {
  for (let i = 0; i < 150; i += 1) {
    const r = await api('/state', {});
    if (r.status === 200 && r.json.state.scanning === false) return r.json.state;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('scan did not become idle');
}

function disposeAll() {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  route = null;
}

plugin.apply(makeCtx());
let initial = await api('/state', {});
assert.equal(initial.status, 200);
assert.equal(initial.json.state.lastScan.status, 'never');
assert.equal(initial.json.state.settings.auto, false, 'automatic checks are opt-in, not a default');
assert.equal(initial.json.state.settings.intervalMinutes, 360);
assert.equal(initial.json.state.lastScan.usage.calls, 0);
assert.equal(nextAutoDelayMs(initial.json.state.lastScan, initial.json.state.settings, Date.now()), null, 'first-run state has no auto schedule');
assert.ok(!JSON.stringify(initial.json.state).includes('cwd'), 'full local path is no longer exposed');

// Explicit manual first scan is the only way the model is called on a fresh install.
assert.equal((await api('/scan', {})).json.started, true);
let state = await waitIdle();
assert.equal(state.lastScan.status, 'ok');
assert.equal(readCalls, 1);
assert.equal(titleCalls, 1);
assert.equal(llmCalls, 1);
assert.equal(state.lastScan.total, 1);
assert.equal(state.lastScan.usage.calls, 1);
assert.equal(state.lastScan.usage.usageCalls, 1);
assert.equal(state.lastScan.usage.totalTokens, 190);
assert.equal(state.usage.calls, 1);
assert.ok(lastPrompt.includes('这件事我们回头再定。'));
assert.ok(!lastPrompt.includes('cwd'), 'prompt payload contains no cwd field');

// Same persisted revision + cold session: skip readSession, title fold and model.
await api('/scan', {});
state = await waitIdle();
assert.equal(state.lastScan.status, 'ok');
assert.equal(state.lastScan.total, 0);
assert.equal(readCalls, 1, 'unchanged persisted revision must not read the log');
assert.equal(titleCalls, 1, 'unchanged session must not fold its title');
assert.equal(llmCalls, 1, 'unchanged session must not call the model');
assert.equal(state.usage.calls, 1);

// Revision changes: now read once and call once; a title rename while revision stays same is also handled below.
revision = 'rev-2';
events.push({ type: 'user/message', time: userTime + 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我还是确认方案，请继续。' }] } });
sessionTitle = '示例对话（更新）';
await api('/scan', {});
state = await waitIdle();
assert.equal(state.lastScan.status, 'ok');
assert.equal(readCalls, 2);
assert.equal(titleCalls, 2);
assert.equal(llmCalls, 2);
assert.equal(state.lastScan.total, 1);
assert.equal(state.lastScan.usage.calls, 1);
assert.equal(state.lastScan.usage.inputTokens, 120, 'usage is disjoint input tokens');
assert.equal(state.lastScan.usage.cacheReadTokens, 30);
assert.equal(state.lastScan.usage.outputTokens, 40);
assert.equal(state.usage.calls, 2);
assert.equal(state.sessions[0].title, '示例对话（更新）');
assert.ok(!('cwd' in state.sessions[0]), 'public state exposes no local path');

const prefsOn = await api('/settings', { auto: true, intervalMinutes: 60 });
assert.equal(prefsOn.status, 200);
assert.equal(prefsOn.json.state.settings.auto, true);
assert.ok(prefsOn.json.state.settings.consentedAt > 0);
const prefs = await api('/settings', { auto: false });
assert.equal(prefs.status, 200);
assert.equal(prefs.json.state.settings.auto, false);
const badInterval = await api('/settings', { intervalMinutes: 7 });
assert.equal(badInterval.status, 400);
const persisted = JSON.parse(await readFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), 'utf8'));
assert.equal(persisted.settings.auto, false);
assert.ok(persisted.sessions['session-cache'].cacheKey.startsWith('fake-store\u0000rev-2'));
assert.equal(persisted.sessions['session-cache'].cwd, undefined);

// Disposal removes the route and leaves no active timers behind.
disposeAll();
const disposeShot = cleanups.length;

// Corrupt JSON is quarantined, never silently overwritten.
tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-corrupt-'));
process.env.DSH_HOME = tempHome;
const stateDir = path.join(tempHome, 'unfinished-inbox');
await mkdir(stateDir, { recursive: true });
await writeFile(path.join(stateDir, 'state.json'), '{"version":2,"sessions":{', 'utf8');
plugin.apply(makeCtx());
const afterCorrupt = await api('/state', {});
assert.equal(afterCorrupt.status, 200);
assert.equal(afterCorrupt.json.state.lastScan.status, 'never');
const files = await readdir(stateDir);
assert.ok(files.some((name) => name.startsWith('state.json.corrupt-')), `corrupt state must be quarantined, got: ${files.join(', ')}`);
disposeAll();
assert.equal(disposeShot, cleanups.length);

await rm(firstHome, { recursive: true, force: true });
await rm(tempHome, { recursive: true, force: true });
console.log('safety test passed');
