import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-test-'));
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');
const { parseModelJson } = plugin;

const awkward = parseModelJson('```json\n{"overview": "第一行\n第二行", "items": [{"kind":"unfinished","title":"测试", "detail":"a","evidence":"b","nextStep":"c","priority":"normal",},],}\n```');
assert.equal(awkward.overview, '第一行\n第二行');
assert.equal(awkward.items.length, 1);
assert.equal(parseModelJson('说明里有 {不是 JSON}，结果是 {"overview":"ok","items":[]} 完。').overview, 'ok');
assert.equal(parseModelJson('{“overview”:“引用”, “items”:[]}').overview, '引用');
assert.throws(() => parseModelJson('没有对象'), /无法解析|没有返回/);

const cleanups = [];
let route = null;
let llmCalls = 0;
let lastPromptText = '';
let retryPromptSeen = false;
const userTime = Date.now() - 3 * 24 * 60 * 60 * 1000;
const responses = [
  {
    overview: '方案还没拍板，两件后续动作也没落实。',
    items: [
      { kind: 'awaiting_approval', title: '确认首页改版方案', detail: 'AI 给了方案，等用户拍板。', evidence: '你确认后我开始改。', nextStep: '回复选定的方案', priority: 'high', priorityReason: '今天下午前', priorityQuote: '今天下午前必须确认首页方案' },
      { kind: 'pending_action', title: '整理旧文章链接', detail: '用户答应提供旧链接。', evidence: '旧链接我晚点整理给你。', nextStep: '把旧链接发给助手', priority: 'normal' },
      { kind: 'unfinished', title: '核对账单明细', detail: '说好要核对但一直没有下文。', evidence: '账单我回头核对一下', nextStep: '打开账单逐项核对', priority: 'low' },
    ],
  },
  {
    overview: '用户已确认方案，旧链接仍未给，新的收尾事项出现。',
    items: [
      { kind: 'pending_action', title: '确认新版首页方案', detail: '方案仍在等最终确认。', evidence: '你确认后我开始改。', nextStep: '回复选定的方案', priority: 'high', priorityReason: '今天下午前', priorityQuote: '今天下午前必须确认首页方案' },
      { kind: 'open_question', title: '确定发布时间', detail: '需要用户给出上线时间。', evidence: '你希望什么时候上线？', nextStep: '告诉助手期望上线日期', priority: 'normal' },
    ],
  },
];

const ctx = {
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
    return undefined;
  },
  sessionQuery: {
    async listSessions() {
      return [
        { header: { id: 'session-1', cwd: 'C:\\work\\demo', createdAt: userTime - 1000 } },
        { header: { id: 'subagent-1', origin: 'subagent', parentSession: 'session-1', createdAt: userTime - 1000 } },
      ];
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: id === 'session-1' ? '首页改版咨询' : '' } } }));
    },
    async readSession(id) {
      assert.equal(id, 'session-1');
      return {
        session: { id },
        events: [
          { type: 'user/message', time: userTime, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看看首页怎么改，给个方案。今天下午前必须确认首页方案。' }] } },
          { type: 'user/message', time: userTime + 50, data: { source: { kind: 'system' }, content: [{ type: 'text', text: '合成注入：文件已变更，不应出现在提取内容里。' }] } },
          { type: 'assistant/message', time: userTime + 100, data: { message: { content: [{ type: 'text', text: '方案 A 是……今天下午前必须确认首页方案，你确认后我开始改。旧链接我晚点整理给你。' }] } } },
          { type: 'user/message', time: userTime + 200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '账单我回头核对一下，先忙别的。' }] } },
        ],
      };
    },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          lastPromptText = options.messages[0].content[0].text;
          const callIndex = llmCalls;
          llmCalls += 1;
          if (callIndex === 1) retryPromptSeen = options.messages[0].content[0].text.includes('上次输出无法解析');
          const text = callIndex === 0
            ? '{"overview":"没有收尾","items":['
            : JSON.stringify(responses[Math.min(callIndex - 1, responses.length - 1)]);
          yield { type: 'reasoning-delta', index: 0, text: '不该被当成答案的思考' };
          yield { type: 'text-delta', index: 1, text };
          yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 20, outputTokens: 30, totalTokens: 150 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  },
};

plugin.apply(ctx);
assert.ok(route, 'web route should be registered');
assert.equal(route.kind, 'prefix');
assert.equal(route.path, '/unfinished-inbox/api');

