// Work + personal paired scenario simulation.
//
// These tests use scripted model replies to verify the host contract and the
// prompt text. They are SIMULATION tests: they cannot prove that a real model
// will follow the prompt. Real-model acceptance is recorded separately in the
// acceptance notes and must use fresh fake/synthetic conversations.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'unfinished-inbox-scenarios-'));
process.env.DSH_HOME = tempHome;
const plugin = await import('../index.js');

let route = null;
const cleanups = [];
let capturedSystem = '';
let modelCalls = 0;
const now = Date.now();
const baseTime = now - 3 * 3_600_000;
const sessions = [
  {
    id: 'MIX', title: '混合工作与个人', project: 'mixed-project',
    texts: [
      '今晚八点前要抢车票，别忘了提醒我。',
      '下月15日前交客户简报，目前不急。',
      '客户催得急，但报价已交同事，我不用跟。',
      '朋友催得急，但营地他已经订好，我不用管。',
      '还缺我签字，财务才能打款。',
      '还缺我确认人数，大家才能订票。',
    ],
  },
  {
    id: 'IMPORTANT', title: '重要但不急', project: 'life-project',
    texts: [
      '下月15日前交年度方案，目前不急。',
      '相册很重要，但不急。',
    ],
  },
  {
    id: 'ACTIVITY', title: '活动日期', project: 'life-project',
    texts: ['周六去露营，周日看展。'],
  },
  {
    id: 'DUP', title: '同轮重复', project: 'work-project',
    texts: ['明早八点前必须确认车票。'],
  },
  {
    id: 'QUOTE', title: '引文约束', project: 'life-project',
    turns: [
      { role: 'user', text: '好的，这件事先不急。你之前说：\n“明早八点前\n必须确认车票”。' },
      { role: 'assistant', text: '你必须在明早八点前确认车票。' },
    ],
  },
];
const byId = new Map(sessions.map((session) => [session.id, session]));

