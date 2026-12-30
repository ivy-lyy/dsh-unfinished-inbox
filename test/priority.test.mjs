// Priority trust and manual control:
// - red requires a short reason AND a contiguous quote from the real messages
// - a missing, fabricated, low-information, or unsupported quote downgrades
// - the stored quote is the actual source slice, not the model's rewrite
// - the model's automatic judgment and the person's manual choice stay separate
// - old v0.4.x items migrate without changing their existing red flags
// - current time is sent to the model but never enters the content fingerprint
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-priority-'));
await mkdir(path.join(tempHome, 'unfinished-inbox'), { recursive: true });
const now = Date.now();
const header = {
  id: 'S',
  cwd: '/demo/alpha',
  createdAt: now - 86_400_000,
};
const legacyState = {
  version: 3,
  sessions: {
    LEGACY: {
      sessionId: 'LEGACY',
      title: '旧版对话',
      overview: '旧版数据，没有新字段。',
      projectName: 'alpha',
      createdAt: now - 100_000_000,
      updatedAt: now - 90_000_000,
      archived: false,
      status: 'ok',
      error: null,
      items: [
        { id: 'legacy-high', kind: 'pending_action', title: '旧版红标', detail: '', evidence: '旧', nextStep: '', priority: 'high', status: 'open', updatedAt: now - 90_000_000 },
        { id: 'legacy-normal', kind: 'pending_action', title: '旧版普通', detail: '', evidence: '旧', nextStep: '', priority: 'normal', status: 'doing', updatedAt: now - 90_000_000 },
      ],
    },
  },
  lastScan: {
    status: 'ok', startedAt: now - 2_000, finishedAt: now - 1_000,
    total: 0, processed: 0, extracted: 0, failed: 0, error: null,
    usage: { calls: 0, usageCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
  },
  model: null,
  settings: { auto: false, intervalMinutes: 360, consentedAt: null, scope: { mode: 'all', days: 30, project: '' } },
  usage: { calls: 0, usageCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
  lastNormalScanFinishedAt: now - 1_000,
  exclusions: {},
};
await writeFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), JSON.stringify(legacyState, null, 2), 'utf8');
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');

