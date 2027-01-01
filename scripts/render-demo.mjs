// Render public README screenshots from the REAL stylesheet in client.js,
// using only fictional demo data. Nothing here reads the user's inbox state.
// Usage: node scripts/render-demo.mjs [outputDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] || path.join(root, 'docs'));
const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
const marker = '    const CSS_TEXT = `';
const cssStart = clientSrc.indexOf(marker) + marker.length;
const cssEnd = clientSrc.indexOf('`;', cssStart);
if (!marker || cssStart <= 0 || cssEnd <= cssStart) throw new Error('Could not extract CSS_TEXT from client.js');
const css = clientSrc.slice(cssStart, cssEnd);

const chromeCandidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const chrome = chromeCandidates.find((p) => fs.existsSync(p));
if (!chrome) throw new Error('Chrome/Edge not found; set CHROME_PATH');

function svg(size, paths, extra = '') {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"${extra}>${paths}</svg>`;
}
const icons = {
  refresh: (s) => svg(s, '<path d="M20 11a8 8 0 0 0-14.6-3.6L4 9"/><path d="M4 4v5h5"/><path d="M4 13a8 8 0 0 0 14.6 3.6L20 15"/><path d="M20 20v-5h-5"/>'),
  search: (s) => svg(s, '<circle cx="10.8" cy="10.8" r="6"/><path d="m15.4 15.4 4.1 4.1"/>'),
  arrow: (s) => svg(s, '<path d="M5 12h14M13 6l6 6-6 6"/>'),
  check: (s) => svg(s, '<path d="m5 12.5 4.2 4.2L19 7"/>'),
  archive: (s) => svg(s, '<rect x="4" y="4" width="16" height="4" rx="1.3"/><path d="M5.5 8v10.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V8M9.5 12.5h5"/>'),
  chevron: (s) => svg(s, '<path d="m6 9 6 6 6-6"/>'),
};

const rows = [
  { priority: 'high', kind: 'blue', kindLabel: '等你拍板', priorityReason: '周五晚上前', deadline: '周五晚上前', session: '秋季读书会策划', title: '确认秋季读书会的主题与时间', next: '选定主题和日期后，我再整理活动流程。' },
  { priority: 'high', kind: 'green', kindLabel: '等你的回答', priorityReason: '教练等你定时间', session: '英语口语练习计划', title: '确定每周口语练习的固定时段', next: '回复你能稳定参加的 2 个晚上。' },
  { priority: 'normal', kind: 'action', kindLabel: '等你去办', deadline: '下月15日前', session: '周末短途旅行', title: '比较两处住宿后定下预订方案', next: '看看备选民宿的取消政策，再选定其中一处。' },
  { priority: 'normal', kind: 'slate', kindLabel: '还没下文', session: '照片整理与备份', title: '把今年旅行照片按月份归档', next: '把散在相册里的照片整理成一个年度文件夹。' },
  { priority: 'normal', kind: 'blue', kindLabel: '等你拍板', session: '家常菜新菜单', title: '从三道备选汤品里选一道周末尝试', next: '选一道最想喝的，我把食材和步骤整理给你。' },
  { priority: 'normal', kind: 'green', kindLabel: '等你的回答', session: '阳台植物养护计划', title: '补充阳台朝向和每天日照时长', next: '回复朝向与大概日照时间，方便判断适合种什么。' },
];

const heroArt = `<svg class="ui-hero-art" viewBox="0 0 260 170" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M74 58h20l12 16h68l12-16h20"/>
  <path d="M74 58 52 104v24a13 13 0 0 0 13 13h150a13 13 0 0 0 13-13v-24l-22-46"/>
  <path d="M52 104h56l9 12h46l9-12h56" opacity="0.65"/>
  <rect x="106" y="27" width="64" height="45" rx="6" transform="rotate(-5 106 27)"/>
  <rect x="122" y="33" width="64" height="45" rx="6" transform="rotate(4 122 33)" opacity="0.7"/>
  <path d="M138 45h34M140 55h24" opacity="0.6"/>
  <path d="M206 20l3 8.2 8.2 3-8.2 3-3 8.2-3-8.2-8.2-3 8.2-3 3-8.2Z" fill="currentColor" stroke="none"/>
</svg>`;

