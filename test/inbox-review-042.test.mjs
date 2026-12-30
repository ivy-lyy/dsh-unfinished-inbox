// 未竟待办 v0.4.2 独立复审 · 2026-12-28
// 放到可信源码的 test/ 目录下，在独立进程中运行 node test/inbox-review-042.test.mjs。
// 使用模拟宿主、虚构会话与临时状态文件。无网络、无 DSH 实例。失败项是尚待修复的回归用例。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
const root = await fs.mkdtemp(path.join(os.tmpdir(),'inbox-review042-'));
process.env.DSH_HOME=root;
after(async()=>{await sleep(80);await fs.rm(root,{recursive:true,force:true,maxRetries:3})});
const {apply}=await import('../index.js');
const time=Date.now()-86400000;

// 每个用例使用独立目录。直接调用模拟宿主注册的处理器，无需启动服务器。
async function setup(t) {
  const dir=await fs.mkdtemp(path.join(root,'case-'));
  process.env.DSH_HOME=dir;
  const hooks=[];
  const m={ids:['A'], archived:new Set(), model:'before', text:'这是一段测试对话',
    sent:[], items:[{title:'整理笔记'}], available:true};
  let handle;
  const ctx={
    effect(fn){hooks.push(fn())},
    webServer:{register(r){handle=r.handler;return ()=>{}}},
    get(k){
      if(k==='workspaceRegistry' && m.available) return {archivedSessionIds:m.archived};
      if(k==='agentDefaultModel') return {currentSelection:()=>({model:m.model,provider:'demo'})};
      if(k==='agents')return {get:()=>({status:m.running?'running':'idle'})};
    },
    sessionQuery:{
      async listSessions(){m.onList?.();return m.ids.map(id=>({header:{id,createdAt:time,cwd:m.folders?.[id]}}))},
      async readTitleSnapshots(ids){return ids.map(id=>({title:id}))},
      async readSession(){return {events:[{type:'user/message',time,data:{content:m.text}}]}}
    },
    llm:{async prepareCall(config){await m.onPrepare?.();return {config,async *stream(options){
      const payload=JSON.parse(options.messages[0].content[0].text.split('\n\n')[0]);
      m.sent.push([payload.title,config.model]);
      if(m.onSend)await m.onSend(payload.title);
      yield {type:'text-delta',text:JSON.stringify({items:m.items})};
      yield {type:'finish',reason:{kind:m.finish||'stop'}};
    }}}}
  };
  apply(ctx);
  t.after(()=>{for(const fn of hooks.reverse())fn?.()});
  m.api=async (suffix,body={})=>{
    const req=new PassThrough();
    req.url='/unfinished-inbox/api/'+suffix;
    req.method='POST';
    req.headers={'content-type':'application/json','x-dsh-unfinished-inbox':'1'};
    req.end(JSON.stringify(body));
    let result;
    await handle(req,{setHeader(){},end(s){result=JSON.parse(s)}});
    return result;
  };
  m.state=async()=>(await m.api('state')).state;
  m.disk=async()=>JSON.parse(await fs.readFile(path.join(dir,'unfinished-inbox','state.json'),'utf8'));
  m.scan=async(planToken)=>{
    const start=await m.api('scan',{planToken:planToken??(await m.api('plan')).plan.token});
    assert.equal(start.started,true);
    for(let i=0;i<200;i++){
      await sleep(10);
      const s=await m.state();
      if(!s.scanning){await sleep(40);return s}
    }
    throw Error('等待模拟扫描结束超时');
  };
  return m;
}
// 以下用例刻意把用户操作放到扫描各阶段之间，补充原有单步测试。
test('对照：预览后新增对话，正常确认应要求更新预览',async t=>{
  const m=await setup(t), p=(await m.api('plan')).plan;
  m.ids.push('B');
  const r=await m.api('scan',{planToken:p.token});
  assert.equal(r.code,'plan-changed');assert.deepEqual(m.sent,[]);
});
test('对照：核对原话后只保留短片段',async t=>{
  const m=await setup(t);
  m.text='确认一下'+'虚构内容'.repeat(1000)+'明天决定';
  m.items=[{title:'约时间',evidence:'确认一下…明天决定'}];
  const i=(await m.scan()).sessions[0].items[0];
  assert.ok(i.evidenceVerified && i.evidence.length<=80 && !i.evidence.includes('虚构内容'));
});
test('未整理过的会话应有首扫前排除途径',async t=>{
  const m=await setup(t);
  m.ids.push('B');
  const excluded=await m.api('exclude',{sessionId:'B',excluded:true});
  assert.equal(excluded.ok,true,excluded.error);
  await m.scan();
  assert.deepEqual(m.sent.map(x=>x[0]),['A']);
});
test('先选甲项目首扫，页头仍应能切换到乙项目',async t=>{
  const m=await setup(t);m.ids.push('B');m.folders={A:'/demo/甲',B:'/demo/乙'};
  await m.api('settings',{scope:{mode:'project',project:'甲'}});
  const p=(await m.api('plan')).plan;
  assert.ok(p.projects.includes('乙'));
  const s=await m.scan(p.token);
  assert.deepEqual(m.sent.map(x=>x[0]),['A']);
  assert.ok(s.projects.includes('乙'),'页头可选 '+JSON.stringify(s.projects));
});
test('首次预览复核以后新增的会话和变化的模型不能悄悄进入当前轮',async t=>{
  const m=await setup(t);
  let reads=0;
  m.onList=()=>{if(++reads===3){m.ids.push('B');m.model='after'}};
  const p=(await m.api('plan')).plan;
  assert.equal(p.eligibleCount,1);
  const r=await m.api('scan',{planToken:p.token});
  if(r.started)await idle(m);
  assert.ok(m.sent.every(([id,model])=>id==='A'&&model===p.model),JSON.stringify(m.sent));
});
test('等待模型准备期间归档，发正文前应再检查',async t=>{
  const m=await setup(t);
  m.onPrepare=()=>m.archived.add('A');
  await m.scan();
  assert.equal(m.sent.length,0);
});
test('已经发出后才归档，不应将返回的卡片重新展示',async t=>{
  const m=await setup(t);
  m.onSend=()=>m.archived.add('A');
  const s=await m.scan();
  assert.equal(s.totals.open,0);
});
test('模型同时列出两个相似项目账单时不能删掉一条',async t=>{
  const m=await setup(t);
  m.items=['甲','乙'].map(x=>({title:'核对'+x+'项目的结算账单',evidence:x+'项目的账单还没看'}));
  m.text=m.items.map(x=>x.evidence).join('。');
  const s=await m.scan();
  assert.equal(s.totals.open,2);
});
test('两项都有相同的简短回复，乙项目不应继承甲的完成状态',async t=>{
  const m=await setup(t),evidence='明天再说';
  const a='核对甲项目的结算账单', b='核对乙项目的结算账单';
  m.text=a+'，'+evidence;m.items=[{title:a,evidence}];
  const first=(await m.scan()).sessions[0].items[0];
  await m.api('update',{sessionId:'A',itemId:first.id,status:'done'});
  m.text+='。甲已完成。'+b+'，'+evidence;m.items=[{title:b,evidence}];
  const s=await m.scan();
  assert.ok(s.sessions[0].items.some(i=>i.title===b&&i.status==='open'),JSON.stringify(s.sessions[0].items.map(i=>[i.title,i.status])));
});
async function idle(m){
  for(let i=0;i<200;i++){
    await sleep(10);
    if(!(await m.state()).scanning){await sleep(40);return}
  }
  throw Error('等待扫描结束超时');
}
test('整理正返回时，保存失败的手动完成操作不应被扫描写回',async t=>{
  const m=await setup(t);
  const item=(await m.scan()).sessions[0].items[0];
  let ready,send,entered,unblock;
  const waiting=new Promise(r=>{ready=r}),reply=new Promise(r=>{send=r});
  const saving=new Promise(r=>{entered=r}),gate=new Promise(r=>{unblock=r});
  m.text+='，补充一下';
  m.onSend=async()=>{ready();await reply};
  await m.api('scan',{planToken:(await m.api('plan')).plan.token});await waiting;await sleep(60);
  const real=fs.rename;let once=true;
  fs.rename=async(...args)=>{
    if(once){once=false;entered();await gate;throw Error('模拟待办更新保存失败')}
    return real(...args);
  };
  syncBuiltinESMExports();
  try{
    const savingItem=m.api('update',{sessionId:'A',itemId:item.id,status:'done'});
    await saving;send();await sleep(40);unblock();
    const result=await savingItem;
    assert.equal(result.ok,false);
    await idle(m);
    const disk=(await m.disk()).sessions.A.items[0].status;
    const memory=(await m.state()).sessions[0].items[0].status;
    assert.deepEqual([memory,disk],['open','open']);
  }finally{send();unblock();fs.rename=real;syncBuiltinESMExports()}
});
// 仅拦截模拟进程的调度定时器，推进一次时间，观察下一次预约，不实际循环运行。
test('失败会话正在聊天而无法补试时，不能每秒重扫',async t=>{
  const m=await setup(t);
  const timer=globalThis.setTimeout,realNow=Date.now;
  let now=realNow(), scheduled;
  Date.now=()=>now;
  globalThis.setTimeout=(cb,ms,...args)=>{
    if(ms<1000)return timer(cb,ms,...args);
    scheduled={cb,ms};return {unref(){}};
  };
  try{
    await m.api('settings',{auto:true,intervalMinutes:60});
    m.onSend=()=>{throw Error('虚构失败')};
    await m.scan();
    assert.ok(scheduled && scheduled.ms>=590000);
    m.running=true;now+=scheduled.ms+100;
    const cb=scheduled.cb;scheduled=null;cb();await idle(m);
    assert.ok(!scheduled||scheduled.ms>=30000,'下一次调度 '+scheduled?.ms+' 毫秒');
  }finally{globalThis.setTimeout=timer;Date.now=realNow}
});
// 客户端和宿主联测。复用 0.4.2 随包 client-controls.test.mjs 的轻量组件渲染器。
// 请求直接送入本进程内的临时宿主。适合独立的 Node.js 进程。
test('初次勾选自动整理后预览变更，再取消勾选开始，应以最后选择为准',async t=>{
  const m=await setup(t);
  const globals=['window','document','localStorage','fetch'];
  const original=globals.map(key=>Object.getOwnPropertyDescriptor(globalThis,key));
  t.after(()=>globals.forEach((key,i)=>{if(original[i])Object.defineProperty(globalThis,key,original[i]);else delete globalThis[key]}));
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
    const flattened = [];
    const collect = (child) => {
      if (Array.isArray(child)) child.forEach(collect);
      else if (child !== null && child !== undefined && typeof child !== 'boolean') flattened.push(child);
    };
    collect(node.props ? node.props.children : undefined);
    const rendered = [];
    flattened.forEach((child, index) => {
      const out = renderNode(child, path + '.' + index);
      if (Array.isArray(out)) rendered.push(...out);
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
let harness = null,disposeUI;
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
    on(name,fn) {if(name==='dispose')disposeUI=fn},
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
  disposeUI?.();globalThis.fetch = realFetch;
}
  const calls=[];
  const server={async fetchMock(url,opts){
    const op=url.split('/').pop(),body=JSON.parse(opts.body);
    const r=await m.api(op,body);calls.push([op,r.code,body.auto]);
    return {ok:r.ok,status:r.ok?200:409,json:async()=>r};
  }};
  try{
    const mini=await boot(server);
    const start=()=>oneButton(mini.tree(),'开始整理我的对话');
    const check=()=>findAll(mini.tree(),n=>n.tag==='input'&&n.props.type==='checkbox')[0];
    await waitFor(()=>start().props.disabled===false,'首次预览');
    check().props.onChange(event({target:{checked:true}}));await sleep(10);
    m.ids.push('B');start().props.onClick(event());
    await waitFor(()=>calls.some(x=>x[1]==='plan-changed')&&start().props.disabled===false&&textOf(mini.tree()).includes('最多检查 2 段'),'预览刷新');
    check().props.onChange(event({target:{checked:false}}));await sleep(10);
    assert.equal(check().props.checked,false);
    start().props.onClick(event());
    await waitFor(()=>calls.filter(x=>x[0]==='scan').length===2,'按最后选择开始');
    await idle(m);
    assert.equal((await m.disk()).settings.auto,false,JSON.stringify(calls));
  }finally{await shutdown()}
});

