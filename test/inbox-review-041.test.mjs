// 未竟待办 v0.4.1 独立复审 · 2026-12-28
// 放到可信源码的 test/ 目录下，在独立进程中运行 node test/inbox-review-041.test.mjs。
// 使用模拟宿主、虚构会话与临时状态文件。无网络、无 DSH 实例。失败项是尚待修复的回归用例。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
const root = await fs.mkdtemp(path.join(os.tmpdir(),'inbox-review041-'));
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
      if(k==='agents')return {get:()=>({status:'idle'})};
    },
    sessionQuery:{
      async listSessions(){return m.ids.map(id=>({header:{id,createdAt:time}}))},
      async readTitleSnapshots(ids){return ids.map(id=>({title:id}))},
      async readSession(){return {events:[{type:'user/message',time,data:{content:m.text}}]}}
    },
    llm:{async prepareCall(config){return {config,async *stream(options){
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
  m.scan=async()=>{
    const start=await m.api('scan');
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
test('控制组：默认关闭，模型漏列不会移走，未回传用量也计调用次数',async t=>{
  const m=await setup(t);
  assert.equal((await m.state()).settings.auto,false);
  const first=await m.scan();
  assert.equal(first.lastScan.usage.calls,1);
  assert.equal(first.lastScan.usage.usageCalls,0);
  m.text+='。补充一句';m.items=[];
  assert.equal((await m.scan()).totals.open,1);
});
test('控制组：四月和五月账单分开，虚构摘录不能标原话',async t=>{
  const m=await setup(t);
  m.items=['四','五'].map(x=>({title:'核对'+x+'月的项目结算账单',evidence:'我没有说过这句话'}));
  const s=await m.scan();
  assert.equal(s.totals.open,2);
  assert.ok(s.sessions[0].items.every(x=>x.evidenceVerified===false));
});
test('控制组：归档列表开始就不可用时不发送',async t=>{
  const m=await setup(t);m.available=false;
  assert.equal((await m.scan()).lastScan.status,'error');
  assert.equal(m.sent.length,0);
});
test('排队中的会话在轮到以前归档，不再送入模型',async t=>{
  const m=await setup(t);m.ids=['A','B','C'];
  m.onSend=id=>{if(id==='A')m.archived.add('C')};
  await m.scan();
  assert.ok(!m.sent.some(([id])=>id==='C'),JSON.stringify(m.sent));
});
test('同一会话首次模型调用时归档，超长重试前应重新检查',async t=>{
  const m=await setup(t);m.finish='max-tokens';
  m.onSend=()=>{m.archived.add('A')};
  await m.scan();
  assert.equal(m.sent.length,1);
});
test('省略号不应把未引用的长段正文重新存入本机摘录',async t=>{
  const m=await setup(t);
  m.text='确认一下'+'中间的演示内容'.repeat(600)+'明天决定';
  m.items=[{title:'确认时间',evidence:'确认一下…明天决定'}];
  await m.scan();
  const quote=(await m.disk()).sessions.A.items[0].evidence||'';
  assert.ok(quote.length<=280 && !quote.includes('中间的演示内容'),'实际保存了 '+quote.length+' 个字符');
});
test('不同项目的相似标题不能沿用已完成状态',async t=>{
  const m=await setup(t);
  m.text='核对甲项目的结算账单';m.items=[{title:m.text,evidence:m.text}];
  const first=(await m.scan()).sessions[0].items[0];
  assert.equal((await m.api('update',{sessionId:'A',itemId:first.id,status:'done'})).ok,true);
  const other='核对乙项目的结算账单';m.text+='。甲项目完成了。接下来'+other;m.items=[{title:other,evidence:other}];
  const s=await m.scan();
  assert.ok(s.sessions[0].items.some(x=>x.title===other&&x.status==='open'),JSON.stringify(s.sessions[0].items.map(x=>[x.title,x.status])));
});
test('同时保存两条，第一条失败时不能被第二条写回',async t=>{
  const m=await setup(t);
  m.items=[{title:'整理四月账单'},{title:'选好周末旅行目的地'}];
  const [a,b]=(await m.scan()).sessions[0].items;
  const done=x=>m.api('update',{sessionId:'A',itemId:x.id,status:'done'});
  // 只在此进程中模拟一次写盘失败，随后立即恢复文件系统函数。
  const original=fs.rename;
  let signal,release;
  const entered=new Promise(ok=>{signal=ok});
  const gate=new Promise(ok=>{release=ok});
  let first=true;
  fs.rename=async(...args)=>{
    if(first){first=false;signal();await gate;throw Error('模拟单次保存失败')}
    return original(...args);
  };
  syncBuiltinESMExports();
  try{
    const firstSave=done(a);
    await entered;
    const otherSave=done(b);
    await sleep(15);release();
    const results=await Promise.all([firstSave,otherSave]);
    assert.deepEqual(results.map(x=>x.ok),[false,true]);
    const disk=(await m.disk()).sessions.A.items;
    const memory=(await m.state()).sessions[0].items;
    const statuses=list=>[a,b].map(x=>list.find(y=>y.id===x.id).status);
    assert.deepEqual(statuses(memory),['open','done']);
    assert.deepEqual(statuses(disk),['open','done']);
  }finally{release();fs.rename=original;syncBuiltinESMExports()}
});
test('首次计划显示一段、模型 before，执行时不可直接改为两段、模型 after',async t=>{
  const m=await setup(t);
  const {plan}=await m.api('plan');
  assert.equal(plan.eligibleCount,1);
  assert.equal(plan.model,'before');
  m.ids.push('B');m.model='after';
  await m.api('scan');
  await waitIdle(m);
  assert.ok(m.sent.every(([id,model])=>id==='A'&&model===plan.model),JSON.stringify(m.sent));
});

// 手动推进时钟，无需等待十分钟。只接管长调度定时器，测试结束后恢复。
function clock(t) {
  const saved=globalThis.setTimeout, original=Date.now;
  let now=original(), timer=null;
  Date.now=()=>now;
  globalThis.setTimeout=(cb,ms,...args)=>{
    if(ms<590000) return saved(cb,ms,...args);
    timer={cb,ms};
    return {unref(){}};
  };
  t.after(()=>{Date.now=original;globalThis.setTimeout=saved});
  return async(m,limit)=>{
    if(!timer || timer.ms>limit)return false;
    const {cb,ms}=timer; timer=null;now+=ms+5;
    cb();await waitIdle(m);return true;
  };
}
async function waitIdle(m){
  for(let i=0;i<200;i++){
    await sleep(10);
    if(!(await m.state()).scanning){await sleep(20);return}
  }
  throw Error('等待调度结束超时');
}
test('整轮失败后的提前重试不应扫描新对话',async t=>{
  const m=await setup(t), advance=clock(t);
  await m.api('settings',{auto:true,intervalMinutes:60});
  m.available=false;
  const s=await m.scan();
  assert.equal(s.lastScan.status,'error');
  m.available=true;m.ids.push('B');
  await advance(m,605000);
  assert.ok(!m.sent.some(([id])=>id==='B'),JSON.stringify(m.sent));
});
test('每小时自动整理，A 持续失败超过一个周期后，B 仍应得到正常整理',async t=>{
  const m=await setup(t), advance=clock(t);
  await m.api('settings',{auto:true,intervalMinutes:60});
  m.onSend=id=>{if(id==='A')throw Error('演示会话 A 持续失败')};
  await m.scan();
  m.ids.push('B');
  const deadline=Date.now()+70*60000;
  for(let i=0;i<15 && Date.now()<deadline;i++){
    if(!await advance(m,deadline-Date.now()))break;
  }
  assert.ok(m.sent.some(([id])=>id==='B'),JSON.stringify(m.sent));
});

test('整个扫描期间写盘失败，界面应显示本轮结果没有保存',async t=>{
  const m=await setup(t);
  await m.state();
  const original=fs.rename;
  fs.rename=async()=>{throw Error('模拟整轮写入失败')};
  syncBuiltinESMExports();
  try{
    const s=await m.scan();
    assert.ok(s.lastScan.status!=='ok'||s.lastScan.error||s.saveError,'本轮显示 '+s.lastScan.status+'，错误提示 '+s.lastScan.error);
  }finally{fs.rename=original;syncBuiltinESMExports()}
});