async function api(suffix, body, options = {}) {
  const req = new PassThrough();
  req.method = options.method || 'POST';
  req.url = `/unfinished-inbox/api${suffix}`;
  req.headers = options.omitHeader ? { 'content-type': 'application/json' } : {
    'content-type': 'application/json',
    'x-dsh-unfinished-inbox': '1',
  };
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

async function waitForScan() {
  for (let i = 0; i < 100; i += 1) {
    const response = await api('/state', {});
    assert.equal(response.status, 200);
    if (!response.json.state.scanning && response.json.state.lastScan.status !== 'running' && response.json.state.lastScan.finishedAt) {
      return response.json.state;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('scan did not finish');
}

const denied = await api('/state', {}, { omitHeader: true });
assert.equal(denied.status, 403);

const empty = await api('/state', {});
assert.equal(empty.json.state.lastScan.status, 'never');

const started = await api('/scan', {});
assert.equal(started.status, 200);
assert.equal(started.json.ok, true);

const first = await waitForScan();
assert.equal(first.lastScan.status, 'ok');
assert.equal(first.lastScan.total, 1);
assert.equal(first.lastScan.processed, 1);
assert.equal(first.model.provider, 'fake-provider');
assert.equal(first.sessions.length, 1);
assert.equal(first.sessions[0].title, '首页改版咨询');
assert.equal(first.sessions[0].projectName, 'demo');
assert.equal(first.sessions[0].updatedAt, userTime + 200, 'sort time comes from the latest event, not the title');
assert.equal(first.sessions[0].items.length, 3);
assert.equal(first.totals.open, 3);
assert.equal(llmCalls, 2, 'malformed model output is retried once');
assert.equal(retryPromptSeen, true);
assert.equal(first.lastScan.usage.calls, 2, 'usage includes both the failed attempt and its retry');
assert.equal(first.lastScan.usage.usageCalls, 2);
assert.equal(first.lastScan.usage.totalTokens, 300);
assert.equal(first.lastScan.usage.inputTokens, 200);
assert.equal(first.lastScan.usage.cacheReadTokens, 40);
assert.equal(first.lastScan.usage.outputTokens, 60);
assert.equal(first.usage.calls, 2);
assert.equal(first.usage.usageCalls, 2);
assert.ok(!lastPromptText.includes('合成注入'), 'synthetic user messages must not be sent to the model');
assert.ok(lastPromptText.includes('帮我看看首页怎么改'));

const items = first.sessions[0].items;
const byTitle = (list, title) => list.find((item) => item.title === title);
assert.ok(byTitle(items, '确认首页改版方案'));
assert.equal(byTitle(items, '确认首页改版方案').evidenceVerified, true);
assert.equal(byTitle(items, '确认首页改版方案').evidenceRole, 'assistant');
assert.equal(byTitle(items, '确认首页改版方案').priority, 'high');
assert.equal(byTitle(items, '确认首页改版方案').priorityReason, '今天下午前');
assert.equal(byTitle(items, '确认首页改版方案').autoPriority, 'high');
assert.equal(byTitle(items, '确认首页改版方案').priorityOverride, null);
assert.equal(byTitle(items, '确认首页改版方案').priorityQuote, '今天下午前必须确认首页方案');
assert.equal(byTitle(items, '确认首页改版方案').priorityQuoteVerified, true);
assert.equal(byTitle(items, '确认首页改版方案').priorityQuoteRole, 'user');
assert.equal(byTitle(items, '核对账单明细').priorityReason, '', 'non-high items do not keep a red reason');
assert.equal(byTitle(items, '核对账单明细').evidenceRole, 'user');
const keepId = byTitle(items, '确认首页改版方案').id;
const doneId = byTitle(items, '整理旧文章链接').id;

const updated = await api('/update', { sessionId: 'session-1', itemId: doneId, status: 'done' });
assert.equal(updated.status, 200);
assert.equal(updated.json.state.totals.done, 1);

const secondStarted = await api('/scan', { force: true });
assert.equal(secondStarted.json.started, true);
const second = await waitForScan();
assert.equal(second.lastScan.status, 'ok');
assert.equal(llmCalls, 3);
const merged = second.sessions[0].items;
const confirmed = byTitle(merged, '确认新版首页方案');
assert.ok(confirmed, 'reworded title should still match');
assert.equal(confirmed.id, keepId, 'matched todo keeps its id');
assert.equal(confirmed.status, 'open');
assert.equal(byTitle(merged, '整理旧文章链接').status, 'done', 'completed todo stays completed');
assert.equal(byTitle(merged, '核对账单明细').status, 'open', 'a model omission must not close an open todo');
assert.equal(byTitle(merged, '确定发布时间').status, 'open');
assert.equal(second.totals.resolved, 0);
assert.equal(second.totals.open, 3);
assert.equal(second.totals.done, 1);
assert.equal(second.lastScan.usage.calls, 1);
assert.equal(second.lastScan.usage.usageCalls, 1);
assert.equal(second.lastScan.usage.totalTokens, 150);
assert.equal(second.usage.calls, 3, 'cumulative usage counts successful and failed calls');
assert.equal(second.usage.totalTokens, 450);

const restored = await api('/update', { sessionId: 'session-1', itemId: doneId, status: 'open' });
assert.equal(restored.json.state.totals.open, 4);
assert.equal(restored.json.state.totals.done, 0);

// Re-running without a change must not spend another model call.
const noWorkStart = await api('/scan', {});
assert.equal(noWorkStart.json.started, true);
const noWork = await waitForScan();
assert.equal(noWork.lastScan.total, 0);
assert.equal(llmCalls, 3);

const persisted = JSON.parse(await readFile(path.join(tempHome, 'unfinished-inbox', 'state.json'), 'utf8'));
assert.equal(persisted.sessions['session-1'].items.length, 4);
assert.equal(persisted.usage.calls, 3);
assert.equal(persisted.usage.totalTokens, 450);

const settingsOff = await api('/settings', { auto: false });
assert.equal(settingsOff.status, 200);
assert.equal(settingsOff.json.state.settings.auto, false);
assert.equal(settingsOff.json.state.settings.intervalMinutes, 360);
const settingsInvalid = await api('/settings', { intervalMinutes: 15 });
assert.equal(settingsInvalid.status, 400);
const settingsShort = await api('/settings', { auto: true, intervalMinutes: 60 });
assert.equal(settingsShort.status, 200);
assert.equal(settingsShort.json.state.settings.auto, true);
assert.equal(settingsShort.json.state.settings.intervalMinutes, 60);

for (const cleanup of cleanups.reverse()) cleanup();
route = null;
await rm(tempHome, { recursive: true, force: true });
console.log('host smoke test passed');
