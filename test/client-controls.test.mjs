// Client interaction test for v0.4.2: a tiny React-compatible renderer drives
// the real client.js against a mocked fetch. No browser, no DSH, no network,
// no real conversations and no model calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';

// ---------------------------------------------------------------------------
// Browser globals expected by client.js (module executes on import).
// ---------------------------------------------------------------------------
let capturedModule = null;
globalThis.window = { __ModuleLoader__: { load(mod) { capturedModule = mod; } } };
globalThis.document = {
  hidden: false,
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
  getElementById() { return null; },
  createElement() { return { style: {}, setAttribute() {}, textContent: '' }; },
  head: { appendChild() {} },
};
const storedPrefs = new Map();
globalThis.localStorage = {
  getItem(key) { return storedPrefs.has(key) ? storedPrefs.get(key) : null; },
  setItem(key, value) { storedPrefs.set(key, String(value)); },
};
const realFetch = globalThis.fetch;
await import('../client.js');
assert.ok(capturedModule && typeof capturedModule.factory === 'function', 'client module registered');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Minimal hooks renderer: supports the subset used by client.js.
// ---------------------------------------------------------------------------
function createMiniReact() {
  const instances = new Map();
  let rootElement = null;
  let latestTree = null;
  let seen = new Set();
  let current = null;
  let hookIndex = 0;
  let scheduled = false;

  function h(type, props, ...children) {
    const copy = Object.assign({}, props || {});
    if (children.length === 1) copy.children = children[0];
    else if (children.length > 1) copy.children = children;
    return { type, props: copy };
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; renderRoot(); });
  }
  function useState(initial) {
    const inst = current;
    const index = hookIndex++;
    if (!inst.hooks[index]) inst.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
    const slot = inst.hooks[index];
    return [slot.value, function (next) {
      const value = typeof next === 'function' ? next(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      schedule();
    }];
  }
  function depsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    return a.every((value, index) => Object.is(value, b[index]));
  }
  function useMemo(factory, deps) {
    const inst = current;
    const index = hookIndex++;
    const prev = inst.hooks[index];
    if (prev && prev.deps && deps && depsEqual(deps, prev.deps)) return prev.value;
    const value = factory();
    inst.hooks[index] = { value, deps: deps ? deps.slice() : null };
    return value;
  }
  function useCallback(fn, deps) { return useMemo(() => fn, deps); }
  function useRef(initial) {
    const inst = current;
    const index = hookIndex++;
    if (!inst.hooks[index]) inst.hooks[index] = { current: initial };
    return inst.hooks[index];
  }
  function useEffect(create, deps) {
    const inst = current;
    const index = hookIndex++;
    inst.pending.push({ index, create, deps: deps ? deps.slice() : null });
  }

  function renderNode(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      return node.map((child, index) => renderNode(child, path + '[' + index + ']')).filter((child) => child !== null);
    }
    if (typeof node !== 'object' || !node.type) return null;
    if (typeof node.type === 'function') {
      const name = node.type.name || 'Component';
      const keyProp = node.props && node.props.key != null ? ':' + node.props.key : '';
      const key = path + '/' + name + keyProp;
      let inst = instances.get(key);
      if (!inst) {
        inst = { key, hooks: [], effects: new Map(), pending: [] };
        instances.set(key, inst);
      }
      seen.add(key);
      inst.pending = [];
      const prevCurrent = current;
      const prevIndex = hookIndex;
      current = inst;
      hookIndex = 0;
      let output;
      try {
        output = node.type(node.props || {});
      } finally {
        current = prevCurrent;
        hookIndex = prevIndex;
      }
      return renderNode(output, key + '>');
    }
    // Keep the original child positions (React counts a null placeholder as a
    // position). Conditional siblings appearing must not remount later
    // components such as OnboardingState.
    const rawChildren = Array.isArray(node.props ? node.props.children : undefined)
      ? node.props.children
      : [node.props ? node.props.children : undefined];
    const rendered = [];
    rawChildren.forEach((child, index) => {
      const out = renderNode(child, path + '.' + index);
      if (Array.isArray(out)) rendered.push(...out.filter((entry) => entry !== null));
      else if (out !== null) rendered.push(out);
    });
    return { tag: node.type, props: node.props || {}, children: rendered };
  }

  function commitEffects() {
    for (const [key, inst] of [...instances]) {
      if (seen.has(key)) continue;
      for (const effect of inst.effects.values()) {
        if (typeof effect.cleanup === 'function') {
          try { effect.cleanup(); } catch { /* ignore */ }
        }
      }
      instances.delete(key);
    }
    for (const key of seen) {
      const inst = instances.get(key);
      const previous = inst.effects;
      const next = new Map();
      const used = new Set();
      for (const effect of inst.pending) {
        used.add(effect.index);
        const old = previous.get(effect.index);
        if (old && old.deps && effect.deps && depsEqual(effect.deps, old.deps)) {
          next.set(effect.index, old);
          continue;
        }
        if (old && typeof old.cleanup === 'function') {
          try { old.cleanup(); } catch { /* ignore */ }
        }
        const cleanup = effect.create();
        next.set(effect.index, { deps: effect.deps, cleanup });
      }
      for (const [index, old] of previous) {
        if (!used.has(index) && typeof old.cleanup === 'function') {
          try { old.cleanup(); } catch { /* ignore */ }
        }
      }
      inst.effects = next;
    }
    seen = new Set();
  }

  function renderRoot() {
    if (!rootElement) return;
    seen = new Set();
    latestTree = renderNode(rootElement, 'root');
    commitEffects();
  }

  return {
    h, createElement: h, useState, useEffect, useMemo, useRef, useCallback,
    mount(element) {
      rootElement = element;
      renderRoot();
      return latestTree;
    },
    unmount() {
      for (const inst of instances.values()) {
        for (const effect of inst.effects.values()) {
          if (typeof effect.cleanup === 'function') {
            try { effect.cleanup(); } catch { /* ignore */ }
          }
        }
      }
      instances.clear();
      rootElement = null;
      latestTree = null;
    },
    tree() { return latestTree; },
  };
}

// ---------------------------------------------------------------------------
// Tiny query helpers over the rendered host tree.
// ---------------------------------------------------------------------------
function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  return (node.children || []).map(textOf).join('');
}
function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  (node.children || []).forEach((child) => walk(child, fn));
}
function findAll(tree, predicate) {
  const output = [];
  walk(tree, (node) => { if (node.tag && predicate(node)) output.push(node); });
  return output;
}
function byClass(tree, className) {
  return findAll(tree, (node) => (' ' + String(node.props.className || '') + ' ').includes(' ' + className + ' '));
}
function buttonByText(tree, label) {
  return findAll(tree, (node) => node.tag === 'button' && textOf(node).includes(label));
}
function oneButton(tree, label) {
  const list = buttonByText(tree, label);
  assert.ok(list.length >= 1, 'button not found: ' + label + ' in:\n' + textOf(tree).slice(0, 400));
  return list[0];
}
function buttonByAria(tree, label) {
  return findAll(tree, (node) => node.tag === 'button' && node.props['aria-label'] === label);
}
function oneButtonByAria(tree, label) {
  const list = buttonByAria(tree, label);
  assert.ok(list.length >= 1, 'aria button not found: ' + label + ' in:\n' + textOf(tree).slice(0, 400));
  return list[0];
}
function resetPrefs() {
  storedPrefs.clear();
}
async function waitFor(fn, label, timeout = 1500) {
  const start = Date.now();
  for (;;) {
    let value;
    try { value = fn(); } catch { value = null; }
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('timed out waiting for ' + label + '\n' + textOf(harness.tree()).slice(0, 500));
    await sleep(5);
  }
}
const event = (extra) => Object.assign({ stopPropagation() {}, preventDefault() {}, target: {} }, extra || {});