const scripts = {
  '混合工作与个人': {
    overview: '车票和两处卡点要用户本人处理，远期简报保留。',
    items: [
      { kind: 'pending_action', title: '确认今晚要抢的车票', detail: '今晚八点前要抢票；设提醒不等于用户已经抢到。', evidence: '今晚八点前要抢车票', nextStep: '打开购票页面确认车票', priority: 'high', priorityReason: '今晚八点前', priorityQuote: '今晚八点前要抢车票', deadline: '今晚八点前' },
      { kind: 'pending_action', title: '交下月客户简报', detail: '下月15日前交，目前不急，保留日期但标普通。', evidence: '下月15日前交客户简报', nextStep: '列出简报提纲', priority: 'normal', priorityReason: '', priorityQuote: '', deadline: '下月15日前' },
      { kind: 'pending_action', title: '确认签字以便财务打款', detail: '还缺用户签字，财务才能打款。', evidence: '还缺我签字，财务才能打款', nextStep: '查看打款单并签字', priority: 'high', priorityReason: '财务等你签字', priorityQuote: '还缺我签字，财务才能打款', deadline: '' },
      { kind: 'pending_action', title: '确认人数以便大家订票', detail: '还缺用户确认人数，大家才能订票。', evidence: '还缺我确认人数，大家才能订票', nextStep: '数清人数并回复朋友', priority: 'high', priorityReason: '大家等你确认人数', priorityQuote: '还缺我确认人数，大家才能订票', deadline: '' },
    ],
  },
  '重要但不急': {
    overview: '年度方案远期，相册重要但不急。',
    items: [
      { kind: 'pending_action', title: '交年度方案', detail: '下月15日前交，目前不急。', evidence: '下月15日前交年度方案', nextStep: '列出年度方案大纲', priority: 'normal', priorityReason: '', priorityQuote: '', deadline: '下月15日前' },
      { kind: 'pending_action', title: '整理相册', detail: '重要但不急，没有明确完成期限。', evidence: '相册很重要，但不急', nextStep: '选出第一批照片', priority: 'normal', priorityReason: '', priorityQuote: '', deadline: '' },
    ],
  },
  '活动日期': {
    overview: '只提到活动安排，不是完成期限。',
    items: [
      { kind: 'pending_action', title: '准备周六露营', detail: '活动日期不是完成期限。', evidence: '周六去露营', nextStep: '确认是否参加露营', priority: 'normal', priorityReason: '', priorityQuote: '', deadline: '' },
      { kind: 'pending_action', title: '安排周日看展', detail: '活动日期不是完成期限。', evidence: '周日看展', nextStep: '确认是否去看展', priority: 'normal', priorityReason: '', priorityQuote: '', deadline: '' },
    ],
  },
  '同轮重复': {
    overview: '同一标题先普通后高优先，只保留更充分的一条。',
    items: [
      { kind: 'pending_action', title: '确认明早车票', detail: '模型的第一次判断。', evidence: '明早八点前必须确认车票', nextStep: '确认车票', priority: 'normal', priorityReason: '', priorityQuote: '', deadline: '' },
      { kind: 'pending_action', title: '确认明早车票', detail: '模型同轮第二次判断更充分。', evidence: '明早八点前必须确认车票', nextStep: '确认车票', priority: 'high', priorityReason: '明早发车前', priorityQuote: '明早八点前必须确认车票', deadline: '明早八点前' },
      { kind: 'pending_action', title: '确认早班车票', detail: '用省略号拼接的引文无效。', evidence: '早班车票', nextStep: '确认车票', priority: 'high', priorityReason: '明早发车前', priorityQuote: '明早八点前……必须确认车票', deadline: '明早八点前' },
    ],
  },
  '引文约束': {
    overview: '低信息量、否定表述、助手自拟期限和空泛理由都不能支撑红标。',
    items: [
      { kind: 'pending_action', title: '低信息量引文', detail: '引文只有“好的”。', evidence: '好的', nextStep: '确认', priority: 'high', priorityReason: '明早发车前', priorityQuote: '好的', deadline: '明早八点前' },
      { kind: 'pending_action', title: '否定表述引文', detail: '引文说先不急。', evidence: '这件事先不急', nextStep: '确认', priority: 'high', priorityReason: '明早发车前', priorityQuote: '这件事先不急', deadline: '' },
      { kind: 'pending_action', title: '助手转述的期限', detail: '只有助手说截止，用户没有亲口给截止。', evidence: '你必须在明早八点前确认车票', nextStep: '确认', priority: 'high', priorityReason: '明早发车前', priorityQuote: '你必须在明早八点前确认车票', deadline: '明早八点前' },
      { kind: 'pending_action', title: '用户原话含换行', detail: '原话跨行，应保存消息里的真实切片。', evidence: '明早八点前 必须确认车票', nextStep: '确认', priority: 'high', priorityReason: '明早发车前', priorityQuote: '明早八点前 必须确认车票', deadline: '明早八点前' },
      { kind: 'pending_action', title: '空泛理由', detail: '短理由只有“重要”。', evidence: '明早八点前 必须确认车票', nextStep: '确认', priority: 'high', priorityReason: '重要', priorityQuote: '明早八点前 必须确认车票', deadline: '' },
    ],
  },
};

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
      return sessions.map((session, index) => ({
        header: { id: session.id, cwd: `/demo/${session.project}`, createdAt: baseTime - 86_400_000 + index * 1000, updatedAt: baseTime + index * 1000 },
        live: false, persisted: true,
      }));
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({ status: 'fulfilled', value: { title: { title: byId.get(id).title } } }));
    },
    async readSession(id) {
      const session = byId.get(id);
      const turns = session.turns || session.texts.map((text) => ({ role: 'user', text }));
      return {
        session: { id },
        events: turns.map((turn, index) => (turn.role === 'assistant'
          ? { type: 'assistant/message', time: baseTime + index * 60_000, data: { message: { content: [{ type: 'text', text: turn.text }] } } }
          : { type: 'user/message', time: baseTime + index * 60_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: turn.text }] } })),
      };
    },
  },
  llm: {
    async prepareCall(config) {
      return {
        config,
        async *stream(options) {
          modelCalls += 1;
          if (!capturedSystem) capturedSystem = options.system || '';
          const raw = options.messages[0].content[0].text;
          const payload = JSON.parse(raw.replace(/\n\n上次输出无法解析[\s\S]*$/, ''));
          const script = scripts[payload.title] || { overview: '没有脚本。', items: [] };
          yield { type: 'text-delta', index: 0, text: JSON.stringify(script) };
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
function byTitle(state, title) {
  const session = state.sessions.find((entry) => entry.title === title);
  assert.ok(session, `session ${title} exists`);
  return session;
}
function itemOf(session, title) {
  const item = session.items.find((entry) => entry.title === title);
  assert.ok(item, `item ${title} exists in ${session.title}`);
  return item;
}

try {
  plugin.apply(ctx);
  const started = await api('/scan', {});
  assert.equal(started.status, 200);
  assert.equal(started.json.started, true);
  let state = null;
  for (let i = 0; i < 300; i += 1) {
    await sleep(10);
    const current = (await api('/state', {})).json.state;
    if (current.scanning === false && current.lastScan.status !== 'running' && current.lastScan.finishedAt) {
      state = current;
      break;
    }
  }
  assert.ok(state, 'scan completed');
  assert.equal(modelCalls, 5, 'one scripted reply per scenario conversation');

  // The prompt text itself must contain all four questions, both work/personal
  // expressions, the current-time instruction and the quote/date contract.
  for (const phrase of [
    '谁还要做什么', '现在还剩什么', '为什么值得保留', '现在值得优先处理',
    '周五前确认报价', '周五前确认露营装备', '还缺我签字', '还缺我确认人数',
    '年度方案很重要', '相册很重要', '客户催得急', '朋友催得急',
    '只提周六展会', '只提周六露营', '下月15日前交，目前不急', '今晚八点前抢车票',
    'priorityQuote', 'priorityReason', 'deadline', 'deadline 保留', 'atLocal', 'nowLocal', 'timeZone',
    '不要把历史对话里的“明天”当成整理当天的明天', '别人急不等于用户要求优先', '客户、老板',
    '助手自己建议的截止/紧急不能代替用户要求',
  ]) {
    assert.ok(capturedSystem.includes(phrase), `prompt must include: ${phrase}`);
  }

  // Mixed work + personal conversation: high only where a real near-term
  // deadline/blocker exists; delegated urgency is not turned into a card.
  const mixed = byTitle(state, '混合工作与个人');
  assert.equal(mixed.items.length, 4, 'only the four expected items are kept');
  const ticket = itemOf(mixed, '确认今晚要抢的车票');
  assert.equal(ticket.priority, 'high');
  assert.equal(ticket.priorityReason, '今晚八点前');
  assert.equal(ticket.priorityQuote, '今晚八点前要抢车票');
  assert.equal(ticket.priorityQuoteVerified, true);
  assert.equal(ticket.priorityQuoteRole, 'user');
  assert.equal(ticket.deadline, '今晚八点前');
  const briefing = itemOf(mixed, '交下月客户简报');
  assert.equal(briefing.priority, 'normal', 'a far-off work deadline is not red yet');
  assert.equal(briefing.deadline, '下月15日前', 'the far-off date is preserved as an ordinary label');
  assert.equal(briefing.priorityReason, '');
  assert.equal(briefing.priorityQuote, '');
  const sign = itemOf(mixed, '确认签字以便财务打款');
  const headcount = itemOf(mixed, '确认人数以便大家订票');
  assert.equal(sign.priority, 'high', 'work blocker is red');
  assert.equal(headcount.priority, 'high', 'personal blocker is red under the same standard');
  assert.equal(sign.priorityQuoteVerified, true);
  assert.equal(headcount.priorityQuoteVerified, true);
  assert.ok(sign.priorityReason.includes('财务'));
  assert.ok(headcount.priorityReason.includes('确认人数'));
  const mixedTitles = mixed.items.map((item) => item.title).join('\n');
  assert.equal(/报价|营地|客户催|朋友催/.test(mixedTitles), false, 'delegated urgent tasks must not become cards');

  // Important but not urgent: both work and personal stay normal; a future
  // date can be displayed without painting the card red.
  const important = byTitle(state, '重要但不急');
  const annual = itemOf(important, '交年度方案');
  const album = itemOf(important, '整理相册');
  assert.equal(annual.priority, 'normal');
  assert.equal(annual.deadline, '下月15日前');
  assert.equal(annual.priorityReason, '');
  assert.equal(annual.priorityQuote, '');
  assert.equal(album.priority, 'normal');
  assert.equal(album.priorityReason, '');
  assert.equal(album.deadline, '');

  // Activity dates are not completion deadlines; both stay ordinary.
  const activity = byTitle(state, '活动日期');
  assert.equal(activity.items.length, 2);
  for (const item of activity.items) {
    assert.equal(item.priority, 'normal');
    assert.equal(item.priorityReason, '');
    assert.equal(item.priorityQuote, '');
    assert.equal(item.deadline, '');
  }

  // Same-round duplicate: a later, better-supported high finding replaces the
  // earlier normal one instead of being silently dropped.
  const duplicate = byTitle(state, '同轮重复');
  assert.equal(duplicate.items.length, 2, 'identical items fold into one, while a distinct-title ellipsis copy stays downgraded');
  assert.equal(duplicate.items[0].priority, 'high');
  assert.equal(duplicate.items[0].autoPriority, 'high');
  assert.equal(duplicate.items[0].priorityReason, '明早发车前');
  assert.equal(duplicate.items[0].priorityQuoteVerified, true);
  assert.equal(duplicate.items[0].deadline, '明早八点前');
  const ellipsisCopy = itemOf(duplicate, '确认早班车票');
  assert.equal(ellipsisCopy.priority, 'normal', 'an ellipsis-joined quote is downgraded');
  assert.equal(ellipsisCopy.priorityReason, '');
  assert.equal(ellipsisCopy.priorityQuote, '');

  // Quote constraints: low-information quotes, explicit "not urgent" quotes,
  // assistant-suggested deadlines, and vague reasons cannot support red.
  const quote = byTitle(state, '引文约束');
  const trivial = itemOf(quote, '低信息量引文');
  assert.equal(trivial.priority, 'normal');
  assert.equal(trivial.priorityQuote, '');
  const negative = itemOf(quote, '否定表述引文');
  assert.equal(negative.priority, 'normal');
  assert.equal(negative.priorityReason, '');
  const assistantDeadline = itemOf(quote, '助手转述的期限');
  assert.equal(assistantDeadline.priority, 'normal', 'assistant-suggested deadline alone is not user priority');
  assert.equal(assistantDeadline.priorityQuote, '');
  const vagueReason = itemOf(quote, '空泛理由');
  assert.equal(vagueReason.priority, 'normal', 'a vague short label cannot support red even with a real deadline quote');
  assert.equal(vagueReason.priorityReason, '');
  const realQuote = itemOf(quote, '用户原话含换行');
  assert.equal(realQuote.priority, 'high');
  assert.equal(realQuote.priorityQuoteVerified, true);
  assert.equal(realQuote.priorityQuoteRole, 'user');
  assert.equal(realQuote.priorityQuote, '明早八点前\n必须确认车票', 'the stored quote is the actual source slice with its newline');

  console.log('work/personal scenario simulation test passed (scripted replies; not real-model acceptance)');
} finally {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  route = null;
  await rm(tempHome, { recursive: true, force: true });
}