function rowHtml(row) {
  return `<article class="ui-row" data-priority="${row.priority}">
    <div class="ui-row-main">
      <div class="ui-row-copy">
        <div class="ui-row-head">
          <span class="ui-kind ui-tone-${row.kind}">${row.kindLabel}</span>
          ${row.priority === 'high' ? '<span class="ui-kind ui-kind--priority">优先</span>' : ''}
          ${row.priority === 'high' && row.priorityReason ? `<span class="ui-priority-when">${row.priorityReason}</span>` : ''}
          ${row.deadline && row.deadline !== row.priorityReason ? `<span class="ui-date-chip">期限 ${row.deadline}</span>` : ''}
          <button type="button" class="ui-session-chip" title="打开原对话（不会改动待办状态）"><span class="ui-session-chip-text">${row.session}</span><span aria-hidden="true">↗</span></button>
        </div>
        <h3 class="ui-row-title">${row.title}</h3>
        <p class="ui-row-next"><span class="ui-next-kicker">下一步</span><span class="ui-row-next-text">${row.next}</span></p>
      </div>
      <div class="ui-row-actions">
        <button type="button" class="ui-btn ui-btn--primary ui-btn--xs"><span class="ui-btn-label">接着做</span>${icons.arrow(14)}</button>
        <button type="button" class="ui-btn ui-btn--secondary ui-btn--xs ui-row-done" title="标记为已完成" aria-label="标记为已完成">${icons.check(15)}<span class="ui-btn-label">完成</span></button>
        <button type="button" class="ui-row-toggle" aria-expanded="false" title="详情和更多操作" aria-label="更多操作"><span class="ui-more-dots" aria-hidden="true">···</span></button>
      </div>
    </div>
  </article>`;
}