// ---------------------------------------------------------------------------
// Mock host.
// ---------------------------------------------------------------------------
function makeState(overrides) {
  const base = {
    scanning: false,
    lastScan: {
      status: 'never', startedAt: null, finishedAt: null, total: 0, processed: 0, extracted: 0,
      failed: 0, error: null,
      usage: { calls: 0, usageCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    },
    model: null,
    settings: { auto: false, intervalMinutes: 360, consentedAt: null, scope: { mode: 'all', days: 30, project: '' } },
    runtimeAutoPaused: false,
    usage: { calls: 0, usageCalls: 0, totalTokens: 0 },
    exclusions: [],
    totals: { open: 0, doing: 0, done: 0, dismissed: 0, resolved: 0 },
    errors: [],
    sessions: [],
  };
  return Object.assign(base, overrides || {});
}

function createServer(initialState, handlers) {
  const calls = [];
  let state = initialState;
  let main = null;
  const hooks = Object.assign({}, handlers || {});
  async function fetchMock(url, options) {
    const path = String(url).replace('/unfinished-inbox/api', '');
    const body = options && options.body ? JSON.parse(options.body) : {};
    calls.push({ path, body });
    let handler = hooks[path];
    if (!handler) {
      if (path === '/state') handler = async () => ({ status: 200, body: { ok: true, state: main.get() } });
      else throw new Error('unexpected fetch ' + path);
    }
    const result = await handler({ path, body, state: main.get(), set(next) { state = next; } });
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  }
  main = {
    get: () => state,
    set: (next) => { state = next; },
    calls,
    setHandler(path, fn) { hooks[path] = fn; },
    callsTo: (path) => calls.filter((call) => call.path === path),
  };
  return { fetchMock, main };
}

let harness = null;
const mounted = [];
async function boot(server) {
  globalThis.fetch = server.fetchMock;
  const mini = createMiniReact();
  const plugin = capturedModule.factory((name) => {
    assert.equal(name, 'react');
    return mini;
  });
  let MainPanel = null;
  const ctx = {
    slots: {
      inject(name, fn) { fn(); },
      register(meta, component) {
        if (meta.name === 'main') MainPanel = component;
      },
    },
    on() {},
  };
  plugin.apply(ctx);
  assert.ok(MainPanel, 'main panel registered');
  harness = mini;
  mini.mount(mini.h(MainPanel, {}));
  mounted.push(mini);
  return mini;
}
async function shutdown() {
  for (const mini of mounted.splice(0).reverse()) mini.unmount();
  await sleep(5);
  globalThis.fetch = realFetch;
}

try {
  // =========================================================================
  // 1. Onboarding: plan loading gates Start; scope change reloads the plan;
  //    Start sends the approved token; a 409 asks for a new confirmation.
  // =========================================================================
  {
    let releasePlan;
    let gate = new Promise((resolve) => { releasePlan = resolve; });
    const planAll = {
      scope: 'all-history', range: { mode: 'all', days: 30, project: '' }, scopeLabel: '全部历史对话',
      totalTopLevel: 3, scopedCount: 3, eligibleCount: 2, projects: ['alpha', 'beta'],
      provider: 'acme', model: 'model-x', token: 'tok-1',
    };
    const planDays = {
      scope: 'days-7', range: { mode: 'days', days: 7, project: '' }, scopeLabel: '最近 7 天新建的对话',
      totalTopLevel: 3, scopedCount: 1, eligibleCount: 1, projects: ['alpha', 'beta'],
      provider: 'acme', model: 'model-x', token: 'tok-2',
    };
    let currentPlan = planAll;
    const server = createServer(makeState(), {
      '/plan': async () => { if (gate) await gate; return { status: 200, body: { ok: true, plan: currentPlan } }; },
      '/settings': async ({ body, state, set }) => {
        if (body.scope) {
          const next = makeState({ ...state, settings: { ...state.settings, scope: body.scope } });
          set(next);
          return { status: 200, body: { ok: true, state: next } };
        }
        if (body.auto === true) {
          const next = makeState({ ...state, settings: { ...state.settings, auto: true, consentedAt: Date.now() } });
          set(next);
          return { status: 200, body: { ok: true, state: next } };
        }
        return { status: 400, body: { ok: false, error: 'unexpected settings' } };
      },
      '/scan': async ({ state, set }) => {
        const next = makeState({ ...state, scanning: true, lastScan: { ...state.lastScan, status: 'running', startedAt: Date.now() } });
        set(next);
        return { status: 200, body: { ok: true, started: true, state: next } };
      },
    });
    const mini = await boot(server);
    await waitFor(() => mini.tree() && textOf(mini.tree()).includes('正在读取整理范围'), 'plan loading');
    let startButton = oneButton(mini.tree(), '开始整理我的对话');
    assert.equal(startButton.props.disabled, true, 'Start must be disabled while the plan is loading');
    assert.equal(server.main.callsTo('/scan').length, 0);

    releasePlan();
    await waitFor(() => {
      const button = buttonByText(mini.tree(), '开始整理我的对话')[0];
      return button && button.props.disabled === false;
    }, 'plan loaded');
    const hintText = textOf(mini.tree());
    assert.ok(hintText.includes('范围：全部历史对话'), 'range label is shown');
    assert.ok(hintText.includes('本次最多检查 2 段可用对话'), 'eligible count is shown');
    assert.ok(hintText.includes('acme / model-x'), 'model is shown');
    assert.ok(hintText.includes('不含已归档、正在运行和已排除'), 'exclusions are explained');

    // Change the scope before starting: save scope, then reload the plan.
    gate = null;
    currentPlan = planDays;
    const scopeSelect = findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '整理范围')[0];
    assert.ok(scopeSelect, 'onboarding scope selector present');
    scopeSelect.props.onChange(event({ target: { value: 'days:7' } }));
    await waitFor(() => server.main.callsTo('/settings').length === 1, 'scope settings saved');
    assert.deepEqual(server.main.callsTo('/settings')[0].body, { scope: { mode: 'days', days: 7, project: '' } });
    await waitFor(() => textOf(mini.tree()).includes('范围：最近 7 天新建的对话'), 'new plan preview');
    await waitFor(() => server.main.callsTo('/plan').length === 2, 'plan re-fetched after scope change');
    assert.ok(textOf(mini.tree()).includes('本次最多检查 1 段可用对话'));
    startButton = oneButton(mini.tree(), '开始整理我的对话');
    assert.equal(startButton.props.disabled, false);

    // Opt into automatic sorting and start: the final choice travels with
    // /scan together with the exact token from the last preview. Nothing is
    // saved before the start is confirmed by the host.
    const checkbox = findAll(mini.tree(), (node) => node.tag === 'input' && node.props.type === 'checkbox')[0];
    assert.ok(checkbox, 'auto consent checkbox present');
    assert.equal(checkbox.props.checked, false, 'auto sorting is not pre-checked');
    checkbox.props.onChange(event({ target: { checked: true } }));
    await sleep(10);
    oneButton(mini.tree(), '开始整理我的对话').props.onClick(event());
    await waitFor(() => server.main.callsTo('/scan').length === 1, 'scan started');
    const settingsCalls = server.main.callsTo('/settings');
    assert.equal(settingsCalls.length, 1, 'auto consent is not saved before a valid start');
    const scanCall = server.main.callsTo('/scan')[0];
    assert.deepEqual(scanCall.body, { planToken: 'tok-2', auto: true, intervalMinutes: 360 });
    await sleep(20);
    mini.unmount();
    await shutdown();
  }

  // 1b. A 409 (plan changed) surfaces the message, disables Start while the
  //     First-run conversation picker: metadata-only list lets the person
  //     exclude an unscanned conversation before anything is sent.
  {
    let planCalls = 0;
    let candidates = [
      { sessionId: 'A', title: '普通对话', projectName: 'alpha', createdAt: Date.now() - 86400000, excluded: false, running: false, eligible: true },
      { sessionId: 'B', title: '私人对话', projectName: 'alpha', createdAt: Date.now() - 3600000, excluded: false, running: false, eligible: true },
    ];
    const makePlan = (token, eligibleCount) => ({
      ok: true,
      plan: {
        scope: 'all-history', range: { mode: 'all', days: 30, project: '' }, scopeLabel: '全部历史对话',
        totalTopLevel: 2, scopedCount: 2, eligibleCount, projects: ['alpha'],
        provider: 'acme', model: 'model-x', token,
      },
    });
    const server = createServer(makeState(), {
      '/plan': async () => {
        planCalls += 1;
        const excludedCount = candidates.filter((entry) => entry.excluded).length;
        return { status: 200, body: makePlan(planCalls === 1 ? 'tok-P1' : 'tok-P2', 2 - excludedCount) };
      },
      '/candidates': async () => ({
        status: 200,
        body: {
          ok: true, scope: 'all-history', scopeLabel: '全部历史对话', total: candidates.length,
          excludedCount: candidates.filter((entry) => entry.excluded).length,
          candidates: candidates.map((entry) => ({ ...entry })),
        },
      }),
      '/exclude': async ({ body }) => {
        candidates = candidates.map((entry) => entry.sessionId === body.sessionId
          ? { ...entry, excluded: body.excluded, eligible: !body.excluded }
          : entry);
        return { status: 200, body: { ok: true, state: makeState({ exclusions: candidates.filter((e) => e.excluded).map((e) => ({ sessionId: e.sessionId, title: e.title, at: Date.now() })) }) } };
      },
      '/scan': async () => ({ status: 200, body: { ok: true, started: true, state: makeState({ scanning: true, lastScan: { status: 'running', startedAt: Date.now(), finishedAt: null, total: 1, processed: 0, extracted: 0, failed: 0, error: null, usage: { calls: 0, usageCalls: 0, totalTokens: 0 } } }) } }),
    });
    const mini = await boot(server);
    await waitFor(() => buttonByText(mini.tree(), '开始整理我的对话')[0]?.props.disabled === false, 'picker plan');
    oneButton(mini.tree(), '查看并选择本次要整理的对话').props.onClick(event());
    await waitFor(() => {
      const text = textOf(mini.tree());
      return text.includes('本次要整理的对话') && text.includes('普通对话') && text.includes('私人对话');
    }, 'candidate list loaded');
    assert.ok(textOf(mini.tree()).includes('范围内 2 段 · 已排除 0 段'));
    assert.ok(textOf(mini.tree()).includes('只读取标题、项目和创建时间'));
    const privateCheckbox = findAll(mini.tree(), (node) => node.tag === 'input' && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').includes('私人对话'))[0];
    assert.ok(privateCheckbox, 'private conversation checkbox present');
    assert.equal(privateCheckbox.props.checked, true);
    privateCheckbox.props.onChange(event({ target: { checked: false } }));
    await waitFor(() => server.main.callsTo('/exclude').length === 1, 'pre-scan exclusion posted');
    assert.deepEqual(server.main.callsTo('/exclude')[0].body, { sessionId: 'B', excluded: true });
    await waitFor(() => planCalls === 2, 'plan reloaded after pre-scan exclusion');
    await waitFor(() => textOf(mini.tree()).includes('范围内 2 段 · 已排除 1 段'), 'candidate list refreshed');
    await waitFor(() => buttonByText(mini.tree(), '开始整理我的对话')[0]?.props.disabled === false, 'start re-enabled with new plan');
    const textAfter = textOf(mini.tree());
    assert.ok(textAfter.includes('本次最多检查 1 段可用对话'));
    const privateAfter = findAll(mini.tree(), (node) => node.tag === 'input' && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').includes('私人对话'))[0];
    assert.equal(privateAfter.props.checked, false);
    assert.equal(privateAfter.props.disabled, false);
    oneButton(mini.tree(), '开始整理我的对话').props.onClick(event());
    await waitFor(() => server.main.callsTo('/scan').length === 1, 'scan started after choosing');
    assert.deepEqual(server.main.callsTo('/scan')[0].body, { planToken: 'tok-P2', auto: false, intervalMinutes: 360 });
    mini.unmount();
    await shutdown();
  }

  // 1c. A 409 (plan changed) surfaces the message, disables Start while the
  //     new preview loads, and never starts a scan with the stale token.
  {
    let planCount = 0;
    let secondGate = null;
    let releaseSecond;
    const server = createServer(makeState(), {
      '/plan': async () => {
        planCount += 1;
        if (planCount === 1) {
          return { status: 200, body: { ok: true, plan: { scope: 'all-history', range: { mode: 'all', days: 30, project: '' }, scopeLabel: '全部历史对话', scopedCount: 1, eligibleCount: 1, model: 'm', provider: 'p', projects: [], token: 'stale' } } };
        }
        if (planCount === 2) {
          secondGate = new Promise((resolve) => { releaseSecond = resolve; });
          await secondGate;
        }
        return { status: 200, body: { ok: true, plan: { scope: 'all-history', range: { mode: 'all', days: 30, project: '' }, scopeLabel: '全部历史对话', scopedCount: 2, eligibleCount: 2, model: 'm2', provider: 'p', projects: [], token: 'fresh' } } };
      },
      '/scan': async () => ({
        status: 409,
        body: {
          ok: false, started: false, code: 'plan-changed',
          error: '整理范围或当前模型已变化，请确认新的预览后再开始',
          plan: { scope: 'all-history', range: { mode: 'all', days: 30, project: '' }, scopeLabel: '全部历史对话', scopedCount: 2, eligibleCount: 2, model: 'm2', provider: 'p', projects: [], token: 'fresh' },
        },
      }),
    });
    const mini = await boot(server);
    await waitFor(() => buttonByText(mini.tree(), '开始整理我的对话')[0]?.props.disabled === false, 'first plan');
    oneButton(mini.tree(), '开始整理我的对话').props.onClick(event());
    await waitFor(() => planCount === 2, 'plan reload after 409');
    await waitFor(() => textOf(mini.tree()).includes('整理范围或当前模型已变化'), '409 message shown');
    const pendingButton = buttonByText(mini.tree(), '开始整理我的对话')[0];
    assert.ok(!pendingButton || pendingButton.props.disabled === true, 'Start is disabled while the new plan loads');
    assert.equal(server.main.callsTo('/scan').length, 1, 'no automatic retry with the stale token');
    releaseSecond();
    await waitFor(() => {
      const button = buttonByText(mini.tree(), '开始整理我的对话')[0];
      return button && button.props.disabled === false && textOf(mini.tree()).includes('本次最多检查 2 段可用对话');
    }, 'fresh plan');
    await sleep(10);
    mini.unmount();
    await shutdown();
  }

  // =========================================================================
  // 2. Main panel: scope selector, exclude / restore, stop button, and the
  //    persistent "auto paused, setting not saved" warning.
  // =========================================================================
  {
    const now = Date.now();
    const item = {
      id: 'i1', kind: 'pending_action', title: '核对甲项目账单', detail: '当时说好要核对。',
      evidence: '需要核对账单', evidenceVerified: true, evidenceRole: 'user', nextStep: '打开账单逐项核对',
      priority: 'normal', status: 'open', updatedAt: now,
    };
    const session = {
      sessionId: 'A', title: '项目对话', overview: '停在核对账单', projectName: 'alpha',
      createdAt: now - 86400000, updatedAt: now, archived: false, items: [item],
      itemCounts: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
    };
    const baseState = makeState({
      lastScan: {
        status: 'ok', startedAt: now - 1500, finishedAt: now, total: 1, processed: 1, extracted: 1, failed: 0,
        error: null, usage: { calls: 1, usageCalls: 1, totalTokens: 100, inputTokens: 60, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      },
      model: { provider: 'acme', model: 'model-x' },
      settings: { auto: true, intervalMinutes: 60, consentedAt: 1, scope: { mode: 'days', days: 7, project: '' } },
      totals: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      sessions: [session],
    });
    let state = baseState;
    const server = createServer(baseState, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/settings': async ({ body, set }) => {
        state = makeState({ ...state, settings: { ...state.settings, ...(body.scope ? { scope: body.scope } : {}), ...(body.auto === false ? { auto: false, consentedAt: null } : {}) } });
        set(state);
        return { status: 200, body: { ok: true, state } };
      },
      '/exclude': async ({ body, set }) => {
        if (body.excluded) {
          state = makeState({ ...state, exclusions: [{ sessionId: 'A', title: '项目对话', at: Date.now() }], sessions: [], totals: { open: 0, doing: 0, done: 0, dismissed: 0, resolved: 0 } });
        } else {
          state = makeState({ ...state, exclusions: [], sessions: [session], totals: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 } });
        }
        set(state);
        return { status: 200, body: { ok: true, state } };
      },
    });
    resetPrefs();
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('核对甲项目账单'), 'todo rendered');
    assert.ok(textOf(mini.tree()).includes('今天先看哪一件？'));

    // The header is compact: usage/model/settings sit in the collapsed
    // "整理详情" panel, while auto scope and non-default range stay visible.
    assert.ok(!textOf(mini.tree()).includes('上次调用 1 次 · 已知 100 tokens'), 'usage is folded by default');
    assert.ok(textOf(mini.tree()).includes('自动整理：每 1 小时'), 'auto billing state stays visible');
    assert.ok(textOf(mini.tree()).includes('范围：最近 7 天新建的对话'), 'non-default scope stays visible');
    oneButton(mini.tree(), '整理详情').props.onClick(event());
    await waitFor(() => findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '整理范围').length === 1, 'details opened');
    assert.ok(textOf(mini.tree()).includes('上次调用 1 次 · 已知 100 tokens'));
    assert.ok(textOf(mini.tree()).includes('来自 1 段对话'));

    // Scope selector reflects saved state and posts the chosen choice.
    let scopeSelect = findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '整理范围')[0];
    assert.ok(scopeSelect, 'scope selector in details panel');
    assert.equal(scopeSelect.props.value, 'days:7');
    const autoSelect = findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '自动整理频率')[0];
    assert.equal(autoSelect.props.value, '60', 'auto-select reflects the active frequency');
    let rescan = findAll(mini.tree(), (node) => node.tag === 'button' && node.props['aria-label'] === '重新整理我的对话')[0];
    assert.ok(rescan.props.title.includes('最近 7 天新建的对话'), 'Rescan tooltip names the current scope');
    scopeSelect.props.onChange(event({ target: { value: 'project:alpha' } }));
    await waitFor(() => server.main.callsTo('/settings').length === 1, 'scope change posted');
    assert.deepEqual(server.main.callsTo('/settings')[0].body, { scope: { mode: 'project', days: 30, project: 'alpha' } });
    await waitFor(() => {
      const select = findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '整理范围')[0];
      return select && select.props.value === 'project:alpha';
    }, 'scope selector updated');
    rescan = findAll(mini.tree(), (node) => node.tag === 'button' && node.props['aria-label'] === '重新整理我的对话')[0];
    assert.ok(rescan.props.title.includes('项目「alpha」'));
    assert.ok(textOf(mini.tree()).includes('范围：项目「alpha」'), 'visible scope chip updates');

    // Navigation counts live only in the tabs row; the old hero stats remain gone.
    assert.equal(findAll(mini.tree(), (node) => node.tag === 'button'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-stat ')).length, 0);

    // "···" opens detail, priority controls, open-original and low-frequency actions.
    oneButtonByAria(mini.tree(), '更多操作：核对甲项目账单').props.onClick(event());
    await sleep(10);
    const moreText = textOf(mini.tree());
    assert.ok(moreText.includes('打开原对话'));
    assert.ok(moreText.includes('先放放'));
    assert.ok(moreText.includes('不再整理这段对话'));
    oneButton(mini.tree(), '不再整理这段对话').props.onClick(event());
    await sleep(10);
    assert.ok(textOf(mini.tree()).includes('确认排除'));
    oneButton(mini.tree(), '确认排除').props.onClick(event());
    await waitFor(() => server.main.callsTo('/exclude').length === 1, 'exclude posted');
    assert.deepEqual(server.main.callsTo('/exclude')[0].body, { sessionId: 'A', excluded: true });
    await waitFor(() => textOf(mini.tree()).includes('管理已排除的 1 段对话'), 'excluded manager shown');
    assert.ok(!textOf(mini.tree()).includes('核对甲项目账单'), 'excluded cards are hidden immediately');
    oneButton(mini.tree(), '管理已排除的 1 段对话').props.onClick(event());
    await sleep(10);
    assert.ok(textOf(mini.tree()).includes('恢复这段对话'));
    oneButton(mini.tree(), '恢复这段对话').props.onClick(event());
    await waitFor(() => server.main.callsTo('/exclude').length === 2, 'restore posted');
    assert.deepEqual(server.main.callsTo('/exclude')[1].body, { sessionId: 'A', excluded: false });
    await waitFor(() => textOf(mini.tree()).includes('核对甲项目账单'), 'restored card visible');
    mini.unmount();
    await shutdown();
  }

  // 2b. Persistent auto-pause warning is visible beyond the toast and retries saving "off".
  {
    const now = Date.now();
    const pausedState = makeState({
      lastScan: { status: 'ok', startedAt: now - 1500, finishedAt: now, total: 0, processed: 0, extracted: 0, failed: 0, error: null, usage: { calls: 0, usageCalls: 0, totalTokens: 0 } },
      settings: { auto: true, intervalMinutes: 360, consentedAt: 1, scope: { mode: 'all', days: 30, project: '' } },
      runtimeAutoPaused: true,
    });
    let state = pausedState;
    const server = createServer(pausedState, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/settings': async ({ set }) => {
        state = makeState({ ...state, settings: { ...state.settings, auto: false, consentedAt: null }, runtimeAutoPaused: false });
        set(state);
        return { status: 200, body: { ok: true, state } };
      },
    });
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('本次已暂停 · 关闭设置未保存 · 重新保存'), 'persistent paused warning');
    oneButton(mini.tree(), '整理详情').props.onClick(event());
    await waitFor(() => findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '自动整理频率').length === 1, 'details opened for paused state');
    const autoSelect = findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '自动整理频率')[0];
    assert.equal(autoSelect.props.value, 'off', 'paused auto shows as off but warning stays');
    assert.ok(textOf(mini.tree()).includes('本次已暂停 · 关闭设置未保存 · 重新保存'));
    oneButton(mini.tree(), '本次已暂停 · 关闭设置未保存 · 重新保存').props.onClick(event());
    await waitFor(() => server.main.callsTo('/settings').length === 1, 're-save posted');
    assert.deepEqual(server.main.callsTo('/settings')[0].body, { auto: false });
    await waitFor(() => !textOf(mini.tree()).includes('本次已暂停'), 'warning cleared after successful save');
    mini.unmount();
    await shutdown();
  }

  // 2c. Stop button in the progress strip calls /stop and shows progress state.
  {
    const now = Date.now();
    const item = {
      id: 'i1', kind: 'pending_action', title: '核对甲项目账单', detail: '', evidence: '', nextStep: '',
      priority: 'normal', status: 'open', updatedAt: now,
    };
    const runningState = makeState({
      scanning: true,
      lastScan: { status: 'running', startedAt: now - 1000, finishedAt: null, total: 3, processed: 1, extracted: 0, failed: 0, error: null, usage: { calls: 0, usageCalls: 0, totalTokens: 0 } },
      settings: { auto: true, intervalMinutes: 360, consentedAt: 1, scope: { mode: 'days', days: 7, project: '' } },
      totals: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      sessions: [{ sessionId: 'A', title: '项目对话', overview: '', projectName: 'alpha', createdAt: now - 1000, updatedAt: now, archived: false, items: [item], itemCounts: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 } }],
    });
    const server = createServer(runningState, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/stop': async () => ({ status: 200, body: { ok: true, stopping: true, state: runningState } }),
    });
    const mini = await boot(server);
    await waitFor(() => buttonByText(mini.tree(), '停止整理').length === 1, 'stop button visible');
    assert.ok(textOf(mini.tree()).includes('已整理 1 / 3 段'));
    assert.ok(textOf(mini.tree()).includes('自动整理：每 6 小时'), 'auto-sort billing state stays visible while scanning');
    assert.ok(textOf(mini.tree()).includes('范围：最近 7 天新建的对话'), 'non-default scope stays visible while scanning');
    oneButton(mini.tree(), '停止整理').props.onClick(event());
    await waitFor(() => server.main.callsTo('/stop').length === 1, 'stop posted');
    assert.deepEqual(server.main.callsTo('/stop')[0].body, {});
    await waitFor(() => buttonByText(mini.tree(), '正在停止…').length === 1, 'stopping state shown');
    assert.equal(oneButton(mini.tree(), '正在停止…').props.disabled, true);
    mini.unmount();
    await shutdown();
  }

  // 2d. A stopped empty pass explains what happened and offers to continue.
  {
    const now = Date.now();
    const stoppedState = makeState({
      lastScan: { status: 'stopped', startedAt: now - 2000, finishedAt: now, total: 3, processed: 1, extracted: 0, failed: 0, error: null, usage: { calls: 1, usageCalls: 0, totalTokens: 0 } },
    });
    const server = createServer(stoppedState, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/scan': async () => ({ status: 200, body: { ok: true, started: true, state: makeState({ scanning: true }) } }),
    });
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('这次整理已停止'), 'stopped empty state');
    assert.ok(textOf(mini.tree()).includes('上次整理已手动停止'));
    oneButton(mini.tree(), '继续整理').props.onClick(event());
    await waitFor(() => server.main.callsTo('/scan').length === 1, 'continue scan posted');
    assert.deepEqual(server.main.callsTo('/scan')[0].body, {});
    mini.unmount();
    await shutdown();
  }

  // 2e. The grouped view must pin conversations with red items first, and every
  //     red item must show why it is red (or admit that old data has no reason).
  {
    const now = Date.now();
    const day = 86400000;
    resetPrefs();
    const highItem = {
      id: 'h1', kind: 'pending_action', title: '确认露营装备',
      detail: '周五之前需要确认好。', evidence: '周五晚上之前一定要确认好', evidenceVerified: true, evidenceRole: 'user',
      nextStep: '确认帐篷、睡袋和防潮垫', priority: 'high', autoPriority: 'high', priorityOverride: null,
      priorityReason: '周五晚上前', priorityQuote: '周五晚上之前一定要确认好', priorityQuoteVerified: true,
      priorityQuoteRole: 'user', deadline: '周五晚上前', status: 'open', updatedAt: now - 1000,
    };
    const legacyHighItem = {
      id: 'h2', kind: 'pending_action', title: '确认活动名单',
      detail: '旧版红标，没有记录具体依据。', evidence: '', nextStep: '', priority: 'high', autoPriority: 'high',
      priorityOverride: null, priorityReason: '', priorityQuote: '', priorityQuoteVerified: false, deadline: '',
      status: 'open', updatedAt: now - 2000,
    };
    const normalItem = {
      id: 'n1', kind: 'pending_action', title: '核对书房账单',
      detail: '', evidence: '', nextStep: '', priority: 'normal', autoPriority: 'normal',
      priorityOverride: null, priorityReason: '', priorityQuote: '', priorityQuoteVerified: false, deadline: '',
      status: 'open', updatedAt: now,
    };
    const counts = { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 };
    const stateWithPriority = makeState({
      lastScan: { status: 'ok', startedAt: now - 1500, finishedAt: now, total: 3, processed: 3, extracted: 3, failed: 0, error: null, usage: { calls: 1, usageCalls: 1, totalTokens: 100 } },
      totals: { open: 3, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      sessions: [
        {
          sessionId: 'HIGH', title: '露营准备', overview: '周五前要把露营装备确认完，顺便检查睡袋。', projectName: 'alpha',
          createdAt: now - 10 * day, updatedAt: now - 5 * day, archived: false,
          items: [legacyHighItem, highItem], itemCounts: { ...counts, open: 2 },
        },
        {
          sessionId: 'NEW', title: '书房换桌子', overview: '', projectName: 'alpha',
          createdAt: now - day, updatedAt: now, archived: false,
          items: [normalItem], itemCounts: { ...counts },
        },
      ],
    });
    const server = createServer(stateWithPriority, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
    });
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('确认露营装备'), 'priority state rendered');
    assert.equal(findAll(mini.tree(), (node) => node.tag === 'button'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-stat ')).length, 0, 'no duplicate button-like stats in hero');
    const groupedSwitch = findAll(mini.tree(), (node) => node.tag === 'button' && textOf(node) === '按对话')[0];
    assert.ok(groupedSwitch, 'grouped view switch present');
    groupedSwitch.props.onClick(event());
    await waitFor(() => findAll(mini.tree(), (node) => node.tag === 'h2'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-group-title ')).length === 2, 'grouped view rendered');
    const groupTitles = findAll(mini.tree(), (node) => node.tag === 'h2'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-group-title ')).map(textOf);
    assert.deepEqual(groupTitles, ['露营准备', '书房换桌子'], 'conversation with a red item sorts above a newer conversation without one');
    const rowTitles = findAll(mini.tree(), (node) => node.tag === 'h3'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-row-title ')).map(textOf);
    assert.deepEqual(rowTitles, ['确认露营装备', '确认活动名单', '核对书房账单'], 'high items come first inside a conversation');
    const priorityText = textOf(mini.tree());
    assert.ok(priorityText.includes('周五晚上前'), 'new red items show a short concrete reason');
    assert.ok(priorityText.includes('旧版标记，未记录具体依据'), 'legacy red items admit there is no recorded reason');
    assert.ok(!priorityText.includes('标红依据'), 'the old long reason line is gone');

    // Group summaries start folded; expanding is remembered across remounts.
    assert.ok(!priorityText.includes('周五前要把露营装备确认完'), 'overview is folded by default');
    const overviewToggle = oneButton(mini.tree(), '上次聊到哪');
    overviewToggle.props.onClick(event());
    await waitFor(() => textOf(mini.tree()).includes('周五前要把露营装备确认完'), 'overview expanded');
    assert.ok(String(storedPrefs.get('dsh-unfinished-inbox:open-overviews') || '').includes('HIGH'));

    mini.unmount();
    const mini2 = await boot(server);
    await waitFor(() => findAll(mini2.tree(), (node) => node.tag === 'h2'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-group-title ')).length === 2, 'grouped view restored');
    assert.ok(textOf(mini2.tree()).includes('周五前要把露营装备确认完'), 'overview expansion preference restored');
    mini2.unmount();
    await shutdown();
  }

  // 2f. "Only priority" counts within the current tab + filters and points to
  //     priority items in the other active tab without using coral for the control.
  {
    resetPrefs();
    storedPrefs.set('dsh-unfinished-inbox:hide-low', '0');
    const now = Date.now();
    const item = (id, title, kind, priority, status, extra) => Object.assign({
      id, title, kind, priority, autoPriority: priority === 'low' ? 'low' : priority, priorityOverride: null,
      priorityReason: priority === 'high' ? '周五晚上前' : '',
      priorityQuote: priority === 'high' ? '周五晚上之前一定要确认好' : '',
      priorityQuoteVerified: priority === 'high', priorityQuoteRole: priority === 'high' ? 'user' : null,
      deadline: '', detail: '', evidence: '', nextStep: '', status, updatedAt: now,
    }, extra || {});
    const openItems = [
      item('h-approval', '确认露营装备', 'awaiting_approval', 'high', 'open', { updatedAt: now - 1000 }),
      item('h-action', '确认客户报价', 'pending_action', 'high', 'open', { updatedAt: now - 2000 }),
      item('n-action', '核对书房账单', 'pending_action', 'normal', 'open', { updatedAt: now }),
      item('l-action', '整理旧照片', 'unfinished', 'low', 'open', { updatedAt: now - 3000 }),
    ];
    const doingItem = item('h-doing', '确认相册用纸', 'awaiting_approval', 'high', 'doing', { updatedAt: now - 500 });
    const stateWithTabs = makeState({
      lastScan: { status: 'ok', startedAt: now - 1500, finishedAt: now, total: 5, processed: 5, extracted: 5, failed: 0, error: null, usage: { calls: 1, usageCalls: 1, totalTokens: 100 } },
      totals: { open: 4, doing: 1, done: 0, dismissed: 0, resolved: 0 },
      sessions: [
        { sessionId: 'OPEN', title: '待处理对话', overview: '', projectName: 'alpha', createdAt: now - 10000, updatedAt: now, archived: false, items: openItems, itemCounts: { open: 4, doing: 0, done: 0, dismissed: 0, resolved: 0 } },
        { sessionId: 'DOING', title: '进行中对话', overview: '', projectName: 'alpha', createdAt: now - 9000, updatedAt: now - 500, archived: false, items: [doingItem], itemCounts: { open: 0, doing: 1, done: 0, dismissed: 0, resolved: 0 } },
      ],
    });
    const server = createServer(stateWithTabs, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
    });
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('确认露营装备'), 'only-priority state rendered');
    const onlyButton = () => findAll(mini.tree(), (node) => node.tag === 'button'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-onlypriority '))[0];
    let button = onlyButton();
    assert.ok(button, 'only-priority control present');
    assert.ok(textOf(button).includes('只看优先'));
    assert.ok(textOf(button).includes('2'), 'initial count covers the two high items in the open tab');
    assert.equal(button.props.disabled, false);
    assert.ok(textOf(mini.tree()).includes('进行中还有 1 件优先 · 去看看'), 'other tab hint is visible');
    assert.ok(textOf(mini.tree()).includes('其中低优先 1 条'), 'low count is shown when low items are visible');
    button.props.onClick(event());
    await waitFor(() => textOf(mini.tree()).includes('只看优先 · 显示 2 条'), 'only-priority filter applied');
    assert.ok(!textOf(mini.tree()).includes('其中低优先'), 'only-priority result bar must not claim low items are in the filtered list');
    assert.ok(buttonByText(mini.tree(), '核对书房账单').length === 0, 'normal items are filtered out');

    // Search narrows both the count and the other-tab hint (they share the
    // current search/type scope).
    const search = findAll(mini.tree(), (node) => node.tag === 'input' && node.props.type === 'search')[0];
    search.props.onChange(event({ target: { value: '露营' } }));
    await waitFor(() => {
      const next = onlyButton();
      return next && textOf(next).includes('1') && textOf(mini.tree()).includes('只看优先 · 显示 1 条');
    }, 'search narrows the priority count');
    assert.ok(!textOf(mini.tree()).includes('进行中还有'), 'other-tab hint follows the same search');
    oneButtonByAria(mini.tree(), '清除搜索').props.onClick(event());
    await waitFor(() => {
      const next = onlyButton();
      return next && textOf(next).includes('2') && textOf(mini.tree()).includes('进行中还有 1 件优先');
    }, 'clearing search restores count and hint');

    // Type filter narrows the current tab; the doing item uses the same type.
    const kindSelect = findAll(mini.tree(), (node) => node.tag === 'select' && node.props['aria-label'] === '按类型筛选')[0];
    assert.ok(kindSelect, 'kind filter select present');
    assert.equal(kindSelect.props.value, 'all');
    kindSelect.props.onChange(event({ target: { value: 'awaiting_approval' } }));
    await waitFor(() => {
      const next = onlyButton();
      return next && textOf(next).includes('1') && textOf(mini.tree()).includes('只看优先 · 显示 1 条');
    }, 'type filter narrows the priority count');
    assert.ok(textOf(mini.tree()).includes('确认露营装备'));
    assert.ok(!textOf(mini.tree()).includes('确认客户报价'));
    assert.ok(textOf(mini.tree()).includes('进行中还有 1 件优先 · 去看看'));

    // Clicking the hint switches tabs AND enables only-priority there.
    oneButton(mini.tree(), '进行中还有 1 件优先 · 去看看').props.onClick(event());
    await waitFor(() => {
      const tab = findAll(mini.tree(), (node) => node.tag === 'button' && node.props.id === 'ui-tab-doing')[0];
      return tab && tab.props['aria-selected'] === 'true';
    }, 'hint switched to doing tab');
    assert.ok(textOf(mini.tree()).includes('确认相册用纸'));
    assert.ok(textOf(mini.tree()).includes('只看优先 · 显示 1 条'));
    assert.equal(onlyButton().props['aria-pressed'], 'true');
    mini.unmount();
    await shutdown();
  }

  // 2g. Priority is three-state (auto / manual high / manual normal), survives
  //     conflict display, can be restored to auto, and has an undo toast.
  {
    resetPrefs();
    const now = Date.now();
    const highItem = {
      id: 'h1', kind: 'pending_action', title: '确认露营装备', detail: '周五前确认。',
      evidence: '周五晚上之前一定要确认好', evidenceVerified: true, evidenceRole: 'user', nextStep: '核对装备',
      priority: 'high', autoPriority: 'high', priorityOverride: null, priorityReason: '周五晚上前',
      priorityQuote: '周五晚上之前一定要确认好', priorityQuoteVerified: true, priorityQuoteRole: 'user',
      deadline: '周五晚上前', status: 'open', updatedAt: now - 1000,
    };
    const normalItem = {
      id: 'n1', kind: 'pending_action', title: '核对书房账单', detail: '', evidence: '', nextStep: '',
      priority: 'normal', autoPriority: 'normal', priorityOverride: null, priorityReason: '',
      priorityQuote: '', priorityQuoteVerified: false, deadline: '', status: 'open', updatedAt: now,
    };
    const base = makeState({
      lastScan: { status: 'ok', startedAt: now - 1500, finishedAt: now, total: 2, processed: 2, extracted: 2, failed: 0, error: null, usage: { calls: 1, usageCalls: 1, totalTokens: 100 } },
      totals: { open: 2, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      sessions: [{
        sessionId: 'A', title: '项目对话', overview: '', projectName: 'alpha', createdAt: now - 10000, updatedAt: now,
        archived: false, items: [highItem, normalItem], itemCounts: { open: 2, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      }],
    });
    const server = createServer(base, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/priority': async ({ body, set }) => {
        const next = JSON.parse(JSON.stringify(server.main.get()));
        const item = next.sessions[0].items.find((entry) => entry.id === body.itemId);
        item.priorityOverride = body.mode === 'auto' ? null : body.mode;
        item.priority = item.priorityOverride || item.autoPriority || 'normal';
        set(next);
        return { status: 200, body: { ok: true, state: next } };
      },
    });
    const rowOf = (title) => findAll(mini.tree(), (node) => node.tag === 'article'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-row ')
      && textOf(node).includes(title))[0];
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('确认露营装备'), 'priority rows rendered');

    oneButtonByAria(mini.tree(), '更多操作：确认露营装备').props.onClick(event());
    await sleep(10);
    let text = textOf(mini.tree());
    assert.ok(text.includes('AI 自动判断：优先'));
    assert.ok(text.includes('你当时说：周五晚上之前一定要确认好'), 'verified quote is shown in more');
    assert.ok(text.includes('手动优先') && text.includes('手动普通') && text.includes('自动判断'));
    assert.equal(oneButton(mini.tree(), '自动判断').props['aria-pressed'], 'true');

    // Manual normal overrides a model high but shows the disagreement.
    oneButton(mini.tree(), '手动普通').props.onClick(event());
    await waitFor(() => server.main.callsTo('/priority').length === 1, 'manual normal posted');
    assert.deepEqual(server.main.callsTo('/priority')[0].body, { sessionId: 'A', itemId: 'h1', mode: 'normal' });
    await waitFor(() => textOf(mini.tree()).includes('已设为普通「确认露营装备」'), 'manual normal notice shown');
    await waitFor(() => textOf(mini.tree()).includes('AI 仍判优先，你已手动设为普通'), 'conflict note shown');
    assert.equal(rowOf('确认露营装备').props['data-priority'], 'normal');
    assert.ok(textOf(mini.tree()).includes('已设为普通「确认露营装备」'));

    // Reopen if sorting collapsed the panel in this mini renderer.
    if (buttonByText(mini.tree(), '恢复自动').length === 0) {
      oneButtonByAria(mini.tree(), '更多操作：确认露营装备').props.onClick(event());
      await sleep(10);
    }
    oneButton(mini.tree(), '恢复自动').props.onClick(event());
    await waitFor(() => server.main.callsTo('/priority').length === 2, 'restore auto posted');
    assert.deepEqual(server.main.callsTo('/priority')[1].body, { sessionId: 'A', itemId: 'h1', mode: 'auto' });
    await waitFor(() => textOf(mini.tree()).includes('已恢复自动判断「确认露营装备」'), 'restore auto notice shown');
    await waitFor(() => rowOf('确认露营装备') && rowOf('确认露营装备').props['data-priority'] === 'high', 'restored to high');

    if (buttonByAria(mini.tree(), '收起更多操作：确认露营装备').length > 0) {
      oneButtonByAria(mini.tree(), '收起更多操作：确认露营装备').props.onClick(event());
      await sleep(10);
    }
    oneButtonByAria(mini.tree(), '更多操作：核对书房账单').props.onClick(event());
    await sleep(10);
    assert.ok(textOf(mini.tree()).includes('AI 自动判断：普通'));
    oneButton(mini.tree(), '手动优先').props.onClick(event());
    await waitFor(() => server.main.callsTo('/priority').length === 3, 'manual high posted');
    assert.deepEqual(server.main.callsTo('/priority')[2].body, { sessionId: 'A', itemId: 'n1', mode: 'high' });
    await waitFor(() => textOf(mini.tree()).includes('已标为优先「核对书房账单」'), 'manual high notice shown');
    await waitFor(() => rowOf('核对书房账单') && rowOf('核对书房账单').props['data-priority'] === 'high', 'manual high applied');
    assert.ok(textOf(mini.tree()).includes('你手动设为优先'));
    assert.ok(textOf(mini.tree()).includes('已标为优先「核对书房账单」'));

    // Undo restores the previous "auto" mode.
    oneButton(mini.tree(), '撤销').props.onClick(event());
    await waitFor(() => server.main.callsTo('/priority').length === 4, 'priority undo posted');
    assert.deepEqual(server.main.callsTo('/priority')[3].body, { sessionId: 'A', itemId: 'n1', mode: 'auto' });
    await waitFor(() => rowOf('核对书房账单') && rowOf('核对书房账单').props['data-priority'] === 'normal', 'undo restored normal');
    await waitFor(() => textOf(mini.tree()).includes('已撤销：核对书房账单'), 'undo notice shown');
    mini.unmount();
    await shutdown();
  }

  // 2h. One-step completion stays visible, and its success toast offers undo.
  {
    resetPrefs();
    const now = Date.now();
    const item = {
      id: 'i1', kind: 'pending_action', title: '核对书房账单', detail: '', evidence: '', nextStep: '',
      priority: 'normal', autoPriority: 'normal', priorityOverride: null, priorityReason: '',
      priorityQuote: '', priorityQuoteVerified: false, deadline: '', status: 'open', updatedAt: now,
    };
    const base = makeState({
      lastScan: { status: 'ok', startedAt: now - 1500, finishedAt: now, total: 1, processed: 1, extracted: 1, failed: 0, error: null, usage: { calls: 1, usageCalls: 1, totalTokens: 100 } },
      totals: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      sessions: [{
        sessionId: 'A', title: '项目对话', overview: '', projectName: 'alpha', createdAt: now - 10000, updatedAt: now,
        archived: false, items: [item], itemCounts: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      }],
    });
    const server = createServer(base, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/update': async ({ body, set }) => {
        const next = JSON.parse(JSON.stringify(server.main.get()));
        const target = next.sessions[0].items.find((entry) => entry.id === body.itemId);
        const from = target.status;
        if (from !== body.status) {
          next.totals[from] -= 1;
          next.totals[body.status] += 1;
          next.sessions[0].itemCounts[from] -= 1;
          next.sessions[0].itemCounts[body.status] += 1;
          target.status = body.status;
          target.updatedAt = Date.now();
          target.statusSince = target.updatedAt;
        }
        set(next);
        return { status: 200, body: { ok: true, state: next } };
      },
    });
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('核对书房账单'), 'undo state rendered');
    oneButtonByAria(mini.tree(), '标记为已完成：核对书房账单').props.onClick(event());
    await waitFor(() => server.main.callsTo('/update').length === 1, 'complete posted');
    assert.deepEqual(server.main.callsTo('/update')[0].body, { sessionId: 'A', itemId: 'i1', status: 'done' });
    await waitFor(() => textOf(mini.tree()).includes('已完成「核对书房账单」'), 'completion toast shown');
    assert.equal(findAll(mini.tree(), (node) => node.tag === 'h3'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-row-title ')).length, 0, 'completed row left the open tab');
    oneButton(mini.tree(), '撤销').props.onClick(event());
    await waitFor(() => server.main.callsTo('/update').length === 2, 'status undo posted');
    assert.deepEqual(server.main.callsTo('/update')[1].body, { sessionId: 'A', itemId: 'i1', status: 'open' });
    await waitFor(() => findAll(mini.tree(), (node) => node.tag === 'h3'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-row-title ')).length === 1, 'undo restored the row');
    await waitFor(() => textOf(mini.tree()).includes('已撤销：核对书房账单'), 'status undo notice shown');
    mini.unmount();
    await shutdown();
  }

  // 2i. A late response from an older priority request must not overwrite a
  //     newer successful choice on the same item or show its stale toast.
  {
    resetPrefs();
    const now = Date.now();
    const item = {
      id: 'h1', kind: 'pending_action', title: '确认露营装备', detail: '', evidence: '',
      nextStep: '', priority: 'high', autoPriority: 'high', priorityOverride: 'high',
      priorityReason: '周五晚上前', priorityQuote: '周五晚上之前一定要确认好',
      priorityQuoteVerified: true, priorityQuoteRole: 'user', deadline: '周五晚上前',
      status: 'open', updatedAt: now,
    };
    const base = makeState({
      lastScan: { status: 'ok', startedAt: now - 1500, finishedAt: now, total: 1, processed: 1, extracted: 1, failed: 0, error: null, usage: { calls: 1, usageCalls: 1, totalTokens: 100 } },
      totals: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      sessions: [{
        sessionId: 'A', title: '项目对话', overview: '', projectName: 'alpha', createdAt: now - 10000, updatedAt: now,
        archived: false, items: [item], itemCounts: { open: 1, doing: 0, done: 0, dismissed: 0, resolved: 0 },
      }],
    });
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
    const server = createServer(base, {
      '/state': async () => ({ status: 200, body: { ok: true, state: server.main.get() } }),
      '/priority': async ({ body, set }) => {
        if (body.mode === 'normal') {
          markFirstStarted();
          await firstGate;
          const stale = JSON.parse(JSON.stringify(base));
          stale.sessions[0].items[0].priorityOverride = 'normal';
          stale.sessions[0].items[0].priority = 'normal';
          return { status: 200, body: { ok: true, state: stale } };
        }
        const next = JSON.parse(JSON.stringify(server.main.get()));
        next.sessions[0].items[0].priorityOverride = null;
        next.sessions[0].items[0].priority = 'high';
        set(next);
        return { status: 200, body: { ok: true, state: next } };
      },
    });
    const rowOf = () => findAll(mini.tree(), (node) => node.tag === 'article'
      && (' ' + String(node.props.className || '') + ' ').includes(' ui-row '))[0];
    const mini = await boot(server);
    await waitFor(() => textOf(mini.tree()).includes('确认露营装备'), 'stale-response state rendered');
    oneButtonByAria(mini.tree(), '更多操作：确认露营装备').props.onClick(event());
    await sleep(10);
    oneButton(mini.tree(), '手动普通').props.onClick(event());
    await firstStarted;
    await waitFor(() => rowOf() && rowOf().props['data-priority'] === 'normal', 'first normal applied optimistically');
    oneButton(mini.tree(), '恢复自动').props.onClick(event());
    await waitFor(() => server.main.callsTo('/priority').length === 2, 'second priority request sent');
    await waitFor(() => textOf(mini.tree()).includes('已恢复自动判断「确认露营装备」'), 'newer auto notice shown');
    releaseFirst();
    await sleep(150);
    assert.equal(rowOf().props['data-priority'], 'high', 'stale first response must not overwrite the newer auto choice');
    assert.ok(textOf(mini.tree()).includes('已恢复自动判断「确认露营装备」'), 'newer notice remains');
    assert.ok(!textOf(mini.tree()).includes('已设为普通「确认露营装备」'), 'stale success must not show its toast');
    mini.unmount();
    await shutdown();
  }

  // v0.5.2 branding checks: sidebar glyph must stay monochrome (host ink via
  // currentColor), while the locale DSH loads for Chinese is locale/zh.json.
  const clientSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const sidebarStart = clientSource.indexOf('    function SidebarIcon(props) {');
  const sidebarEnd = clientSource.indexOf('    function RefreshIcon(props) {', sidebarStart);
  assert.ok(sidebarStart >= 0 && sidebarEnd > sidebarStart, 'SidebarIcon source located');
  const sidebarSource = clientSource.slice(sidebarStart, sidebarEnd);
  assert.ok(sidebarSource.includes("stroke: 'currentColor'") && sidebarSource.includes("fill: 'currentColor'"), 'sidebar icon uses currentColor');
  const afterDefs = sidebarSource.slice(sidebarSource.indexOf("h('g', { mask"));
  assert.ok(afterDefs.length > 0 && !/#[0-9A-Fa-f]{3,8}/.test(afterDefs), 'visible sidebar icon shapes have no hard-coded colors');
  const zhLocale = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  assert.equal(zhLocale.meta.title, '未竟待办', 'zh locale title');
  assert.ok(zhLocale.meta.description.includes('历史对话'), 'zh locale description');
  const enLocale = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'));
  assert.equal(enLocale.meta.title, 'Unfinished inbox', 'en locale title');

  console.log('client controls test passed');
} finally {
  await shutdown();
}