let route = null;
const cleanups = [];
const capturedPayloads = [];
let llmCalls = 0;
const QUOTE = '周五晚上之前一定要确认露营装备';
const modelItems = [
  {
    kind: 'pending_action', title: '确认带齐露营装备', detail: '需要用户本人确认。', evidence: QUOTE,
    nextStep: '核对帐篷、睡袋和防潮垫', priority: 'high', priorityReason: '周五晚上前',
    priorityQuote: QUOTE, deadline: '周五晚上前',
  },
  {
    kind: 'pending_action', title: '无原话的红标', detail: '只有空泛理由。', evidence: QUOTE,
    nextStep: '核对', priority: 'high', priorityReason: '很重要', deadline: '下周五',
  },
  {
    kind: 'pending_action', title: '编造原话的红标', detail: '引文不在对话里。', evidence: QUOTE,
    nextStep: '确认', priority: 'high', priorityReason: '财务等你签字',
    priorityQuote: '财务等你签字后才能打款', deadline: '今天下班前',
  },
  {
    kind: 'unfinished', title: '低优先杂项', detail: '顺口提的可选项。', evidence: QUOTE,
    nextStep: '有空再说', priority: 'low', priorityReason: '不该保留的理由',
    priorityQuote: '不在原文里的引文', deadline: '下月15日前',
  },
  {
    kind: 'pending_action', title: '普通但有日期', detail: '远期事项。', evidence: QUOTE,
    nextStep: '准备材料', priority: 'normal', deadline: '下月15日前',
  },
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
    async readTitleSnapshots(ids) {
      return ids.map(() => ({ status: 'fulfilled', value: { title: { title: '露营测试对话' } } }));
    },
    async readSession() {
      return {
        session: { ...header },
        events: [{
          type: 'user/message', time: now - 7_200_000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${QUOTE}，别忘了提醒我。` }] },
        }],
      };
    },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          llmCalls += 1;
          const raw = options.messages[0].content[0].text;
          capturedPayloads.push(JSON.parse(raw.replace(/\n\n上次输出无法解析[\s\S]*$/, '')));
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ overview: '测试优先级', items: modelItems }) };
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
async function scan(body) {
  const result = await api('/scan', body || {});
  assert.equal(result.status, 200);
  assert.equal(result.json.started, true);
  for (let i = 0; i < 300; i += 1) {
    await sleep(10);
    const state = (await api('/state', {})).json.state;
    if (state.scanning === false && state.lastScan.status !== 'running' && state.lastScan.finishedAt) return state;
  }
  throw new Error('scan did not finish');
}
function itemOf(state, sessionId, title) {
  const session = state.sessions.find((entry) => entry.sessionId === sessionId);
  assert.ok(session, `session ${sessionId} exists`);
  return session.items.find((item) => item.title === title);
}

try {
  plugin.apply(ctx);

  // Old data is migrated in memory without changing the old red decision.
  const initial = await api('/state', {});
  assert.equal(initial.status, 200);
  const oldHigh = initial.json.state.sessions.find((entry) => entry.sessionId === 'LEGACY').items.find((item) => item.id === 'legacy-high');
  assert.equal(oldHigh.priority, 'high', 'legacy red stays red after migration');
  assert.equal(oldHigh.autoPriority, 'high');
  assert.equal(oldHigh.priorityOverride, null);
  assert.equal(oldHigh.priorityQuote, '');
  assert.equal(oldHigh.priorityQuoteVerified, false);

  const planned = await api('/plan', {});
  assert.equal(planned.status, 200);
  let state = await scan({ planToken: planned.json.plan.token });
  assert.equal(llmCalls, 1);
  assert.ok(capturedPayloads.length === 1);

  const payload = capturedPayloads[0];
  assert.match(payload.timeContext.nowLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.ok(payload.timeContext.nowWeekday);
  assert.ok(payload.timeContext.timeZone);
  assert.match(payload.messages[0].atLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.ok(payload.messages[0].atWeekday);
  assert.ok(payload.startedAtLocal);
  assert.ok(payload.updatedAtLocal);

  const trusted = itemOf(state, 'S', '确认带齐露营装备');
  assert.equal(trusted.priority, 'high');
  assert.equal(trusted.autoPriority, 'high');
  assert.equal(trusted.priorityOverride, null);
  assert.equal(trusted.priorityReason, '周五晚上前');
  assert.equal(trusted.priorityQuote, QUOTE);
  assert.equal(trusted.priorityQuoteVerified, true);
  assert.equal(trusted.priorityQuoteRole, 'user');
  assert.equal(trusted.deadline, '周五晚上前');

  const noQuote = itemOf(state, 'S', '无原话的红标');
  assert.equal(noQuote.priority, 'normal', 'high without a quote is downgraded');
  assert.equal(noQuote.autoPriority, 'normal');
  assert.equal(noQuote.priorityReason, '');
  assert.equal(noQuote.priorityQuote, '');
  assert.equal(noQuote.priorityQuoteVerified, false);
  assert.equal(noQuote.deadline, '下周五', 'an unrelated ordinary date label survives downgrade');

  const fabricated = itemOf(state, 'S', '编造原话的红标');
  assert.equal(fabricated.priority, 'normal', 'a quote not found verbatim in one message is downgraded');
  assert.equal(fabricated.autoPriority, 'normal');
  assert.equal(fabricated.priorityReason, '');
  assert.equal(fabricated.priorityQuote, '');
  assert.equal(fabricated.deadline, '今天下班前');

  const low = itemOf(state, 'S', '低优先杂项');
  assert.equal(low.priority, 'low');
  assert.equal(low.autoPriority, 'low');
  assert.equal(low.priorityReason, '', 'low does not keep a red reason');
  assert.equal(low.priorityQuote, '', 'low does not keep a red quote');
  assert.equal(low.deadline, '下月15日前', 'deadline may be shown for low items');
  assert.equal(low.priorityQuoteVerified, false);

  const ordinary = itemOf(state, 'S', '普通但有日期');
  assert.equal(ordinary.priority, 'normal');
  assert.equal(ordinary.deadline, '下月15日前');
  assert.equal(ordinary.priorityReason, '');
  assert.equal(ordinary.priorityQuote, '');

  const diskAfterScan = JSON.parse(await readFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), 'utf8'));
  const diskTrusted = diskAfterScan.sessions.S.items.find((item) => item.title === '确认带齐露营装备');
  assert.equal(diskTrusted.priorityQuote, QUOTE);
  assert.equal(diskTrusted.priorityQuoteVerified, true);
  const diskLegacy = diskAfterScan.sessions.LEGACY.items.find((item) => item.id === 'legacy-high');
  assert.equal(diskLegacy.priority, 'high');
  assert.equal(diskLegacy.autoPriority, 'high');

  // A second scan whose payload now has a different timeContext must still see
  // the same content fingerprint and make no new model call.
  const unchanged = await scan({});
  assert.equal(llmCalls, 1, 'current-time context must not trigger re-scans of unchanged conversations');
  assert.equal(unchanged.lastScan.total, 0);

  const itemA = trusted;
  const itemB = noQuote;

  // Manual high wins over the model's current normal.
  const high = await api('/priority', { sessionId: 'S', itemId: itemB.id, mode: 'high' });
  assert.equal(high.status, 200);
  let manualHigh = itemOf(high.json.state, 'S', '无原话的红标');
  assert.equal(manualHigh.priority, 'high');
  assert.equal(manualHigh.autoPriority, 'normal');
  assert.equal(manualHigh.priorityOverride, 'high');

  // Manual normal wins over the model's current high, while auto evidence stays for the conflict note.
  const normal = await api('/priority', { sessionId: 'S', itemId: itemA.id, mode: 'normal' });
  assert.equal(normal.status, 200);
  const manualNormal = itemOf(normal.json.state, 'S', '确认带齐露营装备');
  assert.equal(manualNormal.priority, 'normal');
  assert.equal(manualNormal.autoPriority, 'high');
  assert.equal(manualNormal.priorityOverride, 'normal');
  assert.equal(manualNormal.priorityQuote, QUOTE);
  assert.equal(manualNormal.priorityQuoteVerified, true);
  assert.equal(normal.json.state.sessions.find((entry) => entry.sessionId === 'S').items[0].id, itemB.id, 'effective priority drives ordering');

  const invalid = await api('/priority', { sessionId: 'S', itemId: itemA.id, mode: 'low' });
  assert.equal(invalid.status, 400);
  assert.equal(itemOf((await api('/state', {})).json.state, 'S', '确认带齐露营装备').priorityOverride, 'normal');

  // A force re-scan updates automatic facts but must preserve both manual choices.
  state = await scan({ force: true });
  assert.equal(llmCalls, 2);
  const afterScanA = itemOf(state, 'S', '确认带齐露营装备');
  assert.equal(afterScanA.autoPriority, 'high');
  assert.equal(afterScanA.priorityOverride, 'normal');
  assert.equal(afterScanA.priority, 'normal');
  assert.equal(afterScanA.priorityQuoteVerified, true);
  assert.equal(afterScanA.priorityReason, '周五晚上前');
  const afterScanB = itemOf(state, 'S', '无原话的红标');
  assert.equal(afterScanB.autoPriority, 'normal');
  assert.equal(afterScanB.priorityOverride, 'high');
  assert.equal(afterScanB.priority, 'high');
  assert.equal(afterScanB.priorityReason, '');

  const restored = await api('/priority', { sessionId: 'S', itemId: itemA.id, mode: 'auto' });
  assert.equal(restored.status, 200);
  const autoA = itemOf(restored.json.state, 'S', '确认带齐露营装备');
  assert.equal(autoA.priorityOverride, null);
  assert.equal(autoA.priority, 'high');
  assert.equal(autoA.autoPriority, 'high');

  const restoredB = await api('/priority', { sessionId: 'S', itemId: itemB.id, mode: 'auto' });
  assert.equal(restoredB.status, 200);
  const autoB = itemOf(restoredB.json.state, 'S', '无原话的红标');
  assert.equal(autoB.priorityOverride, null);
  assert.equal(autoB.priority, 'normal');

  // A failed priority write must roll back in memory and leave the disk file
  // intact. Block the atomic rename by temporarily replacing the state file
  // with a directory, then restore the original file.
  const statePath = path.join(tempHome, 'unfinished-inbox', 'state.json');
  const heldStatePath = path.join(tempHome, 'unfinished-inbox', 'state.hold.json');
  await rename(statePath, heldStatePath);
  await mkdir(statePath);
  try {
    const failedPriority = await api('/priority', { sessionId: 'S', itemId: itemA.id, mode: 'normal' });
    assert.equal(failedPriority.status, 500);
    const afterFailure = await api('/state', {});
    const failedA = itemOf(afterFailure.json.state, 'S', '确认带齐露营装备');
    assert.equal(failedA.priorityOverride, null, 'failed priority save rolls back override');
    assert.equal(failedA.priority, 'high', 'failed priority save rolls back effective priority');
  } finally {
    await rm(statePath, { recursive: true, force: true });
    await rename(heldStatePath, statePath);
  }

  const finalDisk = JSON.parse(await readFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), 'utf8'));
  const finalA = finalDisk.sessions.S.items.find((item) => item.title === '确认带齐露营装备');
  assert.equal(finalA.priorityOverride, null);
  assert.equal(finalA.priority, 'high');
  assert.equal(finalA.priorityQuote, QUOTE);
  const finalLegacy = finalDisk.sessions.LEGACY.items.find((item) => item.id === 'legacy-high');
  assert.equal(finalLegacy.priority, 'high');
  assert.equal(finalLegacy.priorityOverride, null);

  console.log('priority trust and manual control test passed');
} finally {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  route = null;
  await rm(tempHome, { recursive: true, force: true });
}