const demo = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>未竟待办 · 界面预览（示例数据）</title>
<style>
${css}
html, body { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; }
:root {
  --dsh-titlebar: #f4f7fb; --dsh-title-text: #52677e; --dsh-win-text: #4f6077;
  --dsh-side: #f7f9fc; --dsh-side-text: #2e4560; --dsh-chat-text: #405a76; --dsh-muted: #8094ab;
  --dsh-side-border: #e5edf6; --dsh-nav-active: #e6f0ff; --dsh-nav-active-text: #1c5de0;
  --dsh-new-bg: #ffffff; --dsh-new-border: #dbe7f5; --dsh-main-bg: #ffffff;
  --dsh-logo-ink: #0e1b2c; --dsh-logo-badge-bg: #101820; --dsh-logo-badge-text: #ffffff;
}
body[data-ds-dark-theme] {
  --dsh-titlebar: #0a1118; --dsh-title-text: #8195aa; --dsh-win-text: #9fb2c8;
  --dsh-side: #0b121a; --dsh-side-text: #c7d4e2; --dsh-chat-text: #a9bbce; --dsh-muted: #6f8499;
  --dsh-side-border: #182532; --dsh-nav-active: #1a2b3d; --dsh-nav-active-text: #edf5ff;
  --dsh-new-bg: #131d28; --dsh-new-border: #273647; --dsh-main-bg: #0e1620;
  --dsh-logo-ink: #edf4fb; --dsh-logo-badge-bg: #edf4fb; --dsh-logo-badge-text: #0b121a;
}
body { font-family: "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif; background: var(--dsh-titlebar); color: var(--dsh-side-text); -webkit-font-smoothing: antialiased; }
.dsh-app { width: 100vw; height: 100vh; display: flex; flex-direction: column; background: var(--dsh-titlebar); }
.dsh-titlebar { height: 36px; flex: none; display: flex; align-items: center; justify-content: space-between; padding-left: 14px; color: var(--dsh-title-text); font-size: 13px; user-select: none; }
.dsh-menu { display: flex; gap: 22px; }
.dsh-win { display: flex; height: 100%; }
.dsh-win span { width: 46px; display: flex; align-items: center; justify-content: center; color: var(--dsh-win-text); }
.dsh-win svg { width: 12px; height: 12px; }
.dsh-body { flex: 1; min-height: 0; display: flex; background: var(--dsh-side); }
.dsh-side { width: 252px; flex: none; padding: 10px 12px 12px; display: flex; flex-direction: column; overflow: hidden; background: var(--dsh-side); color: var(--dsh-side-text); }
.dsh-logo { display: flex; align-items: center; gap: 7px; padding: 0 8px 14px; }
.dsh-logo-mark { width: 27px; height: 27px; flex: none; color: var(--dsh-logo-ink); }
.dsh-logo-word { font-size: 22px; font-weight: 800; letter-spacing: -.7px; color: var(--dsh-logo-ink); line-height: 1; }
.dsh-logo-badge { font-size: 9px; font-weight: 800; letter-spacing: 1.4px; padding: 4px 6px; border-radius: 4px; background: var(--dsh-logo-badge-bg); color: var(--dsh-logo-badge-text); line-height: 1; margin-top: 1px; }
.dsh-new { height: 38px; border-radius: 11px; background: var(--dsh-new-bg); border: 1px solid var(--dsh-new-border); color: var(--dsh-side-text); display: flex; align-items: center; justify-content: center; gap: 9px; font-size: 14px; font-weight: 600; margin-bottom: 12px; box-shadow: 0 1px 2px rgba(20,40,70,.04); }
.dsh-new svg { width: 17px; height: 17px; }
.dsh-nav { display: flex; flex-direction: column; gap: 2px; }
.dsh-nav-item { height: 35px; padding: 0 10px; border-radius: 10px; display: flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 500; color: var(--dsh-side-text); white-space: nowrap; }
.dsh-nav-item svg { width: 17px; height: 17px; flex: none; opacity: .9; }
.dsh-nav-item.active { background: var(--dsh-nav-active); color: var(--dsh-nav-active-text); font-weight: 700; }
.dsh-badge { margin-left: auto; min-width: 22px; height: 20px; line-height: 20px; padding: 0 6px; border-radius: 10px; background: #2f7df6; color: #fff; font-size: 11px; font-weight: 700; text-align: center; }
.dsh-section { display: flex; align-items: center; justify-content: space-between; padding: 15px 10px 7px; color: var(--dsh-muted); font-size: 12px; font-weight: 600; }
.dsh-section-icons { display: flex; gap: 11px; opacity: .7; }
.dsh-section-icons svg { width: 14px; height: 14px; }
.dsh-group { display: flex; flex-direction: column; gap: 1px; margin-bottom: 7px; }
.dsh-group-title { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 10px; font-size: 13px; font-weight: 600; color: var(--dsh-side-text); }
.dsh-folder { width: 15px; height: 15px; color: #5e8cff; flex: none; }
.dsh-chat { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 10px 0 16px; font-size: 12.5px; color: var(--dsh-chat-text); }
.dsh-chat .star { color: #f4b83d; font-size: 12px; width: 12px; flex: none; }
.dsh-chat .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-chat .time { margin-left: auto; color: var(--dsh-muted); font-size: 11px; flex: none; }
.dsh-more-chats { padding: 4px 10px 0 38px; color: var(--dsh-muted); font-size: 11.5px; }
.dsh-account { margin-top: auto; padding-top: 10px; border-top: 1px solid var(--dsh-side-border); display: flex; align-items: center; gap: 9px; font-size: 12.5px; color: var(--dsh-side-text); }
.dsh-avatar { width: 27px; height: 27px; border-radius: 50%; background: linear-gradient(135deg, #6f9cff, #7be6cf); color: #0e2f42; font-size: 12px; font-weight: 800; display: flex; align-items: center; justify-content: center; flex: none; }
.dsh-account .sub { margin-left: auto; color: var(--dsh-muted); font-size: 11px; }
.dsh-main { flex: 1; min-width: 0; height: 100%; position: relative; overflow: hidden; background: var(--dsh-main-bg); border-top-left-radius: 16px; box-shadow: -1px 0 0 rgba(24,62,110,.05); }
.dsh-main .ui-page { width: 100%; height: 100%; }
</style>
</head>
<body>
<div class="dsh-app">
  <div class="dsh-titlebar">
    <div class="dsh-menu"><span>应用</span><span>编辑</span></div>
    <div class="dsh-win">
      <span><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 6h8"/></svg></span>
      <span><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="8" height="8" rx="1"/></svg></span>
      <span><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg></span>
    </div>
  </div>
  <div class="dsh-body">
    <aside class="dsh-side">
      <div class="dsh-logo">
        <svg class="dsh-logo-mark" viewBox="0 0 32 32" fill="none"><path d="M5.5 18.2c2.2-5.4 7-8.3 12.4-7.5 3.8.6 6.2 2.9 8.2 6.7 1 1.9 2.2 2.8 4 2.6-1.5 2.4-3.4 3-5.2 2.2-1.8 3.1-5.6 5.2-10.6 5.2-5.6 0-9.6-3.3-9.6-8.4 0-.3 0-.6.8-.8Z" fill="currentColor"/><circle cx="12" cy="16.5" r="1.5" fill="var(--dsh-side)"/></svg>
        <span class="dsh-logo-word">deepseek</span><span class="dsh-logo-badge">HARNESS</span>
      </div>
      <div class="dsh-new"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>新会话</div>
      <nav class="dsh-nav">
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M9 5h3v2.5a1.8 1.8 0 1 0 3.6 0V5H19v4.2h-2.4a1.8 1.8 0 1 0 0 3.6H19V18h-4.2v-2.4a1.8 1.8 0 1 0-3.6 0V18H5v-5.2h2.4a1.8 1.8 0 1 0 0-3.6H5V5h4Z"/></svg>插件</div>
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M4 9l1.5-5h13L20 9"/><path d="M4 9c0 2 3 2 4 0 1 2 3 2 4 0 1 2 3 2 4 0 1 2 3 2 4 0"/><path d="M5.5 11.5V20h13v-8.5"/></svg>插件市场</div>
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="4" y="5" width="16" height="4" rx="1"/><path d="M6 9v9a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 18 18V9"/></svg>归档会话</div>
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 7h11M8 12h11M8 17h11"/><circle cx="4.5" cy="7" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="17" r="1"/></svg>会话管理</div>
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>自动化任务</div>
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 7 4 12l4.5 5M15.5 7 20 12l-4.5 5"/></svg>代码评审</div>
        <div class="dsh-nav-item active"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 8.5h8.5a3 3 0 0 1 3 3v2.3a3 3 0 0 1-3 3H11l-2.6 2v-2.1A3 3 0 0 1 6 13.8v-2.3a3 3 0 0 1 1-3Z"/><path d="M17 4.5h2a1.7 1.7 0 0 1 1.7 1.7v4.7l-1.9-1.3-1.8 1.3V4.5Z"/></svg>未竟待办<span class="dsh-badge">6</span></div>
        <div class="dsh-nav-item"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>更多</div>
      </nav>
      <div class="dsh-section"><span>工作区</span><span class="dsh-section-icons"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M7 12h10M10 17h4"/></svg><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></span></div>
      <div class="dsh-group">
        <div class="dsh-group-title"><svg class="dsh-folder" viewBox="0 0 24 24"><path d="M3.5 7a1.5 1.5 0 0 1 1.5-1.5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5V7Z" fill="currentColor"/></svg>产品与协作</div>
        <div class="dsh-chat"><span class="star">★</span><span class="name">春季读书会策划</span><span class="time">2天</span></div>
        <div class="dsh-chat"><span class="star">★</span><span class="name">周末短途旅行</span><span class="time">5天</span></div>
        <div class="dsh-chat"><span class="name">小厨房新菜单</span><span class="time">1周</span></div>
      </div>
      <div class="dsh-group">
        <div class="dsh-group-title"><svg class="dsh-folder" viewBox="0 0 24 24"><path d="M3.5 7a1.5 1.5 0 0 1 1.5-1.5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5V7Z" fill="currentColor"/></svg>生活与成长</div>
        <div class="dsh-chat"><span class="star">★</span><span class="name">照片整理与备份</span><span class="time">3天</span></div>
        <div class="dsh-chat"><span class="star">★</span><span class="name">阳台植物养护计划</span><span class="time">1周</span></div>
        <div class="dsh-chat"><span class="name">英语口语练习计划</span><span class="time">2周</span></div>
        <div class="dsh-more-chats">展开其余 4 个会话</div>
      </div>
      <div class="dsh-account"><div class="dsh-avatar">示</div><div>示例用户</div><span class="sub">本地工作区</span></div>
    </aside>
    <main class="dsh-main">
<div class="ui-page">
  <div class="ui-shell">
    <div class="ui-hero-wrap">
      <header class="ui-hero ui-hero--compact">
        <div class="ui-hero-copy">
          <h1 class="ui-hero-title">未竟待办</h1>
          <p class="ui-hero-sub">今天先看哪一件？ · 上次整理 2 分钟前</p>
        </div>
        <div class="ui-hero-side ui-hero-side--compact">
          <button type="button" class="ui-rescan" aria-label="重新整理我的对话">${icons.refresh(15)}<span>重新整理</span></button>
          <button type="button" class="ui-details-toggle" aria-expanded="false">整理详情${icons.chevron(14)}</button>
        </div>
      </header>
    </div>
    <div class="ui-tabbar">
      <div class="ui-tabbar-row">
        <div class="ui-tabs" role="tablist" aria-label="待办分类">
          <button type="button" role="tab" class="ui-tab" aria-selected="true"><span class="ui-tab-label">待处理</span><span class="ui-tab-count">6</span></button>
          <button type="button" role="tab" class="ui-tab" aria-selected="false"><span class="ui-tab-label">进行中</span><span class="ui-tab-count">1</span></button>
          <button type="button" role="tab" class="ui-tab" aria-selected="false"><span class="ui-tab-label">已结束</span><span class="ui-tab-count">8</span></button>
        </div>
        <div class="ui-tabbar-tools">
          <button type="button" class="ui-onlypriority" aria-pressed="false" title="只显示当前页签和筛选下值得优先处理的事项"><span>只看优先</span><span class="ui-onlypriority-count">2</span></button>
          <div class="ui-viewswitch" role="group" aria-label="显示方式">
            <button type="button" class="ui-viewswitch-btn" aria-pressed="true">清单</button>
            <button type="button" class="ui-viewswitch-btn" aria-pressed="false">按对话</button>
          </div>
        </div>
      </div>
      <div class="ui-other-priority" role="group" aria-label="其他页签的优先事项">
        <button type="button" class="ui-other-priority-btn">进行中还有 1 件优先 · 去看看</button>
      </div>
    </div>
    <div class="ui-toolbar">
      <div class="ui-searchbox"><span class="ui-search-icon" aria-hidden="true">${icons.search(15)}</span><input type="search" class="ui-search-input" placeholder="搜索事项、下一步或对话" aria-label="搜索待办"></div>
      <select class="ui-kind-filter" aria-label="按类型筛选" title="按事项类型筛选"><option selected>全部</option><option>等你拍板</option><option>等你去办</option><option>等你的回答</option><option>还没下文</option></select>
      <button type="button" class="ui-filterchip" aria-pressed="true" title="低优先默认收起；示例中已收起 1 条">低优先已收起</button>
    </div>
    <div class="ui-resultbar">
      <span>显示 6 条 / 共 7 条 · 低优先已收好 1 条</span>
      <button type="button" class="ui-minilink" title="把收起的低优先事项也显示出来">显示这 1 条低优先</button>
    </div>
    <div class="ui-content">
      <div class="ui-list">
        ${rows.map(rowHtml).join('\n')}
      </div>
    </div>
  </div>
</div>
    </main>
  </div>
</div>
<script>
  if (new URLSearchParams(location.search).get('theme') === 'dark') {
    document.body.setAttribute('data-ds-dark-theme', '');
  }
</script>
</body>
</html>
`;

fs.mkdirSync(outDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unfinished-inbox-demo-'));
const htmlPath = path.join(tmp, 'demo.html');
fs.writeFileSync(htmlPath, demo, 'utf8');
const url = pathToFileURL(htmlPath).href;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

for (const [theme, fileName] of [['light', 'screenshot-light.png'], ['dark', 'screenshot-dark.png']]) {
  const out = path.join(outDir, fileName);
  try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions',
    '--force-device-scale-factor=1', '--window-size=1440,960', '--run-all-compositor-stages-before-draw',
    '--virtual-time-budget=2000', `--user-data-dir=${path.join(tmp, 'chrome-' + theme)}`, `--screenshot=${out}`,
    theme === 'dark' ? `${url}?theme=dark` : url,
  ];
  const res = spawnSync(chrome, args, { encoding: 'utf8', timeout: 60_000 });
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(out) && Date.now() < deadline) {
    // Chrome writes the screenshot before exiting; wait briefly for the filesystem.
    sleep(250);
  }
  if (!fs.existsSync(out)) {
    throw new Error(`Chrome did not produce ${fileName}. status=${res.status} stderr=${res.stderr}`);
  }
  console.log(`${fileName}: ${fs.statSync(out).size} bytes`);
}
fs.rmSync(tmp, { recursive: true, force: true });
