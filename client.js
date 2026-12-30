/**
 * 未竟待办 / Unfinished Inbox — 客户端 UI
 *
 * 零 import 的纯 ESM 脚本：由 DSH Web 客户端模块加载器装载。
 * 只负责界面：侧边栏入口 + 徽标、主面板（待处理 / 进行中 / 已结束）。
 * 数据契约以 Host 的 index.js 为准（/unfinished-inbox/api/state|scan|update）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-unfinished-inbox',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const API_BASE = '/unfinished-inbox/api';
    const API_HEADER = 'x-dsh-unfinished-inbox';
    const STYLE_ID = 'dsh-unfinished-inbox-styles';
    const IDLE_POLL_MS = 60000; // 空闲轮询；只有查看面板/侧边栏徽标时才进行，页面隐藏时暂停
    const SCAN_POLL_MS = 1200; // 扫描中的进度轮询
    const SCAN_RETRY_POLL_MS = 2500; // 扫描中但连接出错时的退避
    const STATE_TIMEOUT_MS = 12000;
    const UPDATE_TIMEOUT_MS = 15000;
    const SCAN_TIMEOUT_MS = 10000;
    const VIEW_STORAGE_KEY = 'dsh-unfinished-inbox:view';
    const LOW_STORAGE_KEY = 'dsh-unfinished-inbox:hide-low';
    const OVERVIEW_STORAGE_KEY = 'dsh-unfinished-inbox:open-overviews';

    const TAB_DEFS = [
      { id: 'open', label: '待处理' },
      { id: 'doing', label: '进行中' },
      { id: 'ended', label: '已结束' },
    ];

    const AUTO_OPTIONS = [
      { value: 'off', label: '关闭' },
      { value: '60', label: '每 1 小时' },
      { value: '360', label: '每 6 小时' },
      { value: '1440', label: '每天' },
    ];

    const KIND_META = {
      awaiting_approval: { label: '等你拍板', tone: 'blue' },
      pending_action: { label: '等你去办', tone: 'action' },
      open_question: { label: '等你的回答', tone: 'green' },
      unfinished: { label: '还没下文', tone: 'slate' },
    };

    const ENDED_META = {
      done: { label: '已完成', tone: 'green' },
      dismissed: { label: '已搁置', tone: 'slate' },
      resolved: { label: '重扫后未再列出', tone: 'neutral' },
    };

    // ---------------------------------------------------------------------
    // 小工具
    // ---------------------------------------------------------------------

    function textOf(value) {
      return typeof value === 'string' ? value : '';
    }

    function trimmed(value) {
      return textOf(value).trim();
    }

    function countOf(value) {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }

    function shortTitle(title, max) {
      const s = String(title == null ? '' : title);
      return s.length > max ? s.slice(0, max) + '…' : s;
    }

    function autoPriorityOfItem(item) {
      if (item && (item.autoPriority === 'high' || item.autoPriority === 'normal' || item.autoPriority === 'low')) {
        return item.autoPriority;
      }
      if (item && (item.priority === 'high' || item.priority === 'low')) return item.priority;
      return 'normal';
    }

    function priorityOverrideOfItem(item) {
      return item && (item.priorityOverride === 'high' || item.priorityOverride === 'normal')
        ? item.priorityOverride
        : null;
    }

    function effectivePriorityOfItem(item) {
      const override = priorityOverrideOfItem(item);
      if (override) return override;
      return autoPriorityOfItem(item);
    }

    function itemPriority(item) {
      if (item && (item.priority === 'high' || item.priority === 'normal' || item.priority === 'low')) {
        return item.priority;
      }
      return effectivePriorityOfItem(item);
    }

    // A short, human-readable reason shown right beside the coral badge.
    // Manual choices, old unverifiable red flags, and fresh verified AI
    // judgments are deliberately distinguishable at a glance.
    function priorityShortLabel(item) {
      if (itemPriority(item) !== 'high') return '';
      const override = priorityOverrideOfItem(item);
      const auto = autoPriorityOfItem(item);
      if (override === 'high' && auto !== 'high') return '你手动设为优先';
      const reason = trimmed(item.priorityReason);
      if (auto === 'high' && item.priorityQuoteVerified === true) return reason || '已核对原话';
      if (auto === 'high') {
        return reason
          ? reason + '（旧版，未核对原话）'
          : '旧版标记，未记录具体依据';
      }
      return '你手动设为优先';
    }

    function priorityDeadline(item) {
      const deadline = trimmed(item.deadline);
      if (!deadline) return '';
      if (itemPriority(item) === 'high'
        && autoPriorityOfItem(item) === 'high'
        && deadline === trimmed(item.priorityReason)) {
        return '';
      }
      return deadline;
    }

    function priorityLabelOf(value) {
      return value === 'high' ? '优先' : (value === 'low' ? '低优先' : '普通');
    }

    function autoPriorityBasis(item) {
      const auto = autoPriorityOfItem(item);
      if (auto !== 'high') return '';
      if (item.priorityQuoteVerified === true) {
        const role = item.priorityQuoteRole === 'assistant' ? '助手当时说' : '你当时说';
        return role + '：' + trimmed(item.priorityQuote);
      }
      const reason = trimmed(item.priorityReason);
      return reason
        ? '旧版依据（未核对原话）：' + reason
        : '旧版标记，未记录具体依据（旧版没有可核对的原话）';
    }

    function itemKey(sessionId, itemId) {
      return String(sessionId) + '\u0000' + String(itemId);
    }

    function isDocumentHidden() {
      return typeof document !== 'undefined' && document.hidden === true;
    }

    function isScanningState(state) {
      if (!state) return false;
      if (state.scanning === true) return true;
      return Boolean(state.lastScan && state.lastScan.status === 'running');
    }

    function kindInfo(kind) {
      return KIND_META[kind] || { label: '未竟事项', tone: 'neutral' };
    }

    function modelName(model) {
      if (!model || typeof model !== 'object') return '';
      const name = trimmed(model.model);
      return name || trimmed(model.provider);
    }

    function modelFull(model) {
      if (!model || typeof model !== 'object') return '';
      const provider = trimmed(model.provider);
      const name = trimmed(model.model);
      if (!provider) return name;
      if (!name) return provider;
      const lowerName = name.toLowerCase();
      const lowerProvider = provider.toLowerCase();
      if (lowerName.indexOf('/') !== -1 || lowerName.indexOf(lowerProvider) !== -1) return name;
      return provider + ' / ' + name;
    }

    function relativeShort(ts, now) {
      const t = Number(ts);
      if (!Number.isFinite(t) || t <= 0) return '';
      const diff = Math.max(0, now - t);
      const minutes = Math.floor(diff / 60000);
      if (minutes < 1) return '刚刚';
      if (minutes < 60) return minutes + ' 分钟前';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + ' 小时前';
      const days = Math.floor(hours / 24);
      if (days === 1) return '昨天';
      if (days < 7) return days + ' 天前';
      const date = new Date(t);
      const nowDate = new Date(now);
      const md = date.getMonth() + 1 + ' 月 ' + date.getDate() + ' 日';
      return date.getFullYear() === nowDate.getFullYear() ? md : date.getFullYear() + ' 年 ' + md;
    }

    function formatFullTime(ts) {
      const t = Number(ts);
      if (!Number.isFinite(t) || t <= 0) return '';
      const d = new Date(t);
      if (Number.isNaN(d.getTime())) return '';
      const pad = function (n) { return n < 10 ? '0' + n : String(n); };
      return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function formatTokenCount(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return '0';
      if (n < 1000) return String(Math.round(n));
      if (n < 1000000) return String(Math.round(n / 100) / 10) + 'k';
      return String(Math.round(n / 100000) / 10) + 'M';
    }

    function scanSummary(lastScan, now) {
      const status = lastScan && lastScan.status ? lastScan.status : 'never';
      if (status === 'never') return { text: '还没有整理过', title: '' };
      if (status === 'running') {
        const finished = Number(lastScan.finishedAt) || 0;
        if (!finished) return { text: '正在整理这次对话…', title: '' };
        return { text: '上次整理 ' + relativeShort(finished, now), title: formatFullTime(finished) };
      }
      if (status === 'stopped') {
        const ts = Number(lastScan.finishedAt || lastScan.startedAt) || 0;
        return { text: '上次整理已手动停止', title: ts ? formatFullTime(ts) : '' };
      }
      const ts = Number(lastScan.finishedAt || lastScan.startedAt) || 0;
      if (!ts) return { text: '已整理', title: '' };
      return { text: '上次整理 ' + relativeShort(ts, now), title: formatFullTime(ts) };
    }

    // 整理范围：与 host normalizeScope 保持一致的显示/提交格式。
    function readScope(value) {
      const source = value && typeof value === 'object' ? value : {};
      const days = Number(source.days) === 7 ? 7 : 30;
      const project = trimmed(source.project);
      const mode = source.mode === 'project' && project ? 'project' : (source.mode === 'days' ? 'days' : 'all');
      return { mode: mode, days: days, project: mode === 'project' ? project : '' };
    }

    function scopeText(value) {
      const scope = readScope(value);
      if (scope.mode === 'days') return '最近 ' + scope.days + ' 天新建的对话';
      if (scope.mode === 'project') return '项目「' + scope.project + '」';
      return '全部历史对话';
    }

    function scopeValue(value) {
      const scope = readScope(value);
      if (scope.mode === 'days') return 'days:' + scope.days;
      if (scope.mode === 'project') return 'project:' + scope.project;
      return 'all';
    }

    function scopeFromValue(value) {
      const text = String(value == null ? '' : value);
      if (text === 'days:7' || text === 'days:30') {
        return { mode: 'days', days: Number(text.slice(5)), project: '' };
      }
      if (text.indexOf('project:') === 0 && text.length > 8) {
        return { mode: 'project', days: 30, project: text.slice(8) };
      }
      return { mode: 'all', days: 30, project: '' };
    }

    function scopeChoices(current, projects) {
      const scope = readScope(current);
      const choices = [
        { value: 'all', label: '全部历史' },
        { value: 'days:30', label: '最近 30 天新建' },
        { value: 'days:7', label: '最近 7 天新建' },
      ];
      const names = [];
      (Array.isArray(projects) ? projects : []).forEach(function (name) {
        const clean = trimmed(name);
        if (clean && names.indexOf(clean) < 0) names.push(clean);
      });
      if (scope.mode === 'project' && scope.project && names.indexOf(scope.project) < 0) names.push(scope.project);
      names.sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
      names.forEach(function (name) { choices.push({ value: 'project:' + name, label: '项目：' + name }); });
      return choices;
    }

    function statusInTab(status, tab) {
      if (tab === 'ended') return status === 'done' || status === 'dismissed' || status === 'resolved';
      return status === tab;
    }

    function countTotals(state) {
      const totals = { open: 0, doing: 0, done: 0, dismissed: 0, resolved: 0 };
      if (!state) return totals;
      const src = state.totals && typeof state.totals === 'object' ? state.totals : null;
      const keys = ['open', 'doing', 'done', 'dismissed', 'resolved'];
      const hasAll = Boolean(src && keys.every(function (key) { return typeof src[key] === 'number'; }));
      if (hasAll) {
        keys.forEach(function (key) { totals[key] = countOf(src[key]); });
        return totals;
      }
      // 容错：totals 缺失时从会话里数一遍
      const sessions = Array.isArray(state.sessions) ? state.sessions : [];
      sessions.forEach(function (session) {
        if (!session || !Array.isArray(session.items)) return;
        session.items.forEach(function (item) {
          if (item && Object.prototype.hasOwnProperty.call(totals, item.status)) totals[item.status] += 1;
        });
      });
      return totals;
    }

    function countActiveSessions(state) {
      if (!state || !Array.isArray(state.sessions)) return 0;
      let count = 0;
      state.sessions.forEach(function (session) {
        if (!session || !Array.isArray(session.items)) return;
        const active = session.items.some(function (item) {
          return item && (item.status === 'open' || item.status === 'doing');
        });
        if (active) count += 1;
      });
      return count;
    }

    function prefGet(key, fallback) {
      try {
        if (typeof localStorage === 'undefined') return fallback;
        const value = localStorage.getItem(key);
        return value == null ? fallback : value;
      } catch (error) {
        return fallback;
      }
    }

    function prefSet(key, value) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
      } catch (error) { /* 无痕模式或存储被禁时不记住偏好即可 */ }
    }

    function tabEntries(state, tab) {
      const entries = [];
      if (!state || !Array.isArray(state.sessions)) return entries;
      state.sessions.forEach(function (session) {
        if (!session || typeof session !== 'object' || !Array.isArray(session.items)) return;
        session.items.forEach(function (item) {
          if (item && typeof item === 'object' && statusInTab(item.status, tab)) {
            entries.push({ session: session, item: item });
          }
        });
      });
      return entries;
    }

    function matchesEntry(entry, query, kind) {
      const item = entry.item || {};
      if (kind !== 'all' && item.kind !== kind) return false;
      if (!query) return true;
      const session = entry.session || {};
      const haystack = [
        item.title, item.detail, item.evidence, item.nextStep,
        session.title, session.projectName,
      ].map(function (value) { return trimmed(value); }).join('\n').toLowerCase();
      return haystack.indexOf(query) !== -1;
    }

    function filterEntries(entries, options) {
      const opts = options || {};
      const query = trimmed(opts.query).toLowerCase();
      const kind = trimmed(opts.kind) || 'all';
      const matched = entries.filter(function (entry) { return matchesEntry(entry, query, kind); });
      const lowCount = matched.filter(function (entry) { return entry.item && entry.item.priority === 'low'; }).length;
      // 搜索时总是搜索全部事项；只有没输入搜索词时才收起低优先，避免“搜不到”的困惑。
      const hideLowActive = Boolean(opts.hideLow) && !query && opts.tab !== 'ended';
      const visible = hideLowActive
        ? matched.filter(function (entry) { return !(entry.item && entry.item.priority === 'low'); })
        : matched;
      return {
        items: visible,
        matchedCount: matched.length,
        lowCount: lowCount,
        hiddenLow: hideLowActive ? lowCount : 0,
        hideLowActive: hideLowActive,
        filtering: Boolean(query) || kind !== 'all',
      };
    }

    function groupEntries(entries) {
      const map = new Map();
      entries.forEach(function (entry) {
        const sid = entry && entry.session ? trimmed(entry.session.sessionId) : '';
        if (!sid) return;
        if (!map.has(sid)) map.set(sid, { session: entry.session, items: [] });
        map.get(sid).items.push(entry.item);
      });
      const priorityRank = { high: 0, normal: 1, low: 2 };
      const groups = Array.from(map.values());
      groups.forEach(function (group) {
        // Within a conversation, red/high items come first too, then recency.
        group.items.sort(function (a, b) {
          const pa = a && priorityRank[a.priority] != null ? priorityRank[a.priority] : 1;
          const pb = b && priorityRank[b.priority] != null ? priorityRank[b.priority] : 1;
          if (pa !== pb) return pa - pb;
          return (Number(b && b.updatedAt) || 0) - (Number(a && a.updatedAt) || 0);
        });
      });
      function activeHighCount(group) {
        return group.items.filter(function (item) {
          return item && item.priority === 'high' && (item.status === 'open' || item.status === 'doing');
        }).length;
      }
      groups.sort(function (a, b) {
        // "By conversation" must not bury red items: conversations containing
        // high-priority open/doing items come first (more first), then by the
        // conversation's last activity, then the group's freshest item.
        const ha = activeHighCount(a);
        const hb = activeHighCount(b);
        if ((ha > 0) !== (hb > 0)) return ha > 0 ? -1 : 1;
        if (ha !== hb) return hb - ha;
        const sa = Number(a.session && a.session.updatedAt) || 0;
        const sb = Number(b.session && b.session.updatedAt) || 0;
        if (sa !== sb) return sb - sa;
        const ia = Math.max(0, ...a.items.map(function (item) { return Number(item && item.updatedAt) || 0; }));
        const ib = Math.max(0, ...b.items.map(function (item) { return Number(item && item.updatedAt) || 0; }));
        return ib - ia;
      });
      return groups;
    }

    function sortFlatEntries(entries) {
      const rank = { high: 0, normal: 1, low: 2 };
      return entries.slice().sort(function (a, b) {
        const pa = (a.item && rank[a.item.priority] != null) ? rank[a.item.priority] : 1;
        const pb = (b.item && rank[b.item.priority] != null) ? rank[b.item.priority] : 1;
        if (pa !== pb) return pa - pb;
        const sa = Number(a.session && a.session.updatedAt) || 0;
        const sb = Number(b.session && b.session.updatedAt) || 0;
        if (sa !== sb) return sb - sa;
        const ia = Number(a.item && a.item.updatedAt) || 0;
        const ib = Number(b.item && b.item.updatedAt) || 0;
        return ib - ia;
      });
    }

    // ---------------------------------------------------------------------
    // HTTP
    // ---------------------------------------------------------------------

    async function postJson(path, body, timeoutMs) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller
        ? setTimeout(function () { controller.abort(); }, timeoutMs || STATE_TIMEOUT_MS)
        : null;
      try {
        let response;
        try {
          response = await fetch(API_BASE + path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [API_HEADER]: '1' },
            body: JSON.stringify(body || {}),
            cache: 'no-store',
            signal: controller ? controller.signal : undefined,
          });
        } catch (error) {
          if (error && error.name === 'AbortError') throw new Error('请求超时');
          throw new Error('连接不到待办服务');
        }
        let data = null;
        try { data = await response.json(); } catch (error) { data = null; }
        if (!response.ok || !data || data.ok !== true) {
          let message = data && typeof data.error === 'string' ? data.error : '';
          if (!message) {
            message = response.status === 403 ? '请求被拒绝'
              : response.status === 404 ? '待办服务还没准备好'
              : '待办服务暂时不可用';
          }
          const failure = new Error(message);
          failure.status = response.status;
          throw failure;
        }
        return data;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    // ---------------------------------------------------------------------
    // 轻量共享 store：侧边栏徽标与主面板共用，只有一个轮询循环
    // ---------------------------------------------------------------------

    function createStore() {
      const listeners = new Set();
      let disposed = false;
      let timer = null;
      let noticeTimer = null;
      let inflight = null; // 进行中的 /state 请求
      let requestSeq = 0; // 所有会带回 state 的请求序号（用于拒绝过期响应）
      let mutationSeq = 0;
      let lastStateRid = 0;
      let baseState = null; // 最近一次接受的服务端 state（不含乐观覆盖）
      let pending = Object.create(null); // key -> { token, sessionId, itemId, status, at }
      let pendingPriority = Object.create(null); // key -> { token, sessionId, itemId, override, at }
      const statusVersion = Object.create(null); // key -> latest issued status mutation
      const appliedStatusVersion = Object.create(null);
      const priorityVersion = Object.create(null); // key -> latest issued priority mutation
      const appliedPriorityVersion = Object.create(null);
      let noticeSeq = 0;

      let snapshot = {
        state: null,
        loading: true,
        connection: { ok: true, message: '' },
        scanBusy: false,
        notice: null,
      };

      function publish() {
        if (disposed) return;
        Array.from(listeners).forEach(function (listener) {
          try { listener(snapshot); } catch (error) { /* 订阅者出错不影响其他订阅者 */ }
        });
      }

      function commit(changes) {
        if (disposed) return false;
        let changed = false;
        const next = Object.assign({}, snapshot);
        Object.keys(changes).forEach(function (key) {
          const value = changes[key];
          if (key === 'connection') {
            const cur = snapshot.connection;
            if (cur.ok !== value.ok || cur.message !== (value.message || '')) {
              next.connection = { ok: Boolean(value.ok), message: value.message || '' };
              changed = true;
            }
          } else if (!Object.is(snapshot[key], value)) {
            next[key] = value;
            changed = true;
          }
        });
        if (!changed) return false;
        snapshot = next;
        publish();
        return true;
      }

      // 把乐观覆盖叠加到服务端 state 上（不修改 baseState）
      function applyPending(base, pendingMap) {
        const keys = Object.keys(pendingMap);
        const priorityKeys = Object.keys(pendingPriority);
        if (!base || (keys.length === 0 && priorityKeys.length === 0)) return base;
        let totals = base.totals && typeof base.totals === 'object' ? Object.assign({}, base.totals) : null;
        let anyChanged = false;
        const sessions = Array.isArray(base.sessions) ? base.sessions.map(function (session) {
          if (!session || !Array.isArray(session.items)) return session;
          let sessionChanged = false;
          let itemCounts = session.itemCounts && typeof session.itemCounts === 'object' ? Object.assign({}, session.itemCounts) : null;
          const items = session.items.map(function (item) {
            if (!item) return item;
            const patch = pendingMap[itemKey(session.sessionId, item.id)];
            let nextItem = item;
            if (patch && patch.status !== item.status) {
              const from = item.status;
              const to = patch.status;
              if (totals) {
                if (typeof totals[from] === 'number') totals[from] -= 1;
                if (typeof totals[to] === 'number') totals[to] += 1;
              }
              if (itemCounts) {
                if (typeof itemCounts[from] === 'number') itemCounts[from] -= 1;
                if (typeof itemCounts[to] === 'number') itemCounts[to] += 1;
              }
              nextItem = Object.assign({}, nextItem, { status: to, updatedAt: patch.at, statusSince: patch.at });
              sessionChanged = true;
            }
            const priorityPatch = pendingPriority[itemKey(session.sessionId, item.id)];
            if (priorityPatch) {
              const override = priorityPatch.override;
              const priority = effectivePriorityOfItem({ autoPriority: autoPriorityOfItem(nextItem), priorityOverride: override });
              if (nextItem.priorityOverride !== override || nextItem.priority !== priority) {
                nextItem = Object.assign({}, nextItem, { priorityOverride: override, priority: priority });
                sessionChanged = true;
              }
            }
            return nextItem;
          });
          if (!sessionChanged) return session;
          anyChanged = true;
          const nextSession = Object.assign({}, session, { items: items });
          if (itemCounts) nextSession.itemCounts = itemCounts;
          return nextSession;
        }) : base.sessions;
        if (!anyChanged) return base;
        const nextBase = Object.assign({}, base, { sessions: sessions });
        if (totals) nextBase.totals = totals;
        return nextBase;
      }

      function rebuild() {
        return applyPending(baseState, pending);
      }

      // 更新响应晚于其它 state 响应时，把已知成功的结果补进 base，避免 UI 回跳
      function patchBaseItem(sessionId, itemId, status, at) {
        if (!baseState || !Array.isArray(baseState.sessions)) return;
        let totals = baseState.totals && typeof baseState.totals === 'object' ? Object.assign({}, baseState.totals) : null;
        let anyChanged = false;
        const sessions = baseState.sessions.map(function (session) {
          if (!session || String(session.sessionId) !== sessionId || !Array.isArray(session.items)) return session;
          let sessionChanged = false;
          let itemCounts = session.itemCounts && typeof session.itemCounts === 'object' ? Object.assign({}, session.itemCounts) : null;
          const items = session.items.map(function (item) {
            if (!item || String(item.id) !== itemId || item.status === status) return item;
            const from = item.status;
            if (totals) {
              if (typeof totals[from] === 'number') totals[from] -= 1;
              if (typeof totals[status] === 'number') totals[status] += 1;
            }
            if (itemCounts) {
              if (typeof itemCounts[from] === 'number') itemCounts[from] -= 1;
              if (typeof itemCounts[status] === 'number') itemCounts[status] += 1;
            }
            sessionChanged = true;
            return Object.assign({}, item, { status: status, updatedAt: at, statusSince: at });
          });
          if (!sessionChanged) return session;
          anyChanged = true;
          const nextSession = Object.assign({}, session, { items: items });
          if (itemCounts) nextSession.itemCounts = itemCounts;
          return nextSession;
        });
        if (!anyChanged) return;
        baseState = Object.assign({}, baseState, { sessions: sessions });
        if (totals) baseState.totals = totals;
      }

      function patchBaseItemPriority(sessionId, itemId, override) {
        if (!baseState || !Array.isArray(baseState.sessions)) return;
        let anyChanged = false;
        const sessions = baseState.sessions.map(function (session) {
          if (!session || String(session.sessionId) !== sessionId || !Array.isArray(session.items)) return session;
          let changed = false;
          const items = session.items.map(function (item) {
            if (!item || String(item.id) !== itemId) return item;
            const priority = effectivePriorityOfItem({
              autoPriority: autoPriorityOfItem(item),
              priorityOverride: override,
            });
            if (item.priorityOverride === override && item.priority === priority) return item;
            changed = true;
            return Object.assign({}, item, { priorityOverride: override, priority: priority });
          });
          if (!changed) return session;
          anyChanged = true;
          return Object.assign({}, session, { items: items });
        });
        if (!anyChanged) return;
        baseState = Object.assign({}, baseState, { sessions: sessions });
      }

      function findItem(state, sessionId, itemId) {
        if (!state || !Array.isArray(state.sessions)) return null;
        for (let i = 0; i < state.sessions.length; i += 1) {
          const session = state.sessions[i];
          if (!session || String(session.sessionId) !== sessionId || !Array.isArray(session.items)) continue;
          for (let j = 0; j < session.items.length; j += 1) {
            const item = session.items[j];
            if (item && String(item.id) === itemId) return item;
          }
        }
        return null;
      }

      function clearTimer() {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      }

      function pollDelay() {
        const state = snapshot.state;
        if (isScanningState(state)) return snapshot.connection.ok ? SCAN_POLL_MS : SCAN_RETRY_POLL_MS;
        return IDLE_POLL_MS;
      }

      function schedule() {
        clearTimer();
        if (disposed || listeners.size === 0 || isDocumentHidden()) return;
        timer = setTimeout(function () {
          timer = null;
          void refresh();
        }, pollDelay());
      }

      function refresh() {
        if (disposed) return Promise.resolve();
        if (isDocumentHidden()) return Promise.resolve();
        if (inflight) return inflight; // 防抖：不并发轮询
        clearTimer();
        const rid = ++requestSeq;
        let p;
        p = postJson('/state', {}, STATE_TIMEOUT_MS).then(function (data) {
          if (!data || !data.state || typeof data.state !== 'object') throw new Error('待办服务返回了意外结果');
          const changes = { loading: false, connection: { ok: true, message: '' } };
          if (rid > lastStateRid) {
            lastStateRid = rid;
            baseState = data.state;
            changes.state = rebuild();
          }
          commit(changes);
        }).catch(function (error) {
          const message = error && error.message ? error.message : '连接不到待办服务';
          commit({ loading: false, connection: { ok: false, message: message } });
        }).finally(function () {
          if (inflight === p) inflight = null;
          schedule();
        });
        inflight = p;
        return p;
      }

      function onVisibility() {
        if (disposed) return;
        if (isDocumentHidden()) {
          clearTimer();
          return;
        }
        if (listeners.size === 0) return;
        void refresh();
      }

      function subscribe(listener) {
        if (typeof listener !== 'function' || disposed) return function () {};
        const first = listeners.size === 0;
        listeners.add(listener);
        if (first) {
          if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', onVisibility);
          }
          if (!inflight) void refresh(); // 首次订阅立即拉取
        }
        try { listener(snapshot); } catch (error) { /* ignore */ }
        return function unsubscribe() {
          if (!listeners.has(listener)) return;
          listeners.delete(listener);
          if (listeners.size === 0) {
            clearTimer();
            if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
              document.removeEventListener('visibilitychange', onVisibility);
            }
          }
        };
      }

      function retry() {
        if (disposed) return Promise.resolve();
        if (snapshot.state === null) commit({ loading: true });
        return refresh();
      }

      function triggerScan(planToken, options) {
        if (disposed || snapshot.scanBusy) return Promise.resolve(false);
        commit({ scanBusy: true });
        const rid = ++requestSeq;
        const payload = {};
        if (typeof planToken === 'string' && planToken) payload.planToken = planToken;
        // First-run auto-sort consent travels with the confirmed start, so a
        // stale preview (409) or a cancelled click never saves "on".
        if (options && typeof options.auto === 'boolean') {
          payload.auto = options.auto;
          if (Number.isFinite(Number(options.intervalMinutes))) payload.intervalMinutes = Number(options.intervalMinutes);
        }
        return postJson('/scan', payload, SCAN_TIMEOUT_MS).then(function (data) {
          if (!data || typeof data !== 'object') throw new Error('待办服务返回了意外结果');
          const next = data.state && typeof data.state === 'object' ? data.state : null;
          if (next) {
            const scanningNow = next.scanning === true && !(snapshot.state && snapshot.state.scanning === true);
            if (rid > lastStateRid || scanningNow) {
              if (rid > lastStateRid) lastStateRid = rid;
              baseState = next;
              commit({ state: rebuild() });
            }
          }
          return true;
        }).catch(function (error) {
          const reason = error && error.message ? '（' + error.message + '）' : '';
          notify('没能开始整理' + reason + '，稍后再试一次。', { ttl: 9000 });
          return false;
        }).finally(function () {
          commit({ scanBusy: false });
          schedule();
        });
      }

      function setStatus(sessionId, itemId, status, options) {
        const sid = String(sessionId == null ? '' : sessionId);
        const iid = String(itemId == null ? '' : itemId);
        if (!sid || !iid || (status !== 'open' && status !== 'doing' && status !== 'done' && status !== 'dismissed')) {
          return Promise.resolve(false);
        }
        const item = findItem(snapshot.state, sid, iid);
        if (!item) {
          notify('这条待办已经不在了，刷新后再看看。', { ttl: 8000 });
          void refresh();
          return Promise.resolve(false);
        }
        if (item.status === status) return Promise.resolve(true);
        const silent = Boolean(options && options.silent);
        const previousStatus = item.status;
        const key = itemKey(sid, iid);
        const token = ++mutationSeq;
        const version = (statusVersion[key] || 0) + 1;
        statusVersion[key] = version;
        const at = Date.now();
        const title = trimmed(item.title) || '这条待办';
        pending[key] = { token: token, sessionId: sid, itemId: iid, status: status, at: at };
        commit({ state: rebuild() }); // 乐观更新
        const rid = ++requestSeq;
        return postJson('/update', { sessionId: sid, itemId: iid, status: status }, UPDATE_TIMEOUT_MS).then(function (data) {
          if (!data || !data.state || typeof data.state !== 'object') throw new Error('待办服务返回了意外结果');
          const current = pending[key];
          if (current && current.token === token) delete pending[key];
          // Per-item versions prevent a late response for an older choice from
          // overwriting a newer successful choice on the same item.
          if (version >= (appliedStatusVersion[key] || 0)) {
            if (rid > lastStateRid) {
              lastStateRid = rid;
              baseState = data.state;
            } else {
              patchBaseItem(sid, iid, status, at);
            }
            appliedStatusVersion[key] = version;
          }
          commit({ state: rebuild() });
          if (!silent && statusVersion[key] === version) {
            const short = shortTitle(title, 20);
            const doneText = status === 'done'
              ? '已完成「' + short + '」'
              : status === 'dismissed'
                ? '先放放「' + short + '」'
                : status === 'doing'
                  ? '已移到进行中「' + short + '」'
                  : '已放回待办「' + short + '」';
            notify(doneText, {
              tone: 'success',
              ttl: 8000,
              action: {
                label: '撤销',
                onClick: function () {
                  dismissNotice();
                  void setStatus(sid, iid, previousStatus, { silent: true }).then(function (ok) {
                    if (ok) notify('已撤销：' + short, { tone: 'info', ttl: 5000 });
                  });
                },
              },
            });
          }
          return true;
        }).catch(function (error) {
          const current = pending[key];
          if (!current || current.token !== token) return false; // 已有更新的操作在途，交给它收尾
          delete pending[key];
          commit({ state: rebuild() }); // 回滚到服务端状态
          const reason = error && error.message ? '（' + error.message + '）' : '';
          notify('没能更新“' + shortTitle(title, 20) + '”，已恢复原状态' + reason + '。', { ttl: 9000 });
          void refresh();
          return false;
        });
      }

      function setPriority(sessionId, itemId, mode, options) {
        const sid = String(sessionId == null ? '' : sessionId);
        const iid = String(itemId == null ? '' : itemId);
        if (disposed || !sid || !iid || (mode !== 'auto' && mode !== 'high' && mode !== 'normal')) {
          return Promise.resolve(false);
        }
        const item = findItem(snapshot.state, sid, iid);
        if (!item) {
          notify('这条待办已经不在了，刷新后再看看。', { ttl: 8000 });
          void refresh();
          return Promise.resolve(false);
        }
        const previousOverride = priorityOverrideOfItem(item);
        const previousMode = previousOverride || 'auto';
        const nextOverride = mode === 'auto' ? null : mode;
        if (previousOverride === nextOverride) return Promise.resolve(true);
        const silent = Boolean(options && options.silent);
        const key = itemKey(sid, iid);
        const token = ++mutationSeq;
        const version = (priorityVersion[key] || 0) + 1;
        priorityVersion[key] = version;
        const at = Date.now();
        const title = trimmed(item.title) || '这条待办';
        pendingPriority[key] = { token: token, sessionId: sid, itemId: iid, override: nextOverride, at: at };
        commit({ state: rebuild() }); // 乐观更新
        const rid = ++requestSeq;
        return postJson('/priority', { sessionId: sid, itemId: iid, mode: mode }, UPDATE_TIMEOUT_MS).then(function (data) {
          if (!data || !data.state || typeof data.state !== 'object') throw new Error('待办服务返回了意外结果');
          const current = pendingPriority[key];
          if (current && current.token === token) delete pendingPriority[key];
          if (version >= (appliedPriorityVersion[key] || 0)) {
            if (rid > lastStateRid) {
              lastStateRid = rid;
              baseState = data.state;
            } else {
              patchBaseItemPriority(sid, iid, nextOverride);
            }
            appliedPriorityVersion[key] = version;
          }
          commit({ state: rebuild() });
          if (!silent && priorityVersion[key] === version) {
            const short = shortTitle(title, 20);
            const doneText = mode === 'high'
              ? '已标为优先「' + short + '」'
              : mode === 'normal'
                ? '已设为普通「' + short + '」'
                : '已恢复自动判断「' + short + '」';
            notify(doneText, {
              tone: 'success',
              ttl: 8000,
              action: {
                label: '撤销',
                onClick: function () {
                  dismissNotice();
                  void setPriority(sid, iid, previousMode, { silent: true }).then(function (ok) {
                    if (ok) notify('已撤销：' + short, { tone: 'info', ttl: 5000 });
                  });
                },
              },
            });
          }
          return true;
        }).catch(function (error) {
          const current = pendingPriority[key];
          if (!current || current.token !== token) return false;
          delete pendingPriority[key];
          commit({ state: rebuild() });
          const reason = error && error.message ? '（' + error.message + '）' : '';
          notify('没能更改优先级，已恢复原设置' + reason + '。', { ttl: 9000 });
          void refresh();
          return false;
        });
      }

      function updateSettings(patch) {
        if (disposed) return Promise.resolve(false);
        return postJson('/settings', patch || {}, UPDATE_TIMEOUT_MS).then(function (data) {
          if (!data || !data.state || typeof data.state !== 'object') throw new Error('待办服务返回了意外结果');
          const rid = ++requestSeq;
          if (rid > lastStateRid) {
            lastStateRid = rid;
            baseState = data.state;
            commit({ state: rebuild() });
          }
          return true;
        }).catch(function (error) {
          const reason = error && error.message ? '（' + error.message + '）' : '';
          notify('没能保存自动整理设置' + reason + '，请再试一次。', { ttl: 9000 });
          void refresh();
          return false;
        });
      }

      function stopScan() {
        if (disposed) return Promise.resolve(false);
        return postJson('/stop', {}, UPDATE_TIMEOUT_MS).then(function (data) {
          if (!data || typeof data !== 'object') throw new Error('待办服务返回了意外结果');
          const next = data.state && typeof data.state === 'object' ? data.state : null;
          if (next) {
            const rid = ++requestSeq;
            if (rid > lastStateRid) {
              lastStateRid = rid;
              baseState = next;
              commit({ state: rebuild() });
            }
          }
          return data.stopping === true;
        }).catch(function (error) {
          const reason = error && error.message ? '（' + error.message + '）' : '';
          notify('没能停止整理' + reason + '，请稍后再试。', { ttl: 9000 });
          return false;
        });
      }

      function setExcluded(sessionId, excluded) {
        const sid = String(sessionId == null ? '' : sessionId);
        if (disposed || !sid) return Promise.resolve(false);
        return postJson('/exclude', { sessionId: sid, excluded: Boolean(excluded) }, UPDATE_TIMEOUT_MS).then(function (data) {
          if (!data || !data.state || typeof data.state !== 'object') throw new Error('待办服务返回了意外结果');
          const rid = ++requestSeq;
          if (rid > lastStateRid) {
            lastStateRid = rid;
            baseState = data.state;
            commit({ state: rebuild() });
          }
          return true;
        }).catch(function (error) {
          const reason = error && error.message ? '（' + error.message + '）' : '';
          notify((excluded ? '没能排除这段对话' : '没能恢复这段对话') + reason + '，请再试一次。', { ttl: 9000 });
          void refresh();
          return false;
        });
      }

      function dismissNotice(id) {
        const current = snapshot.notice;
        if (!current) return;
        if (id != null && current.id !== id) return;
        if (noticeTimer !== null) {
          clearTimeout(noticeTimer);
          noticeTimer = null;
        }
        commit({ notice: null });
      }

      function notify(text, options) {
        if (disposed) return;
        const opts = options || {};
        if (noticeTimer !== null) {
          clearTimeout(noticeTimer);
          noticeTimer = null;
        }
        const id = ++noticeSeq;
        const tone = opts.tone === 'success' || opts.tone === 'info' ? opts.tone : 'error';
        const action = opts.action && typeof opts.action.onClick === 'function'
          ? { label: String(opts.action.label || '撤销'), onClick: opts.action.onClick }
          : null;
        commit({ notice: { id: id, text: String(text == null ? '' : text), tone: tone, action: action } });
        if (!opts.sticky) {
          const ttl = typeof opts.ttl === 'number' ? opts.ttl : (tone === 'error' ? 9000 : 7000);
          noticeTimer = setTimeout(function () {
            noticeTimer = null;
            dismissNotice(id);
          }, ttl);
        }
      }

      function disposeStore() {
        if (disposed) return;
        disposed = true;
        clearTimer();
        if (noticeTimer !== null) {
          clearTimeout(noticeTimer);
          noticeTimer = null;
        }
        listeners.clear();
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
        pending = Object.create(null);
        pendingPriority = Object.create(null);
        for (const key of Object.keys(statusVersion)) delete statusVersion[key];
        for (const key of Object.keys(appliedStatusVersion)) delete appliedStatusVersion[key];
        for (const key of Object.keys(priorityVersion)) delete priorityVersion[key];
        for (const key of Object.keys(appliedPriorityVersion)) delete appliedPriorityVersion[key];
        inflight = null;
      }

      return {
        getSnapshot: function () { return snapshot; },
        subscribe: subscribe,
        refresh: refresh,
        retry: retry,
        triggerScan: triggerScan,
        setStatus: setStatus,
        setPriority: setPriority,
        updateSettings: updateSettings,
        stopScan: stopScan,
        setExcluded: setExcluded,
        notify: notify,
        dismissNotice: dismissNotice,
        dispose: disposeStore,
      };
    }

    const store = createStore();

    function useInboxSnapshot() {
      const [snap, setSnap] = useState(function () { return store.getSnapshot(); });
      useEffect(function () {
        return store.subscribe(setSnap);
      }, []);
      return snap;
    }

    // 让「x 分钟前」「刚刚聊过」保持新鲜；组件卸载时清掉定时器
    function useMinuteClock(active) {
      const [now, setNow] = useState(function () { return Date.now(); });
      useEffect(function () {
        if (!active) return undefined;
        const id = setInterval(function () { setNow(Date.now()); }, 60000);
        return function () { clearInterval(id); };
      }, [active]);
      return now;
    }

    // ---------------------------------------------------------------------
    // 内联图标（24 网格、currentColor、线性风格）
    // ---------------------------------------------------------------------

    function TrayGlyph(props) {
      const size = props && typeof props.size === 'number' ? props.size : 20;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
        h('path', { d: 'M4.6 11.2h3.1l1.4 2.2h5.8l1.4-2.2h3.1' }),
        h('path', { d: 'M4.6 11.2v4.6a2.2 2.2 0 0 0 2.2 2.2h10.4a2.2 2.2 0 0 0 2.2-2.2v-4.6' }),
        h('path', { d: 'M12 2.6l.95 2.55L15.5 6.1l-2.55.95L12 9.6l-.95-2.55L8.5 6.1l2.55-.95L12 2.6Z', fill: 'currentColor', stroke: 'none' })
      );
    }

    function SidebarIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      // 单色版品牌标：与 icon.svg 同一套形状（后层气泡 + 主气泡 + 三个圆点 + 书签），
      // 用 currentColor 跟随 DSH 侧边栏墨色自动适配浅/深主题，线条风格与其他侧栏图标一致。
      // 两个 mask 只负责在气泡周围留出呼吸缝隙，避免线条在 16~18px 下糊在一起。
      const bubble = 'M23 17H43C49.4 17 54 21.5 54 28V38.5C54 45 49.4 49.5 43 49.5H26L18 55.5C16 56.9 13.8 55.3 14.5 53.2L17 47.7C13.9 45.5 12 41.9 12 38.5V28C12 21.5 16.6 17 23 17Z';
      const bookmark = 'M47 10H52C55 10 57 12.3 57 15.2V31L50.5 26.7L44 31V15.2C44 12.3 46 10 49 10Z';
      return h('svg', {
        width: size, height: size, viewBox: '0 0 64 64', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('defs', null,
          h('mask', { id: 'ui-inbox-sb-front-cut', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 64, height: 64 },
            h('rect', { x: 0, y: 0, width: 64, height: 64, fill: '#FFFFFF' }),
            h('path', { d: bookmark, fill: '#000000', stroke: '#000000', strokeWidth: 12.6, strokeLinejoin: 'round' })
          ),
          h('mask', { id: 'ui-inbox-sb-back-cut', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 64, height: 64 },
            h('rect', { x: 0, y: 0, width: 64, height: 64, fill: '#FFFFFF' }),
            h('path', { d: bubble, fill: '#000000', stroke: '#000000', strokeWidth: 12.6, strokeLinejoin: 'round' }),
            h('path', { d: bookmark, fill: '#000000', stroke: '#000000', strokeWidth: 12.6, strokeLinejoin: 'round' })
          )
        ),
        h('g', { mask: 'url(#ui-inbox-sb-back-cut)' },
          h('g', { transform: 'rotate(-8 27 24)' },
            h('rect', { x: 7, y: 6, width: 38, height: 34, rx: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 5.4 })
          )
        ),
        h('path', {
          d: bubble, fill: 'none', stroke: 'currentColor', strokeWidth: 5.4, strokeLinejoin: 'round',
          mask: 'url(#ui-inbox-sb-front-cut)',
        }),
        h('circle', { cx: 24, cy: 34, r: 3.7, fill: 'currentColor' }),
        h('circle', { cx: 32, cy: 34, r: 3.7, fill: 'currentColor' }),
        h('circle', { cx: 40, cy: 34, r: 3.7, fill: 'currentColor' }),
        h('path', { d: bookmark, fill: 'currentColor' })
      );
    }

    function RefreshIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M20 11a8 8 0 0 0-14.4-3.6' }),
        h('path', { d: 'M4.6 4.2v4.1h4.1' }),
        h('path', { d: 'M4 13a8 8 0 0 0 14.4 3.6' }),
        h('path', { d: 'M19.4 19.8v-4.1h-4.1' })
      );
    }

    function SearchIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('circle', { cx: 11, cy: 11, r: 6.5 }),
        h('path', { d: 'm16.2 16.2 4.8 4.8' })
      );
    }

    function ChevronIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'm6 9 6 6 6-6' })
      );
    }

    function ArrowRightIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M4.5 12h14' }),
        h('path', { d: 'm12.8 6.2 5.8 5.8-5.8 5.8' })
      );
    }

    function CheckIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'm4.6 12.6 4.9 4.9L19.6 6.6' })
      );
    }

    function ArchiveIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('rect', { x: 3.5, y: 4, width: 17, height: 4, rx: 1.2 }),
        h('path', { d: 'M5.5 8v9.4A2.6 2.6 0 0 0 8.1 20h7.8a2.6 2.6 0 0 0 2.6-2.6V8' }),
        h('path', { d: 'M10 12.4h4' })
      );
    }

    function UndoIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M9 14 4 9l5-5' }),
        h('path', { d: 'M4 9h10.4a5.6 5.6 0 0 1 0 11.2H10' })
      );
    }

    function WarnIcon(props) {
      const size = props && props.size ? props.size : 17;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M12 4.2 2.9 19.6h18.2L12 4.2Z' }),
        h('path', { d: 'M12 10v4.2' }),
        h('path', { d: 'M12 16.9h.01' })
      );
    }

    function CloudOffTrayIcon(props) {
      const size = props && props.size ? props.size : 18;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M4.8 11.4h2.8l1.4 2.2h5.6l1.4-2.2h2.8' }),
        h('path', { d: 'M4.8 11.4v4.3a2.3 2.3 0 0 0 2.3 2.3h9.8a2.3 2.3 0 0 0 2.3-2.3v-4.3' }),
        h('path', { d: 'M4 4l16 16' })
      );
    }

    function CloseIcon(props) {
      const size = props && props.size ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M6 6l12 12M18 6 6 18' })
      );
    }

    function SproutIcon(props) {
      const size = props && props.size ? props.size : 26;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M12 21v-8.2' }),
        h('path', { d: 'M12 12.8c0-3.4 2.7-6.1 6.1-6.1 0 3.4-2.7 6.1-6.1 6.1Z' }),
        h('path', { d: 'M12 16.2c0-2.9-2.3-5.2-5.2-5.2 0 2.9 2.3 5.2 5.2 5.2Z' })
      );
    }

    function PencilIcon(props) {
      const size = props && props.size ? props.size : 26;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M4 20l1.1-4.4L16.6 4.1a2 2 0 0 1 2.8 0l.5.5a2 2 0 0 1 0 2.8L8.4 18.9 4 20Z' }),
        h('path', { d: 'm14.8 5.9 3.3 3.3' })
      );
    }

    function TrayArt() {
      return h('svg', {
        className: 'ui-hero-art', viewBox: '0 0 260 170', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
        h('path', { d: 'M74 58h20l12 16h68l12-16h20' }),
        h('path', { d: 'M74 58 52 104v24a13 13 0 0 0 13 13h150a13 13 0 0 0 13-13v-24l-22-46' }),
        h('path', { d: 'M52 104h56l9 12h46l9-12h56', opacity: 0.65 }),
        h('rect', { x: 106, y: 27, width: 64, height: 45, rx: 6, transform: 'rotate(-5 106 27)' }),
        h('rect', { x: 122, y: 33, width: 64, height: 45, rx: 6, transform: 'rotate(4 122 33)', opacity: 0.7 }),
        h('path', { d: 'M138 45h34M140 55h24', opacity: 0.6 }),
        h('path', { d: 'M206 20l3 8.2 8.2 3-8.2 3-3 8.2-3-8.2-8.2-3 8.2-3 3-8.2Z', fill: 'currentColor', stroke: 'none' })
      );
    }

    // ---------------------------------------------------------------------
    // 侧边栏：入口图标 + 待处理数量徽标
    // ---------------------------------------------------------------------

    function SidebarBadge() {
      const snap = useInboxSnapshot();
      const state = snap.state || null;
      if (!state) return null;
      const totals = countTotals(state);
      if (!(totals.open > 0)) return null;
      const text = totals.open > 99 ? '99+' : String(totals.open);
      return h('span', { className: 'ui-badge', title: totals.open + ' 件待处理', 'aria-hidden': 'true' }, text);
    }

    // ---------------------------------------------------------------------
    // 主面板小组件
    // ---------------------------------------------------------------------

    function Hero(props) {
      const state = props.state;
      const sessionsCount = props.sessionsCount;
      const now = props.now;
      const [detailsOpen, setDetailsOpen] = useState(false);
      const lastScan = state && state.lastScan && typeof state.lastScan === 'object' ? state.lastScan : null;
      const summary = lastScan ? scanSummary(lastScan, now) : null;
      const name = state ? modelName(state.model) : '';
      const full = state ? modelFull(state.model) : '';
      const settings = state && state.settings && typeof state.settings === 'object'
        ? state.settings
        : { auto: false, intervalMinutes: 360, scope: { mode: 'all', days: 30, project: '' } };
      const autoActive = Boolean(settings.auto && !(state && state.runtimeAutoPaused === true));
      const scope = readScope(settings.scope);
      const scopeProjectNames = state && Array.isArray(state.projects)
        ? state.projects
        : (state && Array.isArray(state.sessions)
          ? state.sessions.map(function (session) { return session && session.projectName; })
          : []);
      const currentScopeValue = scopeValue(scope);
      const currentScopeText = scopeText(scope);
      const scopeIsDefault = scope.mode === 'all';
      const autoLabel = (AUTO_OPTIONS.find(function (option) {
        return option.value === String(settings.intervalMinutes);
      }) || { label: '已开启' }).label;
      const lastUsage = lastScan && lastScan.usage && typeof lastScan.usage === 'object' ? lastScan.usage : null;
      const usageTotal = lastUsage ? Number(lastUsage.totalTokens) || 0 : 0;
      const usageCalls = lastUsage ? Number(lastUsage.calls) || 0 : 0;
      const usageReported = lastUsage
        ? (lastUsage.usageCalls !== undefined ? Number(lastUsage.usageCalls) || 0 : (usageTotal > 0 ? usageCalls : 0))
        : 0;
      // During a scan the last finishedAt is cleared, so do not hide the
      // auto-sort/scope indicators and details toggle for the whole pass.
      const scanInProgress = Boolean(state && (props.scanning || props.scanBusy
        || (lastScan && lastScan.status === 'running')));
      const controlsVisible = Boolean(state && ((lastScan && lastScan.finishedAt)
        || state.runtimeAutoPaused === true || scanInProgress));
      const summaryText = state && lastScan && lastScan.status !== 'never' ? summary.text : '';
      const usageText = usageCalls > 0
        ? `${usageCalls} 次 · ${usageReported > 0 && usageTotal > 0 ? '已知 ' + formatTokenCount(usageTotal) + ' tokens' : '用量未知'}`
        : '无记录';
      function onAutoChange(event) {
        const value = event.target.value;
        if (value === 'off') void store.updateSettings({ auto: false });
        else void store.updateSettings({ auto: true, intervalMinutes: Number(value) });
      }
      function onScopeChange(event) {
        const next = scopeFromValue(event.target.value);
        if (scopeValue(next) === currentScopeValue) return;
        void store.updateSettings({ scope: next });
      }
      return h('div', { className: 'ui-hero-wrap' },
        h('header', { className: 'ui-hero ui-hero--compact' },
          h('div', { className: 'ui-hero-copy' },
            h('h1', { className: 'ui-hero-title' }, '未竟待办'),
            h('p', { className: 'ui-hero-sub' }, '今天先看哪一件？' + (summaryText ? ' · ' + summaryText : ''))
          ),
          controlsVisible
            ? h('div', { className: 'ui-hero-side ui-hero-side--compact' },
                h(RescanButton, {
                  scanning: props.scanning,
                  scanBusy: props.scanBusy,
                  processed: props.processed,
                  total: props.total,
                  scopeName: currentScopeText,
                }),
                h('button', {
                  type: 'button',
                  className: 'ui-details-toggle',
                  'aria-expanded': detailsOpen ? 'true' : 'false',
                  'aria-controls': 'ui-scan-details',
                  title: '查看模型、用量、范围与自动整理设置',
                  onClick: function () { setDetailsOpen(function (value) { return !value; }); },
                },
                  h('span', null, '整理详情'),
                  h(ChevronIcon, { size: 14 })
                )
              )
            : null
        ),
        controlsVisible && (autoActive || !scopeIsDefault || state.runtimeAutoPaused === true)
          ? h('div', { className: 'ui-status-row' },
              autoActive
                ? h('button', {
                    type: 'button',
                    className: 'ui-status-chip',
                    title: '自动整理已开启：只对新增或有变化的对话调用模型；点开整理详情可修改',
                    onClick: function () { setDetailsOpen(true); },
                  }, '自动整理：' + autoLabel)
                : null,
              !scopeIsDefault
                ? h('button', {
                    type: 'button',
                    className: 'ui-status-chip',
                    title: '当前不是全部历史范围；点开整理详情可查看或修改',
                    onClick: function () { setDetailsOpen(true); },
                  }, '范围：' + currentScopeText)
                : null,
              state.runtimeAutoPaused === true
                ? h('button', {
                    type: 'button',
                    className: 'ui-auto-warning',
                    title: '关闭自动整理没有保存成功。本次运行已暂停后台自动整理，但重启 DSH 后可能恢复；点击重新保存关闭设置。',
                    onClick: function () { void store.updateSettings({ auto: false }); },
                  }, '本次已暂停 · 关闭设置未保存 · 重新保存')
                : null
            )
          : null,
        controlsVisible && detailsOpen
          ? h('section', { className: 'ui-details-panel', id: 'ui-scan-details', 'aria-label': '整理详情' },
              h('div', { className: 'ui-details-grid' },
                h('div', { className: 'ui-detail-item' },
                  h('span', { className: 'ui-detail-key' }, '上次整理 '),
                  h('span', { className: 'ui-detail-value' }, summary ? (summary.title || summary.text) : '还没有整理过')
                ),
                h('div', { className: 'ui-detail-item' },
                  h('span', { className: 'ui-detail-key' }, '模型 '),
                  h('span', { className: 'ui-detail-value', title: full || undefined }, full || '未记录')
                ),
                h('div', { className: 'ui-detail-item' },
                  h('span', { className: 'ui-detail-key' }, '上次调用 '),
                  h('span', {
                    className: 'ui-detail-value',
                    title: '调用次数包含失败重试；token 只统计模型服务商实际返回的 usage，最终计费以服务商账单为准',
                  }, usageText)
                ),
                h('div', { className: 'ui-detail-item' },
                  h('span', { className: 'ui-detail-key' }, '来自 '),
                  h('span', { className: 'ui-detail-value' }, sessionsCount + ' 段对话')
                )
              ),
              h('div', { className: 'ui-details-controls' },
                h('label', {
                  className: 'ui-auto-pick ui-scope-pick',
                  title: '以后整理哪些对话。改变范围不会自动调用模型，也不会删除已有待办；从下一次整理开始生效。',
                },
                  h('span', { className: 'ui-auto-label' }, '范围'),
                  h('select', {
                    className: 'ui-auto-select',
                    'aria-label': '整理范围',
                    value: currentScopeValue,
                    onChange: onScopeChange,
                  }, scopeChoices(currentScopeValue, scopeProjectNames).map(function (option) {
                    return h('option', { key: option.value, value: option.value }, option.label);
                  }))
                ),
                h('label', {
                  className: 'ui-auto-pick',
                  title: '自动整理默认关闭；明确开启后只对新增或有变化的对话调用模型',
                },
                  h('span', { className: 'ui-auto-label' }, '自动整理'),
                  h('select', {
                    className: 'ui-auto-select',
                    'aria-label': '自动整理频率',
                    value: autoActive ? String(settings.intervalMinutes) : 'off',
                    onChange: onAutoChange,
                  }, AUTO_OPTIONS.map(function (option) {
                    return h('option', { key: option.value, value: option.value }, option.label);
                  }))
                )
              ),
              h('p', { className: 'ui-details-note' },
                '改变范围不会自动调用模型，也不会删除已有待办；从下一次整理开始生效。自动整理默认关闭，开启后只对新增或有变化的对话调用模型。'
              )
            )
          : null
      );
    }

    function RescanButton(props) {
      const scanning = Boolean(props.scanning);
      const scanBusy = Boolean(props.scanBusy);
      const busy = scanning || scanBusy;
      const processed = props.processed || 0;
      const total = props.total || 0;
      let label = '重新整理';
      if (scanning) label = total > 0 ? '整理中 ' + Math.min(processed, total) + '/' + total : '整理中…';
      else if (scanBusy) label = '正在开始…';
      return h('button', {
        type: 'button',
        className: 'ui-rescan',
        disabled: busy,
        title: busy
          ? '正在整理对话，请稍候；可在上方进度条旁点“停止整理”'
          : '重新检查「' + (trimmed(props.scopeName) || '全部历史对话') + '」中的新增和变化',
        'aria-label': busy ? label : '重新整理我的对话',
        onClick: function (event) {
          event.stopPropagation();
          void store.triggerScan();
        },
      },
        busy
          ? h('span', { className: 'ui-spinner', style: { width: 13, height: 13 }, 'aria-hidden': 'true' })
          : h(RefreshIcon, { size: 15 }),
        h('span', null, label)
      );
    }

    function ScanStrip(props) {
      const processed = props.processed;
      const total = props.total;
      const pct = props.pct;
      const hasTotal = total > 0;
      const [stopping, setStopping] = useState(false);
      function onStop(event) {
        event.stopPropagation();
        if (stopping) return;
        setStopping(true);
        void store.stopScan().then(function (ok) {
          if (!ok) setStopping(false);
        });
      }
      return h('div', { className: 'ui-scanstrip' },
        h('div', { className: 'ui-scanstrip-head' },
          h('span', { className: 'ui-scanstrip-text' }, hasTotal
            ? '正在翻看你的对话… 已整理 ' + Math.min(processed, total) + ' / ' + total + ' 段'
            : '正在翻看你的对话… 正在数一数有几段要翻'),
          h('span', { className: 'ui-scanstrip-side' },
            hasTotal ? h('span', { className: 'ui-scanstrip-pct' }, pct + '%') : null,
            h('button', {
              type: 'button',
              className: 'ui-scanstop',
              disabled: stopping,
              title: '停止本轮整理：已经完成的待办会保留，尚未处理的留到下次',
              onClick: onStop,
            }, stopping ? '正在停止…' : '停止整理')
          )
        ),
        h('div', {
          className: 'ui-progress' + (hasTotal ? '' : ' is-indeterminate'),
          role: 'progressbar',
          'aria-label': '整理进度',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': hasTotal ? pct : undefined,
          'aria-valuetext': hasTotal ? '已整理 ' + Math.min(processed, total) + ' / ' + total + ' 段' : '正在准备整理',
        },
          h('span', { className: 'ui-progress-fill', style: hasTotal ? { width: Math.max(4, pct) + '%' } : undefined })
        )
      );
    }

    function FailureBanner(props) {
      const errors = props.errors;
      const lastScan = props.lastScan || {};
      const showDetails = props.showDetails;
      const scanTrouble = lastScan.status === 'partial' || lastScan.status === 'error';

      const titles = errors.map(function (err) {
        return trimmed(err && err.title) || trimmed(err && err.sessionId) || '未命名对话';
      });
      const shownTitles = titles.slice(0, 3);
      const moreCount = Math.max(0, titles.length - shownTitles.length);

      const details = [];
      if (scanTrouble && trimmed(lastScan.error)) {
        details.push({
          key: 'scan-error',
          title: lastScan.status === 'partial' ? '部分对话未整理' : '上次整理未完成',
          message: trimmed(lastScan.error),
        });
      }
      errors.forEach(function (err, index) {
        if (!err) return;
        details.push({
          key: 'error-' + index,
          title: trimmed(err.title) || trimmed(err.sessionId) || '未命名对话',
          message: trimmed(err.error) || trimmed(lastScan.error) || '未知错误',
        });
      });

      return h('div', { className: 'ui-banner ui-banner--warn' },
        h('div', { className: 'ui-banner-row' },
          h('span', { className: 'ui-banner-icon', 'aria-hidden': 'true' }, h(WarnIcon, { size: 18 })),
          h('div', { className: 'ui-banner-body' },
            h('p', { className: 'ui-banner-title' }, '部分对话没整理成功，不影响查看已有待办。'),
            shownTitles.length > 0
              ? h('p', { className: 'ui-banner-sub' },
                  '没整理成功的：' + shownTitles.join('、') + (moreCount > 0 ? ' 等 ' + titles.length + ' 段' : '')
                )
              : null
          ),
          h('div', { className: 'ui-banner-actions' },
            details.length > 0
              ? h('button', {
                  type: 'button',
                  className: 'ui-btn ui-btn--text ui-btn--sm ui-banner-toggle',
                  onClick: props.onToggleDetails,
                  'aria-expanded': showDetails ? 'true' : 'false',
                }, showDetails ? '收起详情' : '查看详情')
              : null,
            h('button', {
              type: 'button',
              className: 'ui-btn ui-btn--sm ui-btn--soft',
              onClick: props.onRetry,
              disabled: Boolean(props.retryBusy),
              title: '再翻一遍，试着把没整理成功的对话补上',
            },
              props.retryBusy
                ? h('span', { className: 'ui-spinner', style: { width: 12, height: 12 }, 'aria-hidden': 'true' })
                : h(RefreshIcon, { size: 13 }),
              h('span', null, '再试一次')
            )
          )
        ),
        showDetails && details.length > 0
          ? h('div', { className: 'ui-banner-details' },
              details.map(function (detail) {
                return h('div', { key: detail.key, className: 'ui-failure-item' },
                  h('div', { className: 'ui-failure-title' }, detail.title),
                  h('div', { className: 'ui-failure-msg' }, detail.message)
                );
              })
            )
          : null
      );
    }

    function ConnectionHint(props) {
      return h('div', { className: 'ui-banner ui-banner--quiet', role: 'status' },
        h('div', { className: 'ui-banner-row' },
          h('span', { className: 'ui-banner-icon ui-banner-icon--quiet', 'aria-hidden': 'true' }, h(CloudOffTrayIcon, { size: 18 })),
          h('div', { className: 'ui-banner-body' },
            h('p', { className: 'ui-banner-title' }, '暂时连不上待办服务，先显示上次同步的内容。'),
            props.message ? h('p', { className: 'ui-banner-sub' }, props.message) : null
          ),
          h('div', { className: 'ui-banner-actions' },
            h('button', { type: 'button', className: 'ui-linkbtn', onClick: props.onRetry }, '重试')
          )
        )
      );
    }

    function EmptyState(props) {
      const toneClass = props.tone ? ' ui-tone-' + props.tone : '';
      return h('div', { className: 'ui-empty' },
        h('div', { className: 'ui-empty-mark' + toneClass, 'aria-hidden': 'true' }, props.icon),
        h('h2', { className: 'ui-empty-title' }, props.title),
        props.body ? h('p', { className: 'ui-empty-body' }, props.body) : null,
        props.children ? h('div', { className: 'ui-empty-actions' }, props.children) : null,
        props.hint ? h('p', { className: 'ui-empty-hint' }, props.hint) : null
      );
    }

    function OnboardingState() {
      const [plan, setPlan] = useState(null);
      const [planError, setPlanError] = useState('');
      const [autoWanted, setAutoWanted] = useState(false);
      const [starting, setStarting] = useState(false);
      const [planAttempt, setPlanAttempt] = useState(0);
      const [scopeSaving, setScopeSaving] = useState(false);
      const [showChoices, setShowChoices] = useState(false);
      const [choices, setChoices] = useState(null);
      const [choicesError, setChoicesError] = useState('');
      const [choicesBusy, setChoicesBusy] = useState(false);
      const [choicesAttempt, setChoicesAttempt] = useState(0);
      const [excludeBusy, setExcludeBusy] = useState('');
      useEffect(function () {
        let alive = true;
        setPlan(null);
        setPlanError('');
        postJson('/plan', {}, STATE_TIMEOUT_MS).then(function (data) {
          if (!alive) return;
          if (data && data.plan && typeof data.plan === 'object' && typeof data.plan.token === 'string') setPlan(data.plan);
          else setPlanError('返回了意外的整理范围');
        }).catch(function (error) {
          if (alive) setPlanError(error && error.message ? error.message : '连接不到待办服务');
        });
        return function () { alive = false; };
      }, [planAttempt]);
      useEffect(function () {
        if (!showChoices) {
          setChoicesBusy(false);
          return undefined;
        }
        let alive = true;
        setChoicesBusy(true);
        setChoicesError('');
        postJson('/candidates', {}, STATE_TIMEOUT_MS).then(function (data) {
          if (!alive) return;
          setChoicesBusy(false);
          if (data && Array.isArray(data.candidates)) setChoices(data);
          else setChoicesError('返回了意外的对话列表');
        }).catch(function (error) {
          if (!alive) return;
          setChoicesBusy(false);
          setChoicesError(error && error.message ? error.message : '连接不到待办服务');
        });
        return function () { alive = false; };
      }, [showChoices, choicesAttempt, planAttempt]);
      function changeScope(event) {
        const next = scopeFromValue(event.target.value);
        if (scopeSaving || starting || excludeBusy || !plan || scopeValue(next) === scopeValue(plan.range)) return;
        setScopeSaving(true);
        store.updateSettings({ scope: next }).then(function (ok) {
          setScopeSaving(false);
          if (ok) setPlanAttempt(function (value) { return value + 1; });
        }).catch(function () { setScopeSaving(false); });
      }
      function toggleExclude(entry) {
        if (starting || scopeSaving || excludeBusy) return;
        setExcludeBusy(entry.sessionId);
        store.setExcluded(entry.sessionId, !entry.excluded).then(function (ok) {
          setExcludeBusy('');
          if (ok) {
            setChoicesAttempt(function (value) { return value + 1; });
            setPlanAttempt(function (value) { return value + 1; });
          }
        }).catch(function () { setExcludeBusy(''); });
      }
      function start() {
        // Never start while the scope change or a conversation exclusion is
        // still being saved, and never save auto-sort before the start is valid.
        if (starting || scopeSaving || excludeBusy || !plan) return;
        const approvedPlan = plan;
        setStarting(true);
        // The checked/unchecked auto-sort choice is the final answer and is
        // submitted with the start itself. A 409 stale plan changes nothing.
        store.triggerScan(approvedPlan.token, { auto: autoWanted, intervalMinutes: 360 }).then(function (started) {
          setStarting(false);
          // If conversations, exclusions or the model changed since the
          // preview, ask the host for a fresh plan and keep the Start button
          // disabled until the person confirms the new scope.
          if (!started) setPlanAttempt(function (value) { return value + 1; });
        }).catch(function () { setStarting(false); });
      }
      const modelText = plan ? modelFull({ provider: plan.provider, model: plan.model }) : '';
      const rangeLabel = plan && plan.scopeLabel ? String(plan.scopeLabel) : scopeText(plan && plan.range);
      const scopedCount = plan ? Number(plan.scopedCount) : 0;
      const planText = plan
        ? `范围：${rangeLabel}。范围内共 ${Number.isFinite(scopedCount) ? scopedCount : plan.eligibleCount} 段顶层对话，本次最多检查 ${plan.eligibleCount} 段可用对话（不含已归档、正在运行和已排除），使用模型 ${modelText || '未知'}；只把每段对话的标题、时间以及用户与助手文本（单段最多约 5.2 万字）发送给模型，可能产生费用。`
        : (planError ? '暂时无法读取整理范围：' + planError : '正在读取整理范围与当前模型…');
      return h(EmptyState, {
        tone: 'blue',
        icon: h(TrayGlyph, { size: 30 }),
        title: '收件托盘还空着',
        body: '点一下「开始整理我的对话」，我会翻看符合当前范围的顶层历史对话，把还没拍板、还没落实、没有下文的事轻轻捞回来。开始前可以先查看本次会整理哪些对话，并排除不想交给模型的对话。不会自动开始，也不会改动聊天记录。',
        hint: planText + ' 摘要只保存在本机；引文若核对失败会标为「AI 概括（非原话）」。',
      },
        plan
          ? h('label', {
              className: 'ui-scope-choice',
              title: '选择以后整理哪些对话。切换范围不会自动调用模型，已有待办也不会被删除；改变后会重新读取可用段数。',
            },
              h('span', { className: 'ui-scope-choice-label' }, '整理范围'),
              h('select', {
                className: 'ui-scope-choice-select',
                'aria-label': '整理范围',
                value: scopeValue(plan.range),
                disabled: starting || scopeSaving || Boolean(excludeBusy),
                onChange: changeScope,
              }, scopeChoices(scopeValue(plan.range), plan.projects).map(function (option) {
                return h('option', { key: option.value, value: option.value }, option.label);
              }))
            )
          : null,
        plan
          ? h('button', {
              type: 'button',
              className: 'ui-linkbtn',
              'aria-expanded': showChoices ? 'true' : 'false',
              disabled: starting || scopeSaving || Boolean(excludeBusy),
              title: '只列出标题、项目和创建时间；不会读取正文，也不会调用模型',
              onClick: function () { setShowChoices(function (value) { return !value; }); },
            }, showChoices ? '收起对话选择' : '查看并选择本次要整理的对话')
          : null,
        showChoices
          ? h('div', { className: 'ui-pickpanel' },
              h('div', { className: 'ui-pickpanel-head' },
                h('span', { className: 'ui-pickpanel-title' }, '本次要整理的对话'),
                h('span', { className: 'ui-pickpanel-count' }, choices
                  ? '范围内 ' + choices.total + ' 段 · 已排除 ' + choices.excludedCount + ' 段'
                  : '正在读取对话列表…')
              ),
              h('p', { className: 'ui-pickpanel-note' }, '只读取标题、项目和创建时间，不打开正文，也不调用模型。取消勾选即永久排除，这段对话不会出现在之后的整理里；可在下方「已排除的 N 段对话」中恢复。'),
              choicesError
                ? h('p', { className: 'ui-pickpanel-error' }, '读取对话列表失败：' + choicesError)
                : null,
              choices && choices.candidates.length === 0
                ? h('p', { className: 'ui-pickpanel-empty' }, '当前范围内没有可整理的对话。')
                : null,
              choices && choices.candidates.length > 0
                ? h('ul', { className: 'ui-picklist' }, choices.candidates.map(function (entry) {
                    const busy = excludeBusy === entry.sessionId;
                    const meta = [
                      entry.projectName ? '项目：' + entry.projectName : '',
                      entry.createdAt ? formatFullTime(entry.createdAt) : '',
                      entry.running ? '正在运行，本次会跳过' : '',
                      entry.excluded ? '已永久排除' : '',
                    ].filter(Boolean).join(' · ');
                    return h('li', {
                      key: entry.sessionId,
                      className: 'ui-pickitem' + (entry.excluded ? ' is-excluded' : ''),
                    },
                      h('label', { className: 'ui-pickitem-main' },
                        h('input', {
                          type: 'checkbox',
                          checked: !entry.excluded,
                          disabled: starting || scopeSaving || busy,
                          'aria-label': (entry.excluded ? '恢复整理：' : '整理这段对话：') + entry.title,
                          onChange: function () { toggleExclude(entry); },
                        }),
                        h('span', { className: 'ui-pickitem-copy' },
                          h('span', { className: 'ui-pickitem-title', title: entry.title }, entry.title),
                          meta ? h('span', { className: 'ui-pickitem-meta' }, meta) : null
                        )
                      )
                    );
                  }))
                : null
            )
          : null,
        h('button', {
          type: 'button',
          className: 'ui-btn ui-btn--primary ui-btn--lg',
          disabled: starting || scopeSaving || !plan || (showChoices && choicesBusy) || Boolean(excludeBusy),
          onClick: start,
        },
          h(TrayGlyph, { size: 17 }),
          h('span', null, starting ? '正在准备…' : '开始整理我的对话')
        ),
        planError
          ? h('button', {
              type: 'button',
              className: 'ui-linkbtn',
              onClick: function () { setPlanAttempt(function (value) { return value + 1; }); },
            }, '重新读取整理范围')
          : null,
        h('label', { className: 'ui-consent-check' },
          h('input', {
            type: 'checkbox',
            checked: autoWanted,
            disabled: starting || Boolean(excludeBusy),
            onChange: function (event) { setAutoWanted(Boolean(event.target.checked)); },
          }),
          h('span', null, '以后每 6 小时自动整理（可随时关闭；首次不勾选）')
        )
      );
    }

    function FirstScanState() {
      return h('div', { className: 'ui-firstscan', role: 'status' },
        h('div', { className: 'ui-firstscan-art', 'aria-hidden': 'true' },
          h('span', { className: 'ui-ring ui-ring--outer' }),
          h('span', { className: 'ui-ring ui-ring--mid' }),
          h('span', { className: 'ui-ring ui-ring--inner' }, h(TrayGlyph, { size: 24 }))
        ),
        h('h2', { className: 'ui-firstscan-title' }, '正在翻看你的对话，把悬着的事捞回来…'),
        h('p', { className: 'ui-firstscan-body' }, '正在数一数有几段对话要翻。不用守着，整理完会自动出现在这里；想停下时点上方「停止整理」，已完成的会保留。')
      );
    }

    function PendingScanState(props) {
      return h('div', { className: 'ui-pending', role: 'status' },
        h('span', { className: 'ui-spinner', style: { width: 18, height: 18 }, 'aria-hidden': 'true' }),
        h('div', { className: 'ui-pending-copy' },
          h('p', { className: 'ui-pending-title' }, '正在翻看剩下的对话…'),
          h('p', { className: 'ui-pending-sub' }, '已整理 ' + props.processed + ' / ' + props.total + ' 段，找到的待办会随时出现在这里。')
        )
      );
    }

    function ExcludeButton(props) {
      const sid = trimmed(props.sessionId);
      const [confirming, setConfirming] = useState(false);
      const [busy, setBusy] = useState(false);
      if (!sid) return null;
      if (!confirming) {
        return h('button', {
          type: 'button',
          className: 'ui-exclude-link',
          title: '以后不再整理这段对话；它已生成的待办会从清单隐藏，可在下方“已排除的 N 段对话”里恢复',
          onClick: function (event) { event.stopPropagation(); setConfirming(true); },
        }, '不再整理这段对话');
      }
      function confirm(event) {
        event.stopPropagation();
        if (busy) return;
        setBusy(true);
        void store.setExcluded(sid, true).then(function (ok) {
          setBusy(false);
          if (ok) setConfirming(false);
        });
      }
      return h('div', { className: 'ui-exclude-confirm', role: 'group', 'aria-label': '确认排除这段对话' },
        h('p', { className: 'ui-exclude-confirm-text' },
          '以后不再把「' + (trimmed(props.sessionTitle) || '这段对话') + '」发给模型；已生成的待办会从清单隐藏，可在下方“已排除的 N 段对话”里恢复。'),
        h('div', { className: 'ui-exclude-confirm-actions' },
          h('button', {
            type: 'button',
            className: 'ui-btn ui-btn--soft ui-btn--sm',
            disabled: busy,
            onClick: confirm,
          }, busy ? '正在排除…' : '确认排除'),
          h('button', {
            type: 'button',
            className: 'ui-btn ui-btn--text ui-btn--sm',
            disabled: busy,
            onClick: function (event) { event.stopPropagation(); setConfirming(false); },
          }, '取消')
        )
      );
    }

    function TodoRow(props) {
      const sessionId = props.sessionId;
      const item = props.item || {};
      const mode = props.mode;
      const kind = kindInfo(item.kind);
      const sid = trimmed(sessionId);
      const itemId = item.id == null ? '' : String(item.id);
      const canAct = Boolean(sid && itemId);
      const title = trimmed(item.title) || '未命名的待办';
      const detail = trimmed(item.detail);
      const evidence = trimmed(item.evidence);
      const evidenceVerified = item.evidenceVerified === true;
      const evidenceLabel = evidenceVerified
        ? (item.evidenceRole === 'user' ? '你当时说：' : '助手当时说：')
        : (item.evidenceVerified === false ? 'AI 概括（非原话）：' : '旧版摘录（未核对）：');
      const nextStep = trimmed(item.nextStep);
      const effectivePriority = itemPriority(item);
      const override = priorityOverrideOfItem(item);
      const autoPriority = autoPriorityOfItem(item);
      const shortPriority = priorityShortLabel(item);
      const deadline = priorityDeadline(item);
      const autoLabel = priorityLabelOf(autoPriority);
      const autoBasis = autoPriorityBasis(item);
      const priorityConflict = override === 'normal' && autoPriority === 'high';
      const manualHigh = override === 'high' && autoPriority !== 'high';
      const priorityQuote = trimmed(item.priorityQuote);
      const priorityTitle = effectivePriority === 'high'
        ? '红色「优先」表示现在值得优先处理：你明确要求优先、有明确完成期限，或卡住了其他后续工作。'
          + (autoPriority === 'high' && item.priorityQuoteVerified === true && priorityQuote
            ? ' 核对过的原话：' + priorityQuote
            : '')
        : undefined;
      const isDoing = mode === 'doing';
      const primaryLabel = isDoing ? '继续聊' : '接着做';
      const [expanded, setExpanded] = useState(false);

      return h('article', { className: 'ui-row' + (expanded ? ' is-open' : ''), 'data-priority': effectivePriority },
        h('div', { className: 'ui-row-main' },
          h('div', { className: 'ui-row-copy' },
            h('div', { className: 'ui-row-head' },
              h('span', { className: 'ui-kind ui-tone-' + kind.tone }, kind.label),
              effectivePriority === 'high'
                ? h('span', { className: 'ui-kind ui-kind--priority', title: priorityTitle }, '优先')
                : null,
              effectivePriority === 'high' && shortPriority
                ? h('span', { className: 'ui-priority-when', title: shortPriority }, shortPriority)
                : null,
              deadline
                ? h('span', {
                    className: 'ui-date-chip',
                    title: '完成期限只作普通日期展示；是否到期仍以你的判断和原对话为准，不会自动变红',
                  }, '期限 ' + deadline)
                : null,
              props.showSession && props.sessionTitle
                ? h('button', {
                    type: 'button',
                    className: 'ui-session-chip',
                    disabled: !canAct,
                    title: '打开原对话：' + props.sessionTitle + '（不会改动待办状态）',
                    'aria-label': '打开原对话：' + props.sessionTitle,
                    onClick: function (event) {
                      event.stopPropagation();
                      if (canAct) props.onOpen(sid);
                    },
                  },
                    h('span', { className: 'ui-session-chip-text' }, props.sessionTitle),
                    h('span', { 'aria-hidden': 'true' }, '↗')
                  )
                : null
            ),
            h('h3', { className: 'ui-row-title', title: title }, title),
            priorityConflict
              ? h('p', { className: 'ui-row-priority-note' }, 'AI 仍判优先，你已手动设为普通。')
              : null,
            nextStep
              ? h('p', { className: 'ui-row-next' },
                  h('span', { className: 'ui-next-kicker' }, '下一步'),
                  h('span', { className: 'ui-row-next-text', title: nextStep }, nextStep)
                )
              : null
          ),
          h('div', { className: 'ui-row-actions' },
            h('button', {
              type: 'button',
              className: 'ui-btn ui-btn--primary ui-btn--xs',
              disabled: !canAct,
              title: isDoing ? '打开原对话继续聊' : '标记为进行中，并打开原对话',
              onClick: function (event) {
                event.stopPropagation();
                if (!canAct) return;
                if (isDoing) props.onOpen(sid);
                else props.onResume(sid, itemId);
              },
            },
              h('span', { className: 'ui-btn-label' }, primaryLabel),
              h(ArrowRightIcon, { size: 14 })
            ),
            h('button', {
              type: 'button',
              className: 'ui-btn ui-btn--secondary ui-btn--xs ui-row-done',
              disabled: !canAct,
              title: '标记为已完成',
              'aria-label': '标记为已完成：' + title,
              onClick: function (event) {
                event.stopPropagation();
                if (canAct) props.onSetStatus(sid, itemId, 'done');
              },
            },
              h(CheckIcon, { size: 15 }),
              h('span', { className: 'ui-btn-label' }, '完成')
            ),
            h('button', {
              type: 'button',
              className: 'ui-row-toggle',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-label': (expanded ? '收起更多操作：' : '更多操作：') + title,
              title: expanded ? '收起详情和更多操作' : '详情和更多操作',
              onClick: function (event) {
                event.stopPropagation();
                setExpanded(function (value) { return !value; });
              },
            },
              h('span', { className: 'ui-more-dots', 'aria-hidden': 'true' }, '···')
            )
          )
        ),
        expanded
          ? h('div', { className: 'ui-row-more' },
              h('div', { className: 'ui-more-section' },
                detail ? h('p', { className: 'ui-row-detail' }, detail) : null,
                nextStep
                  ? h('div', { className: 'ui-row-more-next' },
                      h('span', { className: 'ui-next-kicker' }, '下一步'),
                      h('span', { className: 'ui-row-more-next-text' }, nextStep)
                    )
                  : null,
                evidence
                  ? h('blockquote', { className: 'ui-evidence' + (evidenceVerified ? '' : ' ui-evidence--unverified') },
                      h('p', { className: 'ui-evidence-text' },
                        h('span', { className: 'ui-evidence-label' }, evidenceLabel),
                        evidence
                      )
                    )
                  : null,
                (!detail && !evidence && !nextStep)
                  ? h('p', { className: 'ui-row-detail' }, '这条没有更多详情。')
                  : null
              ),
              h('div', { className: 'ui-more-section' },
                h('div', { className: 'ui-more-head' },
                  h('span', { className: 'ui-more-title' }, '优先级'),
                  h('span', { className: 'ui-more-auto' }, 'AI 自动判断：' + autoLabel)
                ),
                autoBasis
                  ? h('p', { className: 'ui-priority-basis' }, autoBasis)
                  : null,
                priorityConflict
                  ? h('p', { className: 'ui-priority-conflict' }, 'AI 仍判优先，你已手动设为普通。恢复自动后，它会重新按 AI 判断显示为优先。')
                  : null,
                manualHigh
                  ? h('p', { className: 'ui-priority-basis' }, '你已手动设为优先；AI 自动判断为' + autoLabel + '。')
                  : null,
                override === 'normal' && !priorityConflict
                  ? h('p', { className: 'ui-priority-basis' }, '你已手动设为普通（AI 自动判断为' + autoLabel + '）。')
                  : null,
                override === 'high' && autoPriority === 'high'
                  ? h('p', { className: 'ui-priority-basis' }, '你已手动设为优先，AI 也判为优先。')
                  : null,
                h('div', { className: 'ui-priority-controls', role: 'group', 'aria-label': '手动设置优先级' },
                  h('button', {
                    type: 'button',
                    className: 'ui-priority-btn',
                    disabled: !canAct,
                    'aria-pressed': override === null ? 'true' : 'false',
                    title: '使用 AI 自动判断' + (override !== null ? '（恢复自动）' : ''),
                    onClick: function () { if (canAct) props.onSetPriority(sid, itemId, 'auto'); },
                  }, '自动判断'),
                  h('button', {
                    type: 'button',
                    className: 'ui-priority-btn',
                    disabled: !canAct,
                    'aria-pressed': override === 'high' ? 'true' : 'false',
                    title: '手动标为优先，后续重新整理也会保留',
                    onClick: function () { if (canAct) props.onSetPriority(sid, itemId, 'high'); },
                  }, '手动优先'),
                  h('button', {
                    type: 'button',
                    className: 'ui-priority-btn',
                    disabled: !canAct,
                    'aria-pressed': override === 'normal' ? 'true' : 'false',
                    title: '手动设为普通，后续重新整理也会保留',
                    onClick: function () { if (canAct) props.onSetPriority(sid, itemId, 'normal'); },
                  }, '手动普通'),
                  override !== null
                    ? h('button', {
                        type: 'button',
                        className: 'ui-priority-restore',
                        disabled: !canAct,
                        title: '取消手动设置，恢复按 AI 自动判断',
                        onClick: function () { if (canAct) props.onSetPriority(sid, itemId, 'auto'); },
                      }, '恢复自动')
                    : null
                )
              ),
              h('div', { className: 'ui-more-section' },
                h('div', { className: 'ui-more-head' },
                  h('span', { className: 'ui-more-title' }, '更多操作')
                ),
                h('div', { className: 'ui-more-actions' },
                  h('button', {
                    type: 'button',
                    className: 'ui-btn ui-btn--text ui-btn--sm',
                    disabled: !canAct,
                    title: '打开原对话，不会改动待办状态',
                    onClick: function () { if (canAct) props.onOpen(sid); },
                  }, '打开原对话'),
                  isDoing
                    ? h('button', {
                        type: 'button',
                        className: 'ui-btn ui-btn--text ui-btn--sm',
                        disabled: !canAct,
                        title: '放回待办，重新出现在待处理里',
                        onClick: function () { if (canAct) props.onSetStatus(sid, itemId, 'open'); },
                      }, '放回待办')
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'ui-btn ui-btn--text ui-btn--sm',
                    disabled: !canAct,
                    title: '先放下，收进已结束，随时可以放回待办',
                    onClick: function () { if (canAct) props.onSetStatus(sid, itemId, 'dismissed'); },
                  }, '先放放')
                )
              ),
              props.hideExclude ? null : h('div', { className: 'ui-row-more-foot' },
                h(ExcludeButton, { sessionId: sid, sessionTitle: props.sessionTitle })
              )
            )
          : null
      );
    }

    function EndedRow(props) {
      const sessionId = props.sessionId;
      const item = props.item || {};
      const meta = ENDED_META[item.status] || { label: '已结束', tone: 'neutral' };
      const sid = trimmed(sessionId);
      const itemId = item.id == null ? '' : String(item.id);
      const canAct = Boolean(sid && itemId);
      const title = trimmed(item.title) || '未命名的待办';
      const detail = trimmed(item.detail);

      return h('article', { className: 'ui-row ui-row--ended', 'data-status': item.status || '' },
        h('div', { className: 'ui-row-main' },
          h('div', { className: 'ui-row-copy' },
            h('div', { className: 'ui-row-head' },
              h('span', { className: 'ui-kind ui-tone-' + meta.tone }, meta.label),
              props.showSession && props.sessionTitle
                ? h('button', {
                    type: 'button',
                    className: 'ui-session-chip',
                    disabled: !canAct,
                    title: '打开原对话：' + props.sessionTitle + '（不会改动待办状态）',
                    'aria-label': '打开原对话：' + props.sessionTitle,
                    onClick: function (event) {
                      event.stopPropagation();
                      if (canAct) props.onOpen(sid);
                    },
                  },
                    h('span', { className: 'ui-session-chip-text' }, props.sessionTitle),
                    h('span', { 'aria-hidden': 'true' }, '↗')
                  )
                : null
            ),
            h('h3', { className: 'ui-row-title ui-row-title--ended', title: title }, title),
            detail
              ? h('p', { className: 'ui-row-detail ui-row-detail--ended', title: detail }, detail)
              : null
          ),
          h('div', { className: 'ui-row-actions' },
            h('button', {
              type: 'button',
              className: 'ui-btn ui-btn--soft ui-btn--xs',
              disabled: !canAct,
              title: '放回待办，重新出现在待处理里',
              'aria-label': '放回待办：' + title,
              onClick: function (event) {
                event.stopPropagation();
                if (canAct) props.onSetStatus(sid, itemId, 'open');
              },
            },
              h(UndoIcon, { size: 14 }),
              h('span', { className: 'ui-btn-label' }, '放回待办')
            )
          )
        )
      );
    }

    function SessionGroup(props) {
      const session = props.session || {};
      const items = props.items || [];
      const tab = props.tab;
      const now = props.now;
      const sid = trimmed(session.sessionId);
      const title = trimmed(session.title) || '未命名对话';
      const project = trimmed(session.projectName);
      const overview = trimmed(session.overview);
      const lastTs = Number(session.updatedAt || session.createdAt) || 0;
      const lastChat = lastTs ? relativeShort(lastTs, now) : '';
      const titleId = 'ui-group-title-' + props.index;
      const unit = tab === 'open' ? '件待处理' : tab === 'doing' ? '件进行中' : '件已结束';
      const countLabel = items.length + ' ' + unit;
      const collapsed = Boolean(props.collapsed);
      const overviewOpen = Boolean(props.overviewOpen);
      const collapseLabel = (collapsed ? '展开对话事项：' : '收起对话事项：') + title;

      return h('section', { className: 'ui-group' + (collapsed ? ' is-collapsed' : ''), 'data-tab': tab, 'aria-labelledby': titleId },
        h('header', { className: 'ui-group-head' },
          h('div', { className: 'ui-group-titlerow' },
            h('button', {
              type: 'button',
              className: 'ui-group-collapse',
              'aria-expanded': collapsed ? 'false' : 'true',
              'aria-label': collapseLabel,
              title: collapseLabel,
              onClick: function (event) {
                event.stopPropagation();
                if (props.onToggleCollapse) props.onToggleCollapse(sid);
              },
            }, h(ChevronIcon, { size: 15 })),
            h('h2', { className: 'ui-group-title', id: titleId }, title),
            h('button', {
              type: 'button',
              className: 'ui-openlink',
              disabled: !sid,
              title: '打开原对话（不会改动待办状态）',
              'aria-label': '打开对话：' + title,
              onClick: function (event) {
                event.stopPropagation();
                if (sid) props.onOpen(sid);
              },
            },
              h('span', null, '打开对话'),
              h('span', { className: 'ui-openlink-arrow', 'aria-hidden': 'true' }, '↗')
            ),
            h(ExcludeButton, { sessionId: sid, sessionTitle: title })
          ),
          h('div', { className: 'ui-group-meta' },
            project ? h('span', { className: 'ui-project', title: project }, project) : null,
            lastChat ? h('span', { className: 'ui-meta-time', title: lastTs ? formatFullTime(lastTs) : undefined }, lastChat + '聊过') : null,
            h('span', { className: 'ui-group-count' }, countLabel)
          ),
          overview && !collapsed
            ? h('div', { className: 'ui-group-summary' },
                h('button', {
                  type: 'button',
                  className: 'ui-overview-toggle',
                  'aria-expanded': overviewOpen ? 'true' : 'false',
                  title: overviewOpen ? '收起上次聊到哪' : '展开上次聊到哪',
                  onClick: function (event) {
                    event.stopPropagation();
                    if (props.onToggleOverview) props.onToggleOverview(sid);
                  },
                },
                  h('span', null, '上次聊到哪'),
                  h(ChevronIcon, { size: 13 })
                ),
                overviewOpen
                  ? h('blockquote', { className: 'ui-overview' },
                      h('p', { className: 'ui-overview-text' }, overview)
                    )
                  : null
              )
            : null
        ),
        collapsed
          ? null
          : h('div', { className: 'ui-cards' },
              items.map(function (item, index) {
                const key = item && item.id != null ? String(item.id) : 'item-' + index;
                if (tab === 'ended') {
                  return h(EndedRow, {
                    key: key,
                    sessionId: sid,
                    item: item,
                    onOpen: props.onOpen,
                    onSetStatus: props.onSetStatus,
                  });
                }
                return h(TodoRow, {
                  key: key,
                  sessionId: sid,
                  item: item,
                  mode: tab,
                  sessionTitle: title,
                  hideExclude: true,
                  onOpen: props.onOpen,
                  onResume: props.onResume,
                  onSetStatus: props.onSetStatus,
                  onSetPriority: props.onSetPriority,
                });
              })
            )
      );
    }

    function Toast(props) {
      const notice = props.notice;
      const tone = notice.tone === 'success' || notice.tone === 'info' ? notice.tone : 'error';
      return h('div', { className: 'ui-toast ui-toast--' + tone, role: tone === 'error' ? 'alert' : 'status' },
        h('span', { className: 'ui-toast-icon', 'aria-hidden': 'true' },
          tone === 'error' ? h(WarnIcon, { size: 17 }) : h(CheckIcon, { size: 17 })
        ),
        h('span', { className: 'ui-toast-text' }, notice.text),
        notice.action && typeof notice.action.onClick === 'function'
          ? h('button', {
              type: 'button',
              className: 'ui-toast-action',
              onClick: function () { notice.action.onClick(); },
            }, notice.action.label || '撤销')
          : null,
        h('button', {
          type: 'button',
          className: 'ui-toast-close',
          'aria-label': '关闭提示',
          title: '关闭提示',
          onClick: function () { props.onDismiss(notice.id); },
        }, h(CloseIcon, { size: 15 }))
      );
    }

    // ---------------------------------------------------------------------
    // 主面板
    // ---------------------------------------------------------------------

    function MainPanel() {
      const snap = useInboxSnapshot();
      const state = snap.state || null;
      const [tab, setTab] = useState('open');
      const [showFailures, setShowFailures] = useState(false);
      const [view, setView] = useState(function () {
        return prefGet(VIEW_STORAGE_KEY, 'list') === 'groups' ? 'groups' : 'list';
      });
      const [hideLow, setHideLow] = useState(function () {
        return prefGet(LOW_STORAGE_KEY, '1') !== '0';
      });
      const [onlyPriority, setOnlyPriority] = useState(false);
      const [openOverviews, setOpenOverviews] = useState(function () {
        try {
          const parsed = JSON.parse(prefGet(OVERVIEW_STORAGE_KEY, '[]'));
          return new Set(Array.isArray(parsed) ? parsed.filter(function (id) { return typeof id === 'string' && id; }) : []);
        } catch (error) {
          return new Set();
        }
      });
      const [kindFilter, setKindFilter] = useState('all');
      const [query, setQuery] = useState('');
      const [collapsed, setCollapsed] = useState(function () { return new Set(); });
      const [showExcluded, setShowExcluded] = useState(false);
      const [pendingRestore, setPendingRestore] = useState('');
      const tablistRef = useRef(null);
      const now = useMinuteClock(Boolean(state));

      const lastScan = state && state.lastScan && typeof state.lastScan === 'object' ? state.lastScan : {};
      const scanning = isScanningState(state);
      const scanBusy = Boolean(snap.scanBusy);
      const pendingScan = scanning || scanBusy;
      const total = countOf(lastScan.total);
      const processed = countOf(lastScan.processed);
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((processed / total) * 100))) : 0;

      const totals = useMemo(function () { return countTotals(state); }, [state]);
      const sessionsCount = useMemo(function () { return countActiveSessions(state); }, [state]);
      const allEntries = useMemo(function () { return tabEntries(state, tab); }, [state, tab]);
      const baseFiltered = useMemo(function () {
        return filterEntries(allEntries, { query: query, kind: kindFilter, hideLow: hideLow, tab: tab });
      }, [allEntries, query, kindFilter, hideLow, tab]);
      const priorityActive = tab !== 'ended' && onlyPriority;
      const priorityCount = useMemo(function () {
        return baseFiltered.items.filter(function (entry) {
          return entry && entry.item && entry.item.priority === 'high';
        }).length;
      }, [baseFiltered]);
      const filtered = useMemo(function () {
        if (!priorityActive) return baseFiltered;
        return Object.assign({}, baseFiltered, {
          items: baseFiltered.items.filter(function (entry) {
            return entry && entry.item && entry.item.priority === 'high';
          }),
          filtering: true,
        });
      }, [baseFiltered, priorityActive]);
      const groups = useMemo(function () { return groupEntries(filtered.items); }, [filtered.items]);
      const flatEntries = useMemo(function () { return sortFlatEntries(filtered.items); }, [filtered.items]);
      const otherPriority = useMemo(function () {
        if (!state) return [];
        const others = [];
        ['open', 'doing'].forEach(function (id) {
          if (id === tab) return;
          const entries = tabEntries(state, id);
          const scoped = filterEntries(entries, { query: query, kind: kindFilter, hideLow: hideLow, tab: id });
          const count = scoped.items.filter(function (entry) {
            return entry && entry.item && entry.item.priority === 'high';
          }).length;
          if (count > 0) others.push({ id: id, label: id === 'open' ? '待处理' : '进行中', count: count });
        });
        return others;
      }, [state, tab, query, kindFilter, hideLow]);
      const allCollapsed = groups.length > 0 && groups.every(function (group) {
        return collapsed.has(trimmed(group.session && group.session.sessionId));
      });
      const endedCount = totals.done + totals.dismissed + totals.resolved;
      const exclusions = useMemo(function () {
        if (!state || !Array.isArray(state.exclusions)) return [];
        return state.exclusions.filter(function (entry) {
          return entry && typeof entry.sessionId === 'string' && entry.sessionId;
        });
      }, [state]);

      useEffect(function () { prefSet(VIEW_STORAGE_KEY, view); }, [view]);
      useEffect(function () { prefSet(LOW_STORAGE_KEY, hideLow ? '1' : '0'); }, [hideLow]);
      useEffect(function () {
        prefSet(OVERVIEW_STORAGE_KEY, JSON.stringify(Array.from(openOverviews)));
      }, [openOverviews]);

      const errors = useMemo(function () {
        return state && Array.isArray(state.errors) ? state.errors.filter(function (err) { return err && typeof err === 'object'; }) : [];
      }, [state]);
      const scanTrouble = lastScan.status === 'partial' || lastScan.status === 'error';
      const showFailureBanner = Boolean(state) && (scanTrouble || errors.length > 0);
      const showConnectionHint = Boolean(state) && snap.connection && snap.connection.ok === false;

      useEffect(function () {
        if (!showFailureBanner && showFailures) setShowFailures(false);
      }, [showFailureBanner, showFailures]);

      const tabs = useMemo(function () {
        return [
          { id: 'open', label: '待处理', count: totals.open },
          { id: 'doing', label: '进行中', count: totals.doing },
          { id: 'ended', label: '已结束', count: endedCount },
        ];
      }, [totals, endedCount]);

      const focusTab = useCallback(function (id) {
        const root = tablistRef.current;
        if (!root || typeof root.querySelector !== 'function') return;
        const el = root.querySelector('#ui-tab-' + id);
        if (el && typeof el.focus === 'function') el.focus();
      }, []);

      const selectTab = useCallback(function (id, moveFocus) {
        setTab(id);
        if (moveFocus) {
          // 等页签 aria-selected / tabIndex 落盘后再把焦点交给它
          setTimeout(function () { focusTab(id); }, 0);
        }
      }, [focusTab]);

      const onOpen = useCallback(function (sessionId) {
        openConversation(sessionId);
      }, []);

      const onResume = useCallback(function (sessionId, itemId) {
        // Only mark as in progress after the source conversation actually
        // opens. A failed navigation must leave the todo in its previous state.
        void openConversation(sessionId).then(function (opened) {
          if (opened) void store.setStatus(sessionId, itemId, 'doing');
        });
      }, []);

      const onSetStatus = useCallback(function (sessionId, itemId, status) {
        void store.setStatus(sessionId, itemId, status);
      }, []);

      const onSetPriority = useCallback(function (sessionId, itemId, mode) {
        void store.setPriority(sessionId, itemId, mode);
      }, []);

      const toggleCollapsed = useCallback(function (sessionId) {
        const sid = trimmed(sessionId);
        if (!sid) return;
        setCollapsed(function (previous) {
          const next = new Set(previous);
          if (next.has(sid)) next.delete(sid);
          else next.add(sid);
          return next;
        });
      }, []);

      const toggleOverview = useCallback(function (sessionId) {
        const sid = trimmed(sessionId);
        if (!sid) return;
        setOpenOverviews(function (previous) {
          const next = new Set(previous);
          if (next.has(sid)) next.delete(sid);
          else next.add(sid);
          return next;
        });
      }, []);

      const toggleAllCollapsed = useCallback(function () {
        setCollapsed(function (previous) {
          const next = new Set(previous);
          groups.forEach(function (group) {
            const sid = trimmed(group.session && group.session.sessionId);
            if (!sid) return;
            if (allCollapsed) next.delete(sid);
            else next.add(sid);
          });
          return next;
        });
      }, [groups, allCollapsed]);

      const clearFilters = useCallback(function () {
        setQuery('');
        setKindFilter('all');
        setHideLow(false);
        setOnlyPriority(false);
      }, []);

      function onTabKeyDown(event, index) {
        let nextIndex = -1;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = tabs.length - 1;
        else return;
        event.preventDefault();
        const target = tabs[nextIndex];
        if (!target) return;
        selectTab(target.id, false);
        focusTab(target.id);
      }

      function renderNoState() {
        if (snap.loading) {
          return h('div', { className: 'ui-loading', role: 'status' },
            h('span', { className: 'ui-spinner', style: { width: 22, height: 22 }, 'aria-hidden': 'true' }),
            h('span', null, '正在打开收件托盘…')
          );
        }
        const message = snap.connection && snap.connection.message ? snap.connection.message : '';
        return h(EmptyState, {
          tone: 'blue',
          icon: h(CloudOffTrayIcon, { size: 28 }),
          title: '暂时连不上待办服务',
          body: '可能是服务刚启动还没准备好，或者连接打了个盹。稍等一下再试试，已有的待办不会丢。',
          hint: message ? '连接详情：' + message : '稍等片刻也会自动重连。',
        },
          h('button', {
            type: 'button',
            className: 'ui-btn ui-btn--primary',
            onClick: function () { void store.retry(); },
          }, '再试一次')
        );
      }

      function renderBody() {
        const anyItems = totals.open + totals.doing + endedCount > 0;
        const firstRunIdle = lastScan.status === 'never' && !pendingScan && !anyItems;

        // 初始未扫描且未运行
        if (tab === 'open' && firstRunIdle) return h(OnboardingState);

        // 正在整理且还没有进度（total 为 0）
        if (tab === 'open' && pendingScan && total === 0) return h(FirstScanState);

        if (groups.length > 0) {
          if (view === 'groups') {
            return h('div', { className: 'ui-groups' },
              groups.map(function (group, index) {
                const session = group.session || {};
                const sid = trimmed(session.sessionId);
                const key = sid || 'group-' + index;
                return h(SessionGroup, {
                  key: key,
                  index: index,
                  session: session,
                  items: group.items,
                  tab: tab,
                  now: now,
                  collapsed: collapsed.has(sid),
                  overviewOpen: openOverviews.has(sid),
                  onToggleCollapse: toggleCollapsed,
                  onToggleOverview: toggleOverview,
                  onOpen: onOpen,
                  onResume: onResume,
                  onSetStatus: onSetStatus,
                  onSetPriority: onSetPriority,
                });
              })
            );
          }
          return h('div', { className: 'ui-list' },
            flatEntries.map(function (entry, index) {
              const session = entry.session || {};
              const item = entry.item || {};
              const sid = trimmed(session.sessionId);
              const itemId = item.id == null ? '' : String(item.id);
              const key = sid + ':' + (itemId || 'item-' + index);
              const sessionTitle = trimmed(session.title) || '未命名对话';
              if (tab === 'ended') {
                return h(EndedRow, {
                  key: key,
                  sessionId: sid,
                  item: item,
                  showSession: true,
                  sessionTitle: sessionTitle,
                  onOpen: onOpen,
                  onSetStatus: onSetStatus,
                });
              }
              return h(TodoRow, {
                key: key,
                sessionId: sid,
                item: item,
                mode: tab,
                showSession: true,
                sessionTitle: sessionTitle,
                onOpen: onOpen,
                onResume: onResume,
                onSetStatus: onSetStatus,
                onSetPriority: onSetPriority,
              });
            })
          );
        }

        // 只看优先打开了，但当前页签与筛选下没有高优先事项。
        if (priorityActive && priorityCount === 0 && allEntries.length > 0) {
          return h(EmptyState, {
            tone: 'blue',
            icon: h(SearchIcon, { size: 26 }),
            title: '当前筛选下没有优先事项',
            body: '关掉「只看优先」就能看到这一页的其他事项。',
            hint: priorityCount === 0
              ? '优先只表示现在值得优先处理，会随对话进展变化；你手动设置的优先也会显示在这里。'
              : null,
          },
            h('button', {
              type: 'button',
              className: 'ui-btn ui-btn--primary',
              onClick: function () { setOnlyPriority(false); },
            }, '显示全部')
          );
        }

        // 有事项，但被当前搜索或类型筛选筛掉了
        if (allEntries.length > 0) {
          return h(EmptyState, {
            tone: 'blue',
            icon: h(SearchIcon, { size: 26 }),
            title: '这个筛选下没有事项',
            body: filtered.hiddenLow > 0
              ? '还有 ' + filtered.hiddenLow + ' 条低优先被收起了，它们不算在当前视图里。'
              : '换一个类型，或者清空搜索词再试试。',
            hint: '当前页签共 ' + allEntries.length + ' 条，筛选不会改动待办状态。',
          },
            h('button', {
              type: 'button',
              className: 'ui-btn ui-btn--primary',
              onClick: clearFilters,
            }, '清除筛选，显示全部')
          );
        }

        // 当前页签为空
        if (tab === 'open') {
          if (pendingScan) return h(PendingScanState, { processed: processed, total: total });
          if (lastScan.status === 'stopped') {
            return h(EmptyState, {
              tone: 'blue',
              icon: h(TrayGlyph, { size: 27 }),
              title: '这次整理已停止',
              body: '停止时还没整理完。已经整理出的待办会保留，没有轮到的留到下次。',
            hint: '可以点开右上角「整理详情」调整整理范围或模型，准备好后再继续。',
            },
              h('button', {
                type: 'button',
                className: 'ui-btn ui-btn--primary',
                onClick: function () { void store.triggerScan(); },
              },
                h(RefreshIcon, { size: 15 }),
                h('span', null, '继续整理')
              )
            );
          }
          const title = endedCount > 0 ? '今天的待处理清空了' : '暂时没有悬着的事';
          let body;
          if (scanTrouble) {
            body = '这次整理没有跑完，所以暂时没看到悬着的事。可以在上方点“再试一次”。';
          } else if (endedCount > 0) {
            body = '该拍板的、该落实的都收好了。去忙别的吧，有新动静会再出现在这里。';
          } else {
            body = '翻了一遍对话，没有需要你现在拍板、去办或回答的事。';
          }
          return h(EmptyState, {
            tone: 'green',
            icon: h(SproutIcon, { size: 27 }),
            title: title,
            body: body,
            hint: totals.doing > 0
              ? '有 ' + totals.doing + ' 件正在进行中，别让它们停在半路。'
              : '点右上角的“重新整理”，有新对话时再来翻一翻。',
          },
            totals.doing > 0
              ? h('button', {
                  type: 'button',
                  className: 'ui-btn ui-btn--primary',
                  onClick: function () { selectTab('doing', true); },
                },
                  h('span', null, '有 ' + totals.doing + ' 件正在进行中，去看看'),
                  h(ArrowRightIcon, { size: 15 })
                )
              : null
          );
        }

        if (tab === 'doing') {
          return h(EmptyState, {
            tone: 'green',
            icon: h(PencilIcon, { size: 26 }),
            title: '还没有进行中的事',
            body: '点“接着做”的事会出现在这里，帮你记住哪些正做到一半。',
            hint: tabs[0].count > 0 ? '待处理里还有 ' + tabs[0].count + ' 件等你挑一件开始。' : '去待处理里挑一件开始吧。',
          },
            tabs[0].count > 0
              ? h('button', {
                  type: 'button',
                  className: 'ui-btn ui-btn--secondary',
                  onClick: function () { selectTab('open', true); },
                }, '回到待处理')
              : null
          );
        }

        return h(EmptyState, {
          tone: 'slate',
          icon: h(ArchiveIcon, { size: 26 }),
          title: '这里还空着',
          body: '完成或先放下的事会收在这里，随时可以放回待办。',
        });
      }

      return h('div', { className: 'ui-page' },
        h('div', { className: 'ui-shell' },
          h(Hero, {
            state: state,
            scanning: scanning,
            scanBusy: scanBusy,
            sessionsCount: sessionsCount,
            processed: processed,
            total: total,
            now: now,
          }),
          state && scanning ? h(ScanStrip, { processed: processed, total: total, pct: pct }) : null,
          showFailureBanner
            ? h(FailureBanner, {
                errors: errors,
                lastScan: lastScan,
                showDetails: showFailures,
                onToggleDetails: function () { setShowFailures(function (value) { return !value; }); },
                onRetry: function () { void store.triggerScan(); },
                retryBusy: scanning || scanBusy,
              })
            : null,
          showConnectionHint
            ? h(ConnectionHint, {
                message: snap.connection.message,
                onRetry: function () { void store.refresh(); },
              })
            : null,
          state
            ? h('div', { className: 'ui-tabbar' },
                h('div', { className: 'ui-tabbar-row' },
                  h('div', { className: 'ui-tabs', role: 'tablist', 'aria-label': '待办分类', ref: tablistRef },
                    tabs.map(function (t, index) {
                      const selected = tab === t.id;
                      return h('button', {
                        key: t.id,
                        type: 'button',
                        role: 'tab',
                        id: 'ui-tab-' + t.id,
                        className: 'ui-tab',
                        'aria-selected': selected ? 'true' : 'false',
                        'aria-controls': 'ui-tabpanel',
                        tabIndex: selected ? 0 : -1,
                        onClick: function () { selectTab(t.id, false); },
                        onKeyDown: function (event) { onTabKeyDown(event, index); },
                      },
                        h('span', { className: 'ui-tab-label' }, t.label),
                        h('span', { className: 'ui-tab-count' }, String(t.count))
                      );
                    })
                  ),
                  h('div', { className: 'ui-tabbar-tools' },
                    tab !== 'ended' && lastScan.status !== 'never'
                      ? h('button', {
                          type: 'button',
                          className: 'ui-onlypriority',
                          'aria-pressed': onlyPriority ? 'true' : 'false',
                          disabled: !onlyPriority && priorityCount === 0,
                          title: onlyPriority
                            ? '显示当前页签与筛选下的全部事项'
                            : (priorityCount > 0
                              ? '只显示当前页签和筛选下值得优先处理的事项'
                              : '当前页签与筛选下没有优先事项'),
                          onClick: function () { setOnlyPriority(function (value) { return !value; }); },
                        },
                          h('span', null, (onlyPriority ? '✓ ' : '') + '只看优先'),
                          h('span', { className: 'ui-onlypriority-count' }, String(priorityCount))
                        )
                      : null,
                    allEntries.length > 0
                      ? h('div', { className: 'ui-viewswitch', role: 'group', 'aria-label': '显示方式' },
                          h('button', {
                            type: 'button',
                            className: 'ui-viewswitch-btn',
                            'aria-pressed': view === 'list' ? 'true' : 'false',
                            title: '单列清单：优先事项排在最前，一屏能看更多',
                            onClick: function () { setView('list'); },
                          }, '清单'),
                          h('button', {
                            type: 'button',
                            className: 'ui-viewswitch-btn',
                            'aria-pressed': view === 'groups' ? 'true' : 'false',
                            title: '按原对话分组，每段对话可单独收起',
                            onClick: function () { setView('groups'); },
                          }, '按对话')
                        )
                      : null
                  )
                ),
                otherPriority.length > 0
                  ? h('div', { className: 'ui-other-priority', role: 'group', 'aria-label': '其他页签的优先事项' },
                      otherPriority.map(function (item) {
                        return h('button', {
                          key: item.id,
                          type: 'button',
                          className: 'ui-other-priority-btn',
                          title: '切到' + item.label + '并只看优先',
                          onClick: function () {
                            selectTab(item.id, false);
                            setOnlyPriority(true);
                          },
                        }, item.label + '还有 ' + item.count + ' 件优先 · 去看看');
                      })
                    )
                  : null
              )
            : null,
          state && allEntries.length > 0
            ? h('div', { className: 'ui-toolbar' },
                h('div', { className: 'ui-searchbox' },
                  h('span', { className: 'ui-search-icon', 'aria-hidden': 'true' }, h(SearchIcon, { size: 15 })),
                  h('input', {
                    type: 'search',
                    className: 'ui-search-input',
                    value: query,
                    placeholder: '搜索事项、下一步或对话',
                    'aria-label': '搜索待办',
                    autoComplete: 'off',
                    spellCheck: false,
                    onChange: function (event) { setQuery(event.target.value); },
                    onKeyDown: function (event) {
                      if (event.key === 'Escape' && query) {
                        setQuery('');
                        event.stopPropagation();
                      }
                    },
                  }),
                  query
                    ? h('button', {
                        type: 'button',
                        className: 'ui-search-clear',
                        'aria-label': '清除搜索',
                        title: '清除搜索',
                        onClick: function () { setQuery(''); },
                      }, '×')
                    : null
                ),
                h('select', {
                  className: 'ui-kind-filter',
                  'aria-label': '按类型筛选',
                  title: '按事项类型筛选',
                  value: kindFilter,
                  onChange: function (event) { setKindFilter(event.target.value); },
                },
                  [{ id: 'all', label: '全部' }].concat(Object.keys(KIND_META).map(function (id) {
                    return { id: id, label: KIND_META[id].label };
                  })).map(function (option) {
                    return h('option', { key: option.id, value: option.id }, option.label);
                  })
                ),
                tab !== 'ended' && !query.trim()
                  ? h('button', {
                      type: 'button',
                      className: 'ui-filterchip',
                      'aria-pressed': hideLow ? 'true' : 'false',
                      title: '低优先通常是可选项、日常维护或顺手提醒；默认收起，避免把真正要拍板的事淹没',
                      onClick: function () { setHideLow(function (value) { return !value; }); },
                    }, hideLow ? '低优先已收起' : '隐藏低优先')
                  : null,
                view === 'groups' && groups.length > 0
                  ? h('button', {
                      type: 'button',
                      className: 'ui-filterchip',
                      title: allCollapsed ? '展开所有对话的事项' : '只保留对话标题，收起所有事项',
                      onClick: toggleAllCollapsed,
                    }, allCollapsed ? '展开全部对话' : '收起全部对话')
                  : null
              )
            : null,
          state && allEntries.length > 0
            ? h('div', { className: 'ui-resultbar' },
                h('span', null,
                  priorityActive
                    ? '只看优先 · 显示 ' + filtered.items.length + ' 条（本页共 ' + allEntries.length + ' 条）'
                    : ((filtered.filtering
                        ? '筛出 ' + filtered.items.length + ' 条（本页共 ' + allEntries.length + ' 条）'
                        : '显示 ' + filtered.items.length + ' 条 / 共 ' + allEntries.length + ' 条')
                      + (filtered.hiddenLow > 0
                        ? ' · 低优先已收好 ' + filtered.hiddenLow + ' 条'
                        : (tab !== 'ended' && filtered.lowCount > 0 ? ' · 其中低优先 ' + filtered.lowCount + ' 条' : '')))
                ),
                !priorityActive && filtered.hiddenLow > 0
                  ? h('button', {
                      type: 'button',
                      className: 'ui-minilink',
                      title: '把收起的低优先事项也显示出来',
                      onClick: function () { setHideLow(false); },
                    }, '显示这 ' + filtered.hiddenLow + ' 条低优先')
                  : null
              )
            : null,
          state && exclusions.length > 0
            ? h('div', { className: 'ui-excluded' },
                h('div', { className: 'ui-excluded-head' },
                  h('button', {
                    type: 'button',
                    className: 'ui-minilink',
                    'aria-expanded': showExcluded ? 'true' : 'false',
                    title: '查看或恢复被永久排除的对话',
                    onClick: function () { setShowExcluded(function (value) { return !value; }); },
                  }, (showExcluded ? '收起' : '管理') + '已排除的 ' + exclusions.length + ' 段对话'),
                  h('span', { className: 'ui-excluded-note' }, '不再发送给模型，已有待办已隐藏')
                ),
                showExcluded
                  ? h('ul', { className: 'ui-excluded-list' },
                      exclusions.map(function (entry) {
                        const busy = pendingRestore === entry.sessionId;
                        const name = trimmed(entry.title) || '未命名对话';
                        return h('li', { key: entry.sessionId, className: 'ui-excluded-item' },
                          h('span', { className: 'ui-excluded-title', title: name }, name),
                          h('button', {
                            type: 'button',
                            className: 'ui-minilink',
                            disabled: busy,
                            title: '恢复后会重新显示以前生成的待办；内容没变化时不会重新调用模型',
                            onClick: function () {
                              if (busy) return;
                              setPendingRestore(entry.sessionId);
                              void store.setExcluded(entry.sessionId, false).then(function () {
                                setPendingRestore(function (current) { return current === entry.sessionId ? '' : current; });
                              });
                            },
                          }, busy ? '正在恢复…' : '恢复这段对话')
                        );
                      })
                    )
                  : null
              )
            : null,
          state
            ? h('div', {
                className: 'ui-content',
                id: 'ui-tabpanel',
                role: 'tabpanel',
                'aria-labelledby': 'ui-tab-' + tab,
                'aria-busy': pendingScan ? 'true' : undefined,
              }, renderBody())
            : h('div', { className: 'ui-content' }, renderNoState())
        ),
        snap.notice ? h(Toast, { key: snap.notice.id, notice: snap.notice, onDismiss: store.dismissNotice }) : null
      );
    }

    // ---------------------------------------------------------------------
    // 打开原对话（0.4.x：uiWorkspace.openSession(sessionId) 接收字符串）
    // ---------------------------------------------------------------------

    let runtimeCtx = null;

    function notifyOpenFailure() {
      store.notify('没能自动打开这段对话，可从左侧列表打开原对话。', { ttl: 9000 });
    }

    function openConversation(sessionId) {
      const sid = typeof sessionId === 'string' ? sessionId : '';
      const ctxNow = runtimeCtx;
      if (!sid || !ctxNow || !ctxNow.uiWorkspace || typeof ctxNow.uiWorkspace.openSession !== 'function') {
        notifyOpenFailure();
        return Promise.resolve(false);
      }
      let result;
      try {
        result = ctxNow.uiWorkspace.openSession(sid);
      } catch (error) {
        notifyOpenFailure();
        return Promise.resolve(false);
      }
      const finish = function () {
        try {
          if (ctxNow.layout && typeof ctxNow.layout.selectPanel === 'function') ctxNow.layout.selectPanel(null);
        } catch (error) { /* openSession 通常已经切到对话；失败时用户仍可从左侧列表进入 */ }
      };
      if (result && typeof result.then === 'function') {
        return result.then(function () {
          finish();
          return true;
        }, function () {
          notifyOpenFailure();
          return false;
        });
      }
      finish();
      return Promise.resolve(true);
    }

    // ---------------------------------------------------------------------
    // 样式（HMR 时按 id 复用并替换同一个 <style> 节点）
    // ---------------------------------------------------------------------

    const INSTANCE_TAG = 'ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

    function injectStyles() {
      if (typeof document === 'undefined' || !document.head) return;
      let node = document.getElementById(STYLE_ID);
      if (!node) {
        node = document.createElement('style');
        node.id = STYLE_ID;
        node.setAttribute('data-dsh-unfinished-inbox', '1');
        document.head.appendChild(node);
      }
      node.setAttribute('data-instance', INSTANCE_TAG);
      if (node.textContent !== CSS_TEXT) node.textContent = CSS_TEXT;
    }

    const CSS_TEXT = `
/* ===== 未竟待办 / Unfinished Inbox ===== */
.ui-page {
  color-scheme: light;
  /* A · 雾蓝青绿（浅色） */
  --ui-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif);
  --ui-canvas-base: #edf4fb;
  --ui-canvas-image:
    radial-gradient(760px 560px at 4% -14%, var(--ui-glow-1) 0%, transparent 62%),
    radial-gradient(680px 500px at 98% 108%, var(--ui-glow-2) 0%, transparent 64%),
    linear-gradient(133deg, #e9f3ff 0%, #f4f9ff 42%, #e9f5f4 100%);
  --ui-glow-1: rgba(164, 207, 255, 0.50);
  --ui-glow-2: rgba(173, 232, 220, 0.42);
  --ui-text: #102134;
  --ui-text-soft: #3d5066;
  --ui-muted: #5f7288;
  --ui-line: #d8e5f1;
  --ui-line-soft: #e7f0f8;
  --ui-line-strong: #c3d6e7;
  --ui-surface: #ffffff;
  --ui-surface-raised: #ffffff;
  --ui-surface-soft: #f3f8fd;
  --ui-input-bg: #ffffff;
  --ui-tab-track: #dce9f6;
  --ui-switch-knob: #ffffff;
  --ui-bar-bg: rgba(244, 249, 255, 0.90);
  --ui-hover: rgba(7, 105, 235, 0.06);
  --ui-active: rgba(7, 105, 235, 0.11);
  --ui-selection: rgba(7, 105, 235, 0.18);
  --ui-blue: #0769eb;
  --ui-blue-strong: #0b63d9;
  --ui-blue-ink: #075fd1;
  --ui-blue-soft: #e4f1ff;
  --ui-blue-line: #b9d8fb;
  --ui-blue-wash: rgba(7, 105, 235, 0.07);
  --ui-green: #145d5c;
  --ui-green-strong: #0e6962;
  --ui-green-ink: #0c5b54;
  --ui-green-soft: #e3f5ef;
  --ui-green-line: #bfe4d9;
  --ui-primary: #145d5c;
  --ui-primary-hover: #0f6d68;
  --ui-primary-ink: #ffffff;
  --ui-primary-shadow: 0 6px 16px rgba(20, 93, 92, 0.22);
  --ui-primary-shadow-hover: 0 8px 18px -8px rgba(20, 93, 92, 0.36);
  --ui-coral: #d94d43;
  --ui-priority-bg: #cf4138;
  --ui-priority-ink: #ffffff;
  --ui-coral-ink: #b63a31;
  --ui-coral-soft: #fff1ef;
  --ui-coral-line: #f0c4be;
  --ui-coral-shadow: rgba(217, 77, 67, 0.24);
  --ui-high-bg: linear-gradient(100deg, #fff7f6 0%, #ffffff 62%);
  --ui-high-line: #efbfb9;
  --ui-high-shadow: 0 8px 22px rgba(180, 60, 50, 0.08), 0 1px 2px rgba(120, 30, 20, 0.04);
  --ui-card-bg: rgba(255, 255, 255, 0.93);
  --ui-card-line: #dce8f2;
  --ui-card-shadow: 0 8px 22px rgba(36, 79, 122, 0.065), 0 1px 2px rgba(20, 50, 80, 0.04);
  --ui-card-shadow-hover: 0 10px 24px -12px rgba(20, 76, 140, 0.22), 0 1px 2px rgba(20, 50, 80, 0.05);
  --ui-card-shadow-sm: 0 3px 10px rgba(36, 79, 122, 0.05), 0 1px 2px rgba(20, 50, 80, 0.035);
  --ui-shadow-xs: 0 1px 2px rgba(20, 50, 80, 0.05);
  --ui-shadow-knob: 0 2px 6px rgba(31, 66, 104, 0.10);
  --ui-shadow-rescan: 0 4px 12px rgba(34, 75, 115, 0.06);
  --ui-toast-shadow: 0 16px 40px -16px rgba(20, 45, 74, 0.30), 0 2px 8px rgba(20, 45, 74, 0.08);
  --ui-next-bg: #eef6ff;
  --ui-next-line: #d3e3f4;
  --ui-next-ink: #47627f;
  --ui-icon-bg: #ffffff;
  --ui-icon-line: #d5e2ef;
  --ui-icon-ink: #33495f;
  --ui-k-action-ink: #3d55ba;
  --ui-k-action-soft: #eef1ff;
  --ui-k-action-line: #d8def8;
  --ui-k-unfinished-ink: #586b7e;
  --ui-k-unfinished-soft: #eef2f7;
  --ui-k-unfinished-line: #dce5ee;
  --ui-eyebrow: #4f6c88;
  --ui-ornament: #6ca9df;
  --ui-group-bg: rgba(255, 255, 255, 0.55);
  --ui-evidence-bg: #f1f7fd;
  --ui-empty-wash: rgba(7, 105, 235, 0.045);
  position: relative;
  width: 100%;
  height: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  background-color: var(--ui-canvas-base);
  background-image: var(--ui-canvas-image);
  background-repeat: no-repeat;
  color: var(--ui-text);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-size: 14px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
body[data-ds-dark-theme] .ui-page {
  color-scheme: dark;
  /* C · 蓝黑夜航（深色模式） */
  --ui-canvas-base: #0e1620;
  --ui-canvas-image:
    radial-gradient(760px 560px at 4% -14%, var(--ui-glow-1) 0%, transparent 62%),
    radial-gradient(680px 500px at 98% 108%, var(--ui-glow-2) 0%, transparent 64%),
    linear-gradient(140deg, #0c141d 0%, #0f1822 55%, #0c151e 100%);
  --ui-glow-1: rgba(43, 105, 174, 0.20);
  --ui-glow-2: rgba(30, 136, 123, 0.14);
  --ui-text: #edf3fa;
  --ui-text-soft: #a8b9ca;
  --ui-muted: #8498ae;
  --ui-line: #253545;
  --ui-line-soft: #1c2a38;
  --ui-line-strong: #34495d;
  --ui-surface: #17222e;
  --ui-surface-raised: #1c2a38;
  --ui-surface-soft: #121c27;
  --ui-input-bg: #141f2b;
  --ui-tab-track: #192633;
  --ui-switch-knob: #223447;
  --ui-bar-bg: rgba(12, 20, 29, 0.90);
  --ui-hover: rgba(108, 176, 255, 0.08);
  --ui-active: rgba(108, 176, 255, 0.14);
  --ui-selection: rgba(97, 176, 255, 0.28);
  --ui-blue: #61b0ff;
  --ui-blue-strong: #7cc0ff;
  --ui-blue-ink: #8ac9ff;
  --ui-blue-soft: rgba(65, 142, 235, 0.17);
  --ui-blue-line: rgba(108, 176, 255, 0.36);
  --ui-blue-wash: rgba(97, 176, 255, 0.08);
  --ui-green: #38d0bb;
  --ui-green-strong: #55dac8;
  --ui-green-ink: #6ce0cf;
  --ui-green-soft: rgba(43, 181, 164, 0.14);
  --ui-green-line: rgba(70, 200, 181, 0.30);
  --ui-primary: #2bb5a4;
  --ui-primary-hover: #3ac4b3;
  --ui-primary-ink: #04201d;
  --ui-primary-shadow: 0 6px 18px rgba(43, 181, 164, 0.20);
  --ui-primary-shadow-hover: 0 8px 18px -8px rgba(43, 181, 164, 0.34);
  --ui-coral: #ff786c;
  --ui-priority-bg: #ff766a;
  --ui-priority-ink: #280906;
  --ui-coral-ink: #ffa198;
  --ui-coral-soft: rgba(255, 120, 108, 0.13);
  --ui-coral-line: rgba(255, 120, 108, 0.40);
  --ui-coral-shadow: rgba(255, 100, 85, 0.22);
  --ui-high-bg: linear-gradient(100deg, rgba(255, 120, 108, 0.105) 0%, rgba(23, 34, 46, 0.92) 58%);
  --ui-high-line: rgba(255, 120, 108, 0.40);
  --ui-high-shadow: 0 10px 24px rgba(0, 0, 0, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.025);
  --ui-card-bg: rgba(23, 34, 46, 0.91);
  --ui-card-line: #263747;
  --ui-card-shadow: 0 10px 24px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.025);
  --ui-card-shadow-hover: 0 12px 26px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.04);
  --ui-card-shadow-sm: 0 6px 16px rgba(0, 0, 0, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.02);
  --ui-shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.22);
  --ui-shadow-knob: 0 2px 7px rgba(0, 0, 0, 0.30);
  --ui-shadow-rescan: 0 6px 16px rgba(0, 0, 0, 0.20);
  --ui-toast-shadow: 0 16px 40px -16px rgba(0, 0, 0, 0.60), 0 2px 8px rgba(0, 0, 0, 0.28);
  --ui-next-bg: rgba(98, 151, 204, 0.14);
  --ui-next-line: rgba(123, 172, 219, 0.22);
  --ui-next-ink: #a8c4de;
  --ui-icon-bg: #192532;
  --ui-icon-line: #2c3f51;
  --ui-icon-ink: #b6c8da;
  --ui-k-action-ink: #a8b9ff;
  --ui-k-action-soft: rgba(109, 129, 232, 0.13);
  --ui-k-action-line: rgba(128, 146, 240, 0.24);
  --ui-k-unfinished-ink: #a7b8c9;
  --ui-k-unfinished-soft: rgba(138, 158, 177, 0.13);
  --ui-k-unfinished-line: rgba(150, 171, 192, 0.22);
  --ui-eyebrow: #8bb0d2;
  --ui-ornament: #4d89c8;
  --ui-group-bg: rgba(17, 27, 38, 0.62);
  --ui-evidence-bg: rgba(98, 151, 204, 0.10);
  --ui-empty-wash: rgba(97, 176, 255, 0.06);
}
.ui-page,
.ui-page *,
.ui-page *::before,
.ui-page *::after,
.ui-badge { box-sizing: border-box; }
.ui-page button {
  font-family: inherit;
  -webkit-tap-highlight-color: transparent;
}
.ui-page button:focus-visible {
  outline: 2px solid var(--ui-blue);
  outline-offset: 2px;
}
.ui-page button:focus:not(:focus-visible) { outline: none; }
.ui-page ::selection { background: var(--ui-selection); }

/* 版面 */
.ui-shell {
  width: 100%;
  max-width: 1080px;
  margin: 0 auto;
  padding: 18px max(18px, 4%) 48px;
  container-type: inline-size;
  container-name: ui-inbox;
}
.ui-content { min-height: 200px; }

/* Hero */
.ui-hero {
  position: relative;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px 20px;
  padding: 2px 2px 12px;
}
.ui-hero-copy { position: relative; z-index: 1; flex: 1 1 420px; min-width: 0; }
.ui-hero-side { position: relative; z-index: 1; flex: 0 0 auto; display: flex; flex-direction: column; align-items: flex-end; gap: 10px; }
.ui-hero-art {
  position: absolute;
  right: -4px;
  bottom: -14px;
  width: 200px;
  height: 130px;
  color: var(--ui-ornament);
  opacity: 0.36;
  pointer-events: none;
  z-index: 0;
}
.ui-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.18em;
  line-height: 1.6;
  color: var(--ui-muted);
  text-transform: uppercase;
}
.ui-eyebrow::before {
  content: "";
  display: inline-block;
  flex: none;
  width: 24px;
  height: 1px;
  background: var(--ui-blue);
  opacity: 0.85;
}
.ui-hero-title {
  margin: 6px 0 0;
  font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", "STSong", "SimSun", "Iowan Old Style", Georgia, "Times New Roman", serif;
  font-size: 30px;
  font-size: clamp(21px, 3.5cqw, 30px);
  font-weight: 700;
  line-height: 1.24;
  letter-spacing: 0.012em;
  color: var(--ui-text);
  text-wrap: balance;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.ui-hero-sub {
  margin: 4px 0 0;
  max-width: 34em;
  font-size: 13px;
  line-height: 1.65;
  color: var(--ui-text-soft);
  overflow-wrap: anywhere;
}
.ui-hero-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  margin-top: 10px;
}
.ui-source-summary {
  font-size: 12px;
  line-height: 1.7;
  font-weight: 600;
  color: var(--ui-text-soft);
  white-space: nowrap;
}
.ui-scan-meta {
  font-size: 12px;
  line-height: 1.7;
  color: var(--ui-muted);
  overflow-wrap: anywhere;
}
.ui-rescan {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--ui-line-strong);
  background: var(--ui-surface);
  color: var(--ui-text);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: 0.01em;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: var(--ui-shadow-rescan);
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.16s ease, box-shadow 0.16s ease;
}
.ui-rescan:hover:not(:disabled) {
  background-color: var(--ui-blue-soft);
  border-color: var(--ui-blue-line);
}
.ui-rescan:active:not(:disabled) {
  transform: translateY(1px);
  background-color: var(--ui-active);
}
.ui-rescan:disabled { cursor: default; opacity: 0.72; box-shadow: none; }
.ui-rescan svg { flex: none; }

/* spinner / 进度 */
.ui-spinner {
  display: inline-block;
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 1.7px solid var(--ui-line-strong);
  border-top-color: var(--ui-blue);
  animation: ui-spin 0.85s linear infinite;
  vertical-align: -0.15em;
}
@keyframes ui-spin { to { transform: rotate(360deg); } }
@keyframes ui-shimmer {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(300%); }
}
.ui-scanstrip {
  margin: 2px 0 16px;
  padding: 10px 14px 11px;
  border-radius: 12px;
  background: var(--ui-surface);
  border: 1px solid var(--ui-line-soft);
}
.ui-scanstrip-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 12px;
  margin-bottom: 7px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--ui-text-soft);
}
.ui-scanstrip-pct { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ui-blue-ink); }
.ui-progress {
  position: relative;
  height: 4px;
  border-radius: 999px;
  background: var(--ui-hover);
  overflow: hidden;
}
.ui-progress-fill {
  display: block;
  height: 100%;
  min-width: 4px;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--ui-blue), var(--ui-green));
  transition: width 0.35s ease;
}
.ui-progress.is-indeterminate .ui-progress-fill {
  position: absolute;
  left: 0;
  top: 0;
  width: 36%;
  min-width: 36%;
  animation: ui-shimmer 1.5s ease-in-out infinite;
}

/* 提示条 */
.ui-banner {
  margin: 0 0 14px;
  border-radius: 14px;
  border: 1px solid var(--ui-line-soft);
  background: var(--ui-surface);
  color: var(--ui-text-soft);
  font-size: 12.5px;
  line-height: 1.65;
}
.ui-banner--warn {
  border-color: var(--ui-blue-line);
  background-image: linear-gradient(180deg, var(--ui-blue-soft), transparent 88%);
}
.ui-banner--quiet { border-style: dashed; }
.ui-banner-row {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 10px 12px 10px 14px;
}
.ui-banner-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-top: 1px;
  color: var(--ui-blue-ink);
}
.ui-banner-icon--quiet { color: var(--ui-muted); }
.ui-banner-body { flex: 1 1 220px; min-width: 0; }
.ui-banner-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.65;
  color: var(--ui-text);
  overflow-wrap: anywhere;
}
.ui-banner-sub {
  margin: 2px 0 0;
  color: var(--ui-muted);
  overflow-wrap: anywhere;
}
.ui-banner-actions {
  flex: none;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.ui-banner-toggle { min-height: 36px; padding-left: 10px; padding-right: 10px; }
.ui-banner-details {
  margin: 0 14px 12px 46px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--ui-hover);
  max-height: 220px;
  overflow: auto;
}
.ui-failure-item { margin: 0; padding: 7px 0; border-top: 1px dashed var(--ui-line); }
.ui-failure-item:first-child { border-top: 0; padding-top: 0; }
.ui-failure-item:last-child { padding-bottom: 0; }
.ui-failure-title { font-weight: 600; color: var(--ui-text); overflow-wrap: anywhere; }
.ui-failure-msg { color: var(--ui-text-soft); overflow-wrap: anywhere; white-space: pre-wrap; }
.ui-linkbtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ui-blue-ink);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.ui-linkbtn:hover { background: var(--ui-hover); color: var(--ui-text); }

/* 按钮 */
.ui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 40px;
  padding: 0 16px;
  border-radius: 10px;
  border: 1px solid transparent;
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: 0.01em;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  text-decoration: none;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.16s ease, box-shadow 0.16s ease, opacity 0.16s ease;
}
.ui-btn svg { flex: none; }
.ui-btn:disabled { cursor: default; opacity: 0.5; }
.ui-btn--primary {
  background-color: var(--ui-primary);
  color: var(--ui-primary-ink);
  border-color: transparent;
  box-shadow: var(--ui-primary-shadow);
}
.ui-btn--primary:hover:not(:disabled) {
  background-color: var(--ui-primary-hover);
  box-shadow: var(--ui-primary-shadow-hover);
}
.ui-btn--primary:active:not(:disabled) { transform: translateY(1px); box-shadow: var(--ui-shadow-xs); }
.ui-btn--secondary {
  background-color: transparent;
  color: var(--ui-text);
  border-color: var(--ui-line-strong);
}
.ui-btn--secondary:hover:not(:disabled) {
  background-color: var(--ui-hover);
  border-color: var(--ui-blue-line);
}
.ui-btn--secondary:active:not(:disabled) { background-color: var(--ui-active); }
.ui-btn--text {
  padding: 0 10px;
  background-color: transparent;
  border-color: transparent;
  color: var(--ui-muted);
  font-size: 12.5px;
  font-weight: 500;
}
.ui-btn--text:hover:not(:disabled) {
  color: var(--ui-text);
  background-color: var(--ui-hover);
}
.ui-btn--text:active:not(:disabled) { background-color: var(--ui-active); }
.ui-btn--soft {
  background-color: transparent;
  color: var(--ui-text-soft);
  border-color: var(--ui-line);
  font-weight: 500;
}
.ui-btn--soft:hover:not(:disabled) {
  color: var(--ui-text);
  background-color: var(--ui-hover);
  border-color: var(--ui-blue-line);
}
.ui-btn--soft:active:not(:disabled) { background-color: var(--ui-active); }
.ui-btn--sm { min-height: 36px; padding: 0 11px; border-radius: 9px; font-size: 12px; gap: 5px; }
.ui-btn--lg { min-height: 44px; padding: 0 20px; border-radius: 12px; font-size: 14px; gap: 8px; }

/* 页签 */
.ui-tabbar {
  position: sticky;
  top: 0;
  z-index: 6;
  margin: 0 0 18px;
  padding: 2px 4px 0;
  background: var(--ui-bar-bg);
  border-bottom: 1px solid var(--ui-line-soft);
  -webkit-backdrop-filter: blur(12px) saturate(1.15);
  backdrop-filter: blur(12px) saturate(1.15);
}
.ui-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 4px; }
.ui-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 6px 12px 8px;
  border: 0;
  border-radius: 10px 10px 0 0;
  background: transparent;
  color: var(--ui-muted);
  font-size: 13.5px;
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.16s ease, background-color 0.16s ease;
}
.ui-tab:hover { color: var(--ui-text); background: var(--ui-hover); }
.ui-tab[aria-selected="true"] { color: var(--ui-text); font-weight: 600; }
.ui-tab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 2px;
  height: 2px;
  border-radius: 999px;
  background: var(--ui-blue);
}
.ui-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 21px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--ui-line);
  background: var(--ui-surface);
  color: var(--ui-text-soft);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.ui-tab[aria-selected="true"] .ui-tab-count {
  background: var(--ui-blue-soft);
  border-color: var(--ui-blue-line);
  color: var(--ui-blue-ink);
}

/* 会话分组 */
.ui-groups {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  row-gap: 24px;
  align-items: start;
}
.ui-group { min-width: 0; }
.ui-group + .ui-group {
  padding-top: 22px;
  border-top: 1px dashed var(--ui-line);
}
.ui-group-head { margin-bottom: 12px; }
.ui-group-titlerow { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 2px 10px; }
.ui-group-title {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.005em;
  color: var(--ui-text);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.ui-openlink {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 34px;
  margin: -4px -6px -4px 0;
  padding: 4px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ui-muted);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.16s ease, background-color 0.16s ease, border-color 0.16s ease;
}
.ui-openlink:hover:not(:disabled) {
  color: var(--ui-text);
  background: var(--ui-hover);
  border-color: var(--ui-line-soft);
}
.ui-openlink:disabled { opacity: 0.5; cursor: default; }
.ui-openlink-arrow { font-size: 12px; line-height: 1; transform: translateY(-1px); }
.ui-group-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-muted);
}
.ui-group-meta > * + *::before {
  content: "·";
  margin-right: 8px;
  color: var(--ui-muted);
  font-weight: 400;
}
.ui-project {
  display: inline-block;
  max-width: 260px;
  padding: 0 7px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  border-radius: 6px;
  background: var(--ui-hover);
  color: var(--ui-text-soft);
  font-size: 11.5px;
  line-height: 1.65;
}
.ui-group-count { font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ui-blue-ink); }
.ui-group[data-tab="doing"] .ui-group-count { color: var(--ui-green-ink); }
.ui-group[data-tab="ended"] .ui-group-count { color: var(--ui-text-soft); }
.ui-overview {
  margin: 10px 0 0;
  padding: 1px 0 1px 12px;
  border-left: 2px solid var(--ui-blue-line);
}
.ui-overview-label {
  display: block;
  margin-bottom: 1px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  line-height: 1.6;
  color: var(--ui-muted);
}
.ui-overview-text {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.72;
  color: var(--ui-text-soft);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ui-group-more { margin: 8px 2px 0; font-size: 12px; color: var(--ui-muted); }

/* 待办卡片 */
.ui-cards { display: flex; flex-direction: column; gap: 10px; }
.ui-card {
  position: relative;
  min-width: 0;
  padding: 16px 18px 14px;
  border-radius: 16px;
  border: 1px solid var(--ui-line);
  background: var(--ui-surface);
  box-shadow: var(--ui-card-shadow);
  transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
}
@media (hover: hover) {
  .ui-card:hover {
    transform: translateY(-1px);
    border-color: var(--ui-blue-line);
    box-shadow: var(--ui-card-shadow-hover);
  }
}
.ui-card-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ui-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--ui-line, var(--ui-line));
  background: var(--ui-soft, var(--ui-hover));
  color: var(--ui-ink, var(--ui-text-soft));
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.ui-pill-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--ui-dotc, currentColor); }
.ui-pill--priority { padding: 3px 8px; border-style: dashed; letter-spacing: 0.08em; }
.ui-pill--priority::before {
  content: "";
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 1px;
  background: currentColor;
  transform: rotate(45deg);
}
.ui-tone-blue { --ui-ink: var(--ui-blue-ink); --ui-soft: var(--ui-blue-soft); --ui-line: var(--ui-blue-line); --ui-dotc: var(--ui-blue); }
.ui-tone-green { --ui-ink: var(--ui-green-ink); --ui-soft: var(--ui-green-soft); --ui-line: var(--ui-green-line); --ui-dotc: var(--ui-green); }
.ui-tone-action { --ui-ink: var(--ui-k-action-ink); --ui-soft: var(--ui-k-action-soft); --ui-line: var(--ui-k-action-line); --ui-dotc: var(--ui-k-action-ink); }
.ui-tone-slate { --ui-ink: var(--ui-k-unfinished-ink); --ui-soft: var(--ui-k-unfinished-soft); --ui-line: var(--ui-k-unfinished-line); --ui-dotc: var(--ui-muted); }
.ui-tone-neutral {
  --ui-ink: var(--ui-text-soft);
  --ui-soft: var(--ui-surface-soft);
  --ui-line: var(--ui-line);
  --ui-dotc: var(--ui-muted);
}
.ui-card-title {
  margin: 9px 0 0;
  font-size: 17px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.006em;
  color: var(--ui-text);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.ui-card-detail {
  margin: 5px 0 0;
  font-size: 13px;
  line-height: 1.72;
  color: var(--ui-text-soft);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ui-evidence {
  margin: 11px 0 0;
  padding: 8px 12px 9px 12px;
  border-left: 2px solid var(--ui-blue-line);
  border-radius: 3px 10px 10px 3px;
  background: var(--ui-evidence-bg);
}
.ui-evidence-text {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.75;
  color: var(--ui-text-soft);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ui-evidence-label {
  margin-right: 2px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--ui-blue-ink);
  white-space: nowrap;
}
.ui-next {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-top: 11px;
  font-size: 12.5px;
  line-height: 1.65;
}
.ui-next-kicker {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 6px;
  border: 1px solid var(--ui-next-line);
  background: var(--ui-next-bg);
  color: var(--ui-next-ink);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.05em;
  line-height: 1.6;
  white-space: nowrap;
}
.ui-next-text {
  flex: 1 1 180px;
  min-width: 0;
  padding-top: 1px;
  color: var(--ui-text);
  font-weight: 500;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ui-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  margin-top: 13px;
  padding-top: 12px;
  border-top: 1px dashed var(--ui-line-soft);
}
.ui-card-actions .ui-btn--text { margin-left: auto; }

/* 已结束卡片 */
.ui-card--ended {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 13px 16px;
  border-radius: 14px;
  background: var(--ui-surface-soft);
  border-color: var(--ui-line-soft);
  box-shadow: none;
}
@media (hover: hover) {
  .ui-card--ended:hover {
    transform: none;
    border-color: var(--ui-line);
    box-shadow: var(--ui-shadow-xs);
  }
}
.ui-ended-main { flex: 1 1 240px; min-width: 0; }
.ui-ended-actions { flex: none; align-self: center; }
.ui-pill--status { font-size: 11px; padding: 2px 8px; }
.ui-card-title--ended {
  margin-top: 7px;
  font-size: 14.5px;
  font-weight: 500;
  line-height: 1.6;
  color: var(--ui-text);
}
.ui-card-detail--ended {
  margin-top: 3px;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--ui-muted);
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* 空状态 */
.ui-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 46px 22px;
  border: 1px dashed var(--ui-line);
  border-radius: 22px;
  background-image: linear-gradient(180deg, var(--ui-empty-wash), transparent 78%);
}
.ui-empty-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 60px;
  height: 60px;
  border-radius: 50%;
  color: var(--ui-ink, var(--ui-blue-ink));
  background: var(--ui-soft, var(--ui-blue-soft));
  border: 1px solid var(--ui-line, var(--ui-blue-line));
  box-shadow: 0 0 0 6px var(--ui-blue-wash);
}
.ui-empty-mark svg { display: block; }
.ui-empty-title {
  margin: 16px 0 0;
  font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", "STSong", "SimSun", Georgia, serif;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.4;
  letter-spacing: 0.01em;
  color: var(--ui-text);
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.ui-empty-body {
  margin: 8px 0 0;
  max-width: 30em;
  font-size: 13px;
  line-height: 1.8;
  color: var(--ui-text-soft);
  overflow-wrap: anywhere;
}
.ui-empty-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 18px;
}
.ui-empty-hint {
  margin: 12px 0 0;
  max-width: 32em;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--ui-muted);
  overflow-wrap: anywhere;
}
.ui-firstscan,
.ui-pending {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 46px 22px 48px;
  border: 1px dashed var(--ui-line);
  border-radius: 22px;
  background-image: linear-gradient(180deg, var(--ui-empty-wash), transparent 78%);
}
.ui-firstscan-art {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 96px;
  height: 96px;
  margin-bottom: 6px;
}
.ui-ring { position: absolute; border-radius: 50%; pointer-events: none; }
.ui-ring--outer { inset: 0; border: 1.5px dashed var(--ui-blue-line); animation: ui-spin 14s linear infinite; }
.ui-ring--mid { inset: 12px; border: 1px solid var(--ui-blue-line); border-top-color: var(--ui-blue); animation: ui-spin 2.6s linear infinite; }
.ui-ring--inner {
  inset: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ui-blue-ink);
  background: var(--ui-blue-soft);
  border: 1px solid var(--ui-blue-line);
}
.ui-firstscan-title {
  margin: 14px 0 0;
  font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", "STSong", "SimSun", Georgia, serif;
  font-size: 19px;
  font-weight: 700;
  line-height: 1.5;
  color: var(--ui-text);
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.ui-firstscan-body {
  margin: 8px 0 0;
  max-width: 28em;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--ui-text-soft);
}
.ui-pending {
  flex-direction: row;
  text-align: left;
  gap: 12px;
  padding: 30px 20px;
}
.ui-pending-copy { min-width: 0; }
.ui-pending-title { margin: 0; font-size: 13.5px; font-weight: 600; line-height: 1.5; color: var(--ui-text); }
.ui-pending-sub { margin: 3px 0 0; font-size: 12.5px; line-height: 1.7; color: var(--ui-text-soft); overflow-wrap: anywhere; }
.ui-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 220px;
  padding: 40px 16px;
  font-size: 13px;
  color: var(--ui-muted);
}

/* 可消失提示 */
.ui-toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  z-index: 80;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: max-content;
  max-width: min(540px, calc(100vw - 32px));
  padding: 11px 10px 11px 14px;
  border-radius: 14px;
  border: 1px solid var(--ui-line);
  background: var(--ui-surface-raised);
  color: var(--ui-text);
  font-size: 13px;
  line-height: 1.6;
  box-shadow: var(--ui-toast-shadow);
  animation: ui-toast-in 0.22s ease-out;
}
@keyframes ui-toast-in {
  from { opacity: 0; transform: translate(-50%, 8px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}
.ui-toast-icon { flex: none; display: inline-flex; margin-top: 2px; color: var(--ui-blue-ink); }
.ui-toast-text { min-width: 0; overflow-wrap: anywhere; }
.ui-toast-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  margin: -3px 0 -3px 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ui-muted);
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.ui-toast-close:hover {
  background: var(--ui-hover);
  color: var(--ui-text);
}

/* 侧边栏徽标（不在 .ui-page 内） */
.ui-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background-color: #0769eb;
  color: #ffffff;
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
}
body[data-ds-dark-theme] .ui-badge { background-color: #3b99ff; color: #04121f; }

/* 宽主面板：按对话保持单列分组卡片。
   双列网格会让同排较短的分组下方留下大块空白；分组顺序也应按单列从上到下阅读。 */
@container ui-inbox (min-width: 820px) {
  .ui-group {
    padding: 16px 16px 14px;
    border: 1px solid var(--ui-line-soft);
    border-radius: 20px;
    background: var(--ui-group-bg);
  }
  .ui-group + .ui-group {
    padding-top: 16px;
    border-top: 1px solid var(--ui-line-soft);
  }
}

/* 窄容器（例如停靠在右侧的侧栏面板） */
@container ui-inbox (max-width: 760px) {
  .ui-hero-art { display: none; }
  .ui-hero { gap: 10px 16px; }
}
@container ui-inbox (max-width: 560px) {
  .ui-hero { flex-direction: column; align-items: stretch; gap: 14px; padding-bottom: 18px; }
  .ui-hero-copy { flex-basis: auto; }
  .ui-hero-side { align-items: flex-start; }
  .ui-hero-sub { font-size: 13.5px; }
  .ui-hero-meta { gap: 8px 12px; margin-top: 16px; }
  .ui-card { padding: 14px 14px 12px; border-radius: 14px; }
  .ui-card-title { font-size: 16.5px; }
  .ui-card--ended { padding: 12px 13px; }
  .ui-group-title { font-size: 15.5px; }
  .ui-empty, .ui-firstscan { padding: 36px 16px 38px; border-radius: 18px; }
  .ui-tab { padding-left: 9px; padding-right: 9px; }
  .ui-tab[aria-selected="true"]::after { left: 9px; right: 9px; }
  .ui-banner-row { padding: 10px 10px 10px 12px; }
  .ui-banner-details { margin-left: 12px; margin-right: 12px; }
}
@container ui-inbox (max-width: 400px) {
  .ui-eyebrow { gap: 8px; font-size: 10.5px; letter-spacing: 0.12em; }
  .ui-eyebrow::before { width: 16px; }
  .ui-hero-sub { font-size: 13px; }
  .ui-stat { padding: 4px 10px; }
  .ui-tab { gap: 6px; font-size: 13px; }
  .ui-project { max-width: 180px; }
  .ui-card-actions .ui-btn { padding-left: 13px; padding-right: 13px; }
  .ui-card-actions .ui-btn--text { padding-left: 8px; padding-right: 8px; }
  .ui-empty-title { font-size: 18.5px; }
  .ui-firstscan-title { font-size: 17.5px; }
}

/* 不支持容器查询时的保守兜底 */
@media (max-width: 720px) {
  .ui-hero-art { display: none; }
}
@supports not (container-type: inline-size) {
  @media (max-width: 760px) {
    .ui-hero { flex-direction: column; align-items: stretch; }
    .ui-hero-side { align-items: flex-start; }
    .ui-card { padding: 14px 14px 12px; }
    .ui-card-title { font-size: 16.5px; }
  }
}

/* 紧凑收件箱：导航、筛选与可展开行 */
.ui-tabbar { margin: 0 0 10px; padding-top: 0; }
.ui-tabbar-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 2px 10px; }
.ui-tab { min-height: 40px; padding: 5px 12px 7px; }
.ui-tab[aria-selected="true"]::after { bottom: 1px; }
.ui-viewswitch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin: 0 0 4px auto;
  padding: 2px;
  border: 1px solid var(--ui-line-soft);
  border-radius: 9px;
  background: var(--ui-hover);
}
.ui-viewswitch-btn {
  min-height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ui-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}
.ui-viewswitch-btn:hover { color: var(--ui-text); }
.ui-viewswitch-btn[aria-pressed="true"] {
  background: var(--ui-surface);
  color: var(--ui-text);
  font-weight: 600;
  box-shadow: var(--ui-shadow-knob);
}
.ui-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px 8px;
  margin: 0 0 7px;
}
.ui-searchbox {
  flex: 1 1 200px;
  display: flex;
  align-items: center;
  min-width: 170px;
  max-width: 280px;
  height: 34px;
  border: 1px solid var(--ui-line);
  border-radius: 10px;
  background: var(--ui-surface);
  color: var(--ui-muted);
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.ui-searchbox:focus-within {
  border-color: var(--ui-blue-line);
  box-shadow: 0 0 0 2px var(--ui-blue-soft);
}
.ui-search-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; padding-left: 10px; }
.ui-search-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  padding: 0 7px;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--ui-text);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.4;
}
.ui-search-input::placeholder { color: var(--ui-muted); opacity: 0.82; }
.ui-search-input::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; }
.ui-search-clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  margin-right: 3px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ui-muted);
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
}
.ui-search-clear:hover { color: var(--ui-text); background: var(--ui-hover); }
.ui-filterchips { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: center; gap: 3px 4px; min-width: 0; }
.ui-filterchip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--ui-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease;
}
.ui-toolbar > .ui-filterchip { flex: none; border-color: var(--ui-line-soft); }
.ui-filterchip:hover {
  color: var(--ui-text);
  background: var(--ui-hover);
}
.ui-filterchip[aria-pressed="true"] {
  color: var(--ui-blue-ink);
  background: var(--ui-blue-soft);
  border-color: var(--ui-blue-line);
  font-weight: 600;
}
.ui-toolbar > .ui-filterchip[aria-pressed="true"] { border-color: var(--ui-blue-line); }
.ui-resultbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 3px 10px;
  margin: 0 2px 8px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}
.ui-minilink {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ui-blue-ink);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.ui-minilink:hover { color: var(--ui-text); }

/* 紧凑事项行 */
.ui-list { display: flex; flex-direction: column; gap: 6px; }
.ui-row {
  min-width: 0;
  border: 1px solid var(--ui-line);
  border-radius: 13px;
  background: var(--ui-surface);
  box-shadow: var(--ui-card-shadow-sm);
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
@media (hover: hover) {
  .ui-row:hover {
    border-color: var(--ui-blue-line);
    box-shadow: var(--ui-card-shadow-hover);
  }
}
.ui-row.is-open { border-color: var(--ui-blue-line); }
.ui-row-main { display: flex; align-items: center; gap: 9px; padding: 8px 10px 8px 12px; }
.ui-row-copy { flex: 1 1 160px; min-width: 0; }
.ui-row-head { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 5px; line-height: 1.2; }
.ui-kind {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--ui-line, var(--ui-line));
  border-radius: 999px;
  background: var(--ui-soft, var(--ui-hover));
  color: var(--ui-ink, var(--ui-text-soft));
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: 0.015em;
  white-space: nowrap;
}
.ui-kind::before {
  content: "";
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ui-dotc, currentColor);
}
.ui-kind--priority {
  border-style: dashed;
  letter-spacing: 0.07em;
}
.ui-kind--priority::before { border-radius: 1px; transform: rotate(45deg); }
.ui-session-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 190px;
  padding: 2px 5px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ui-muted);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
}
.ui-session-chip:hover { color: var(--ui-text); background: var(--ui-hover); }
.ui-session-chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 165px; }
.ui-session-chip-arrow { flex: none; font-size: 11px; line-height: 1; transform: translateY(-1px); }
.ui-row-title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin: 2px 0 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.45;
  letter-spacing: 0.003em;
  color: var(--ui-text);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.ui-row-priority-reason {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 6px;
  margin: 3px 0 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--ui-text-soft);
  overflow-wrap: anywhere;
}
.ui-priority-reason-label {
  flex: none;
  font-weight: 700;
  color: var(--ui-coral-ink);
  white-space: nowrap;
}
.ui-row-next {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  margin: 2px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ui-text-soft);
}
.ui-next-kicker {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border: 1px solid var(--ui-next-line);
  border-radius: 5px;
  background: var(--ui-next-bg);
  color: var(--ui-next-ink);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.55;
  letter-spacing: 0.03em;
}
.ui-row-next-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ui-row-actions { flex: none; display: flex; align-items: center; gap: 2px; }
.ui-btn--xs {
  min-height: 30px;
  padding: 0 9px;
  gap: 4px;
  border-radius: 8px;
  font-size: 12px;
}
.ui-row-actions .ui-iconbtn {
  width: 30px;
  min-height: 30px;
  padding: 0;
  border-radius: 8px;
}
.ui-row-actions .ui-btn--primary.ui-btn--xs { padding: 0 9px 0 10px; }
.ui-row-actions .ui-btn--text.ui-iconbtn { color: var(--ui-muted); }
.ui-row-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-height: 30px;
  padding: 0 5px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ui-muted);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.ui-row-toggle:hover { color: var(--ui-text); background: var(--ui-hover); }
.ui-row-toggle svg { transition: transform 0.16s ease; }
.ui-row-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
.ui-row-more {
  margin: 0 12px;
  padding: 7px 0 9px;
  border-top: 1px dashed var(--ui-line);
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--ui-text-soft);
}
.ui-row-detail { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.ui-row-more-next { margin: 5px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ui-text-soft); }
.ui-row-more-next-label { display: inline-block; margin-right: 4px; color: var(--ui-next-ink); font-size: 11px; font-weight: 600; }
.ui-row-more .ui-evidence { margin: 6px 0 0; padding: 7px 10px; border-radius: 9px; }
.ui-row-detail--ended {
  display: block;
  margin: 2px 0 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--ui-muted);
}
.ui-row--ended { background: var(--ui-surface-soft); }
.ui-row--ended .ui-row-main { align-items: center; padding-top: 7px; padding-bottom: 7px; }
.ui-row-title--ended { display: block; margin-top: 1px; font-size: 13px; font-weight: 500; color: var(--ui-text-soft); }

/* 会话折叠与大画面压缩 */
.ui-group-head { margin-bottom: 9px; }
.ui-group-titlerow { align-items: center; gap: 2px 8px; }
.ui-group-collapse {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 25px;
  height: 25px;
  margin-left: -4px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ui-muted);
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.ui-group-collapse:hover { color: var(--ui-text); background: var(--ui-hover); }
.ui-group-collapse svg { transition: transform 0.16s ease; }
.ui-group-collapse[aria-expanded="false"] svg { transform: rotate(-90deg); }
.ui-overview { margin: 7px 0 0; }
.ui-overview-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  line-height: 1.6;
}
.ui-group.is-collapsed .ui-group-head { margin-bottom: 0; }
.ui-group.is-collapsed .ui-overview { display: none; }
.ui-cards { gap: 6px; }
.ui-groups .ui-toggle-text { display: none; }

@container ui-inbox (max-width: 600px) {
  .ui-row-main { align-items: flex-start; flex-wrap: wrap; }
  .ui-row-copy { flex-basis: 140px; }
  .ui-row-actions { margin-left: auto; }
  .ui-toggle-text { display: none; }
  .ui-searchbox { max-width: none; flex-basis: 100%; }
  .ui-filterchips { flex-basis: 100%; }
  .ui-tabbar { margin-bottom: 8px; }
  .ui-toolbar { gap: 5px 6px; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-page *,
  .ui-page *::before,
  .ui-page *::after {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
  .ui-card:hover { transform: none; }
  .ui-btn:active:not(:disabled),
  .ui-rescan:active:not(:disabled) { transform: none; }
  .ui-progress.is-indeterminate .ui-progress-fill { width: 35%; min-width: 35%; left: 0; transform: none; opacity: 0.7; }
  .ui-ring--outer { border-style: solid; opacity: 0.55; }
}

/* ===== v0.3 主题补充：重要标记、图标按钮与无衬线标题 ===== */
.ui-row { position: relative; overflow: hidden; }
.ui-rescan svg { color: var(--ui-blue-strong); }
.ui-kind--priority {
  padding: 2px 7px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: var(--ui-priority-bg);
  color: var(--ui-priority-ink);
  letter-spacing: 0.06em;
  box-shadow: 0 2px 7px var(--ui-coral-shadow);
}
.ui-kind--priority::before {
  border-radius: 1px;
  transform: rotate(45deg);
  background: currentColor;
}
.ui-row[data-priority="high"] {
  background: var(--ui-high-bg);
  border-color: var(--ui-high-line);
  box-shadow: var(--ui-high-shadow);
}
.ui-row[data-priority="high"]::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
  background: var(--ui-coral);
  pointer-events: none;
}
.ui-row[data-priority="high"] .ui-row-main { padding-left: 15px; }
@media (hover: hover) {
  .ui-row[data-priority="high"]:hover {
    border-color: var(--ui-high-line);
    box-shadow: var(--ui-high-shadow);
  }
}
.ui-row[data-priority="high"].is-open { border-color: var(--ui-high-line); }

.ui-viewswitch { border-color: transparent; background: var(--ui-tab-track); }
.ui-row-actions .ui-btn--secondary.ui-iconbtn {
  background-color: var(--ui-icon-bg);
  border: 1px solid var(--ui-icon-line);
  color: var(--ui-green-ink);
}
.ui-row-actions .ui-btn--secondary.ui-iconbtn:hover:not(:disabled) {
  border-color: var(--ui-green-line);
  background-color: var(--ui-green-soft);
}
.ui-row-actions .ui-btn--text.ui-iconbtn {
  background-color: var(--ui-icon-bg);
  border: 1px solid var(--ui-icon-line);
  color: var(--ui-icon-ink);
}
.ui-row-actions .ui-btn--text.ui-iconbtn:hover:not(:disabled) {
  color: var(--ui-text);
  background-color: var(--ui-hover);
  border-color: var(--ui-blue-line);
}
.ui-hero-title,
.ui-empty-title,
.ui-firstscan-title { font-family: var(--ui-font); letter-spacing: -0.015em; }
.ui-hero-title { letter-spacing: -0.02em; }

/* 自动整理频率与用量提示 */
.ui-auto-pick {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 0 6px 0 11px;
  border: 1px solid var(--ui-line);
  border-radius: 999px;
  background: var(--ui-card-bg);
  color: var(--ui-text-soft);
  font-size: 11.5px;
  line-height: 1.2;
  white-space: nowrap;
}
.ui-auto-label { opacity: 0.92; }
.ui-auto-select {
  min-height: 26px;
  padding: 0 2px;
  border: 0;
  border-radius: 6px;
  outline: none;
  background: transparent;
  color: var(--ui-text);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ui-auto-select:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; }
.ui-auto-select option { background: var(--ui-surface); color: var(--ui-text); }
.ui-scan-usage { white-space: nowrap; }
.ui-auto-warning {
  max-width: 264px;
  min-height: 30px;
  padding: 5px 11px;
  border: 1px solid var(--ui-blue);
  border-radius: 999px;
  background: var(--ui-evidence-bg);
  color: var(--ui-text);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 1.45;
  text-align: center;
  cursor: pointer;
}
.ui-auto-warning:hover { border-color: var(--ui-text-soft); }
.ui-auto-warning:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; }

/* 首次整理确认与引文核验状态 */
.ui-consent-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-text-soft);
  cursor: pointer;
  text-align: left;
}
.ui-consent-check input {
  flex: none;
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--ui-blue);
}
.ui-evidence--unverified {
  border-left-color: var(--ui-line-strong);
  background: var(--ui-surface-soft);
}
.ui-evidence--unverified .ui-evidence-label { color: var(--ui-muted); }

/* 整理范围、永久排除与停止整理 */
.ui-pickpanel {
  flex: 1 1 100%;
  width: 100%;
  max-width: 560px;
  margin: 2px auto 0;
  padding: 10px 12px;
  border: 1px solid var(--ui-line);
  border-radius: 12px;
  background: var(--ui-card-bg);
  text-align: left;
}
.ui-pickpanel-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.ui-pickpanel-title { font-size: 12.5px; font-weight: 600; color: var(--ui-text); }
.ui-pickpanel-count { font-size: 11.5px; color: var(--ui-text-soft); }
.ui-pickpanel-note { margin: 5px 0 0; font-size: 11.5px; line-height: 1.65; color: var(--ui-muted); text-align: left; }
.ui-pickpanel-error { margin: 6px 0 0; font-size: 11.5px; line-height: 1.6; color: var(--ui-text-soft); text-align: left; }
.ui-pickpanel-empty { margin: 8px 0 0; font-size: 12px; color: var(--ui-muted); text-align: left; }
.ui-picklist {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  max-height: 220px;
  overflow: auto;
  overscroll-behavior: contain;
}
.ui-pickitem + .ui-pickitem { border-top: 1px solid var(--ui-line-soft); }
.ui-pickitem-main {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 4px;
  cursor: pointer;
}
.ui-pickitem-main input {
  flex: none;
  width: 14px;
  height: 14px;
  margin: 2px 0 0;
  accent-color: var(--ui-blue);
}
.ui-pickitem-copy { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ui-pickitem-title { font-size: 12.5px; line-height: 1.5; color: var(--ui-text); overflow-wrap: anywhere; }
.ui-pickitem-meta { font-size: 11px; line-height: 1.5; color: var(--ui-muted); overflow-wrap: anywhere; }
.ui-pickitem.is-excluded .ui-pickitem-title { color: var(--ui-muted); text-decoration: line-through; }

.ui-scope-choice {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 6px 10px;
  border: 1px solid var(--ui-line);
  border-radius: 10px;
  background: var(--ui-card-bg);
  color: var(--ui-text-soft);
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
}
.ui-scope-choice-label { font-weight: 600; color: var(--ui-text); white-space: nowrap; }
.ui-scope-choice-select {
  min-width: 0;
  max-width: 100%;
  min-height: 26px;
  padding: 0 4px;
  border: 0;
  border-radius: 6px;
  outline: none;
  background: transparent;
  color: var(--ui-text);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ui-scope-choice-select:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; }
.ui-scanstrip-side { display: inline-flex; align-items: center; gap: 10px; }
.ui-scanstop {
  padding: 2px 10px;
  border: 1px solid var(--ui-line);
  border-radius: 999px;
  background: var(--ui-card-bg);
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
}
.ui-scanstop:hover:not(:disabled) { color: var(--ui-text); border-color: var(--ui-blue-line); }
.ui-scanstop:disabled { opacity: 0.65; cursor: default; }
.ui-scanstop:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; }
.ui-scope-pick { max-width: 100%; font-size: 11.5px; }
.ui-scope-pick .ui-auto-select { max-width: 196px; }
.ui-exclude-link {
  display: inline-block;
  margin-top: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ui-muted);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 1.5;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.ui-exclude-link:hover { color: var(--ui-text-soft); }
.ui-exclude-link:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; border-radius: 4px; }
.ui-exclude-confirm {
  margin-top: 8px;
  padding: 9px 11px;
  border: 1px solid var(--ui-line);
  border-radius: 10px;
  background: var(--ui-surface-soft);
  text-align: left;
}
.ui-exclude-confirm-text { margin: 0; font-size: 12px; line-height: 1.7; color: var(--ui-text-soft); overflow-wrap: anywhere; }
.ui-exclude-confirm-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
.ui-row-more-foot { margin-top: 4px; }
.ui-group-titlerow .ui-exclude-confirm { flex: 1 1 100%; }
.ui-group-titlerow .ui-exclude-link { margin-top: 2px; font-size: 11px; }
.ui-excluded {
  margin: 0 0 12px;
  padding: 8px 12px;
  border: 1px dashed var(--ui-line-strong);
  border-radius: 10px;
  background: var(--ui-surface-soft);
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-text-soft);
}
.ui-excluded-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; }
.ui-excluded-note { font-size: 11.5px; color: var(--ui-muted); }
.ui-excluded-list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.ui-excluded-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 6px; border-top: 1px solid var(--ui-line-soft); }
.ui-excluded-title { min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ui-text); font-size: 12px; }

/* ===== v0.5.0 轻量混合版：页头收口、只看优先、优先级与撤销 ===== */
.ui-hero-wrap { margin: 0 0 10px; }
.ui-hero--compact { align-items: flex-start; padding: 2px 2px 6px; }
.ui-hero--compact .ui-hero-title { margin-top: 0; font-size: clamp(21px, 3.2cqw, 28px); }
.ui-hero--compact .ui-hero-sub { max-width: 48em; margin-top: 3px; }
.ui-hero-side--compact {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.ui-details-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}
.ui-details-toggle:hover { background: var(--ui-hover); border-color: var(--ui-line-soft); color: var(--ui-text); }
.ui-details-toggle svg { transition: transform 0.16s ease; }
.ui-details-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
.ui-status-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin: 0 2px 9px; }
.ui-status-chip {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0 9px;
  border: 1px solid var(--ui-line);
  border-radius: 999px;
  background: var(--ui-surface-soft);
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}
.ui-status-chip:hover { border-color: var(--ui-blue-line); color: var(--ui-text); background: var(--ui-blue-soft); }
.ui-status-chip:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; }
.ui-details-panel {
  margin: 0 2px 12px;
  padding: 11px 13px 12px;
  border: 1px solid var(--ui-line);
  border-radius: 12px;
  background: var(--ui-card-bg);
  box-shadow: var(--ui-card-shadow-sm);
}
.ui-details-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px 16px; }
.ui-detail-item { display: flex; align-items: baseline; gap: 7px; min-width: 0; font-size: 11.5px; line-height: 1.65; }
.ui-detail-key { flex: none; color: var(--ui-muted); }
.ui-detail-value { min-width: 0; color: var(--ui-text-soft); overflow-wrap: anywhere; }
.ui-details-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-top: 9px;
  padding-top: 9px;
  border-top: 1px dashed var(--ui-line-soft);
}
.ui-details-note { margin: 7px 0 0; color: var(--ui-muted); font-size: 11px; line-height: 1.65; }

.ui-tabbar-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0 0 4px auto; }
.ui-tabbar-tools .ui-viewswitch { margin: 0; }
.ui-onlypriority {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 9px;
  border: 1px solid var(--ui-line);
  border-radius: 999px;
  background: var(--ui-surface);
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}
.ui-onlypriority:hover:not(:disabled) { border-color: var(--ui-blue-line); background: var(--ui-blue-soft); color: var(--ui-blue-ink); }
.ui-onlypriority[aria-pressed="true"] { border-color: var(--ui-blue-line); background: var(--ui-blue-soft); color: var(--ui-blue-ink); font-weight: 600; }
.ui-onlypriority:disabled { opacity: 0.55; cursor: default; }
.ui-onlypriority-count { font-weight: 700; font-variant-numeric: tabular-nums; }
.ui-other-priority { display: flex; flex-wrap: wrap; gap: 2px 9px; padding: 1px 0 8px; }
.ui-other-priority-btn {
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
}
.ui-other-priority-btn:hover { color: var(--ui-blue-ink); text-decoration: underline; text-underline-offset: 2px; }
.ui-kind-filter {
  height: 28px;
  max-width: 150px;
  padding: 0 6px;
  border: 1px solid var(--ui-line);
  border-radius: 999px;
  background: var(--ui-surface);
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ui-kind-filter:focus-visible { outline: 2px solid var(--ui-blue); outline-offset: 2px; }
.ui-kind-filter option { background: var(--ui-surface); color: var(--ui-text); }
.ui-priority-when {
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--ui-coral-ink);
  overflow-wrap: anywhere;
}
.ui-date-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--ui-line);
  border-radius: 6px;
  background: var(--ui-surface-soft);
  color: var(--ui-text-soft);
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.5;
  white-space: nowrap;
}
.ui-row-priority-note { margin: 3px 0 0; font-size: 11.5px; line-height: 1.55; font-weight: 600; color: var(--ui-text-soft); }
.ui-row-actions .ui-row-done { min-height: 30px; padding: 0 9px; gap: 4px; border-radius: 8px; color: var(--ui-green-ink); }
.ui-more-dots { font-size: 17px; font-weight: 700; line-height: 1; letter-spacing: 1px; }
.ui-row-toggle { width: 30px; min-height: 30px; padding: 0; border-radius: 8px; }
.ui-more-section + .ui-more-section { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--ui-line-soft); }
.ui-more-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 8px; margin-bottom: 3px; }
.ui-more-title { font-size: 11px; font-weight: 700; letter-spacing: 0.04em; color: var(--ui-text); }
.ui-more-auto { font-size: 11px; color: var(--ui-muted); }
.ui-priority-basis, .ui-priority-conflict {
  margin: 3px 0 0;
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--ui-text-soft);
  overflow-wrap: anywhere;
}
.ui-priority-conflict { color: var(--ui-text); font-weight: 600; }
.ui-priority-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 6px; }
.ui-priority-btn, .ui-priority-restore {
  min-height: 26px;
  padding: 0 8px;
  border: 1px solid var(--ui-line);
  border-radius: 7px;
  background: var(--ui-surface);
  color: var(--ui-text-soft);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
}
.ui-priority-btn:hover:not(:disabled), .ui-priority-restore:hover:not(:disabled) {
  border-color: var(--ui-blue-line);
  background: var(--ui-blue-soft);
  color: var(--ui-blue-ink);
}
.ui-priority-btn[aria-pressed="true"] {
  border-color: var(--ui-blue-line);
  background: var(--ui-blue-soft);
  color: var(--ui-blue-ink);
  font-weight: 700;
}
.ui-priority-restore {
  padding: 0 4px;
  border-color: transparent;
  background: transparent;
  color: var(--ui-blue-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.ui-more-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; }
.ui-group-summary { margin-top: 5px; }
.ui-overview-toggle {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--ui-muted);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.5;
  cursor: pointer;
}
.ui-overview-toggle:hover { color: var(--ui-text); }
.ui-overview-toggle svg { transition: transform 0.16s ease; }
.ui-overview-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
.ui-group-summary .ui-overview { margin-top: 3px; }
.ui-toast-action {
  flex: none;
  align-self: center;
  min-height: 30px;
  margin: -2px 0;
  padding: 0 10px;
  border: 1px solid var(--ui-blue-line);
  border-radius: 8px;
  background: var(--ui-blue-soft);
  color: var(--ui-blue-ink);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
}
.ui-toast-action:hover { background: var(--ui-active); }
.ui-toast--success .ui-toast-icon { color: var(--ui-green-ink); }
.ui-toast--info .ui-toast-icon { color: var(--ui-blue-ink); }

@container ui-inbox (max-width: 600px) {
  .ui-hero--compact { flex-wrap: wrap; }
  .ui-hero-side--compact { width: 100%; justify-content: flex-start; }
  .ui-details-grid { grid-template-columns: 1fr; }
  .ui-tabbar-tools { width: 100%; margin-left: 0; justify-content: flex-start; }
  .ui-row-actions { flex-wrap: wrap; }
  .ui-kind-filter { max-width: 130px; }
}
`;

    // ---------------------------------------------------------------------
    // 插件入口
    // ---------------------------------------------------------------------

    return {
      inject: ['slots', 'layout', 'uiWorkspace'],
      apply(ctx) {
        runtimeCtx = ctx;
        injectStyles();

        // 侧边栏入口（图标 16/18px，跟随时 DSH 侧栏尺寸）
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'unfinished-inbox',
            order: 60,
            label: '未竟待办',
          }, SidebarIcon);
        });

        // 侧边栏行尾徽标：host 把 trailing 渲染在行按钮内部，组件只返回非交互文本
        ctx.slots.inject('sidebar.panellist.trailing', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist.trailing',
            id: 'unfinished-inbox',
          }, SidebarBadge);
        });

        // 主面板：main 是 keyed slot，必须用 key（不是 id）
        ctx.slots.inject('main', function () {
          return ctx.slots.register({
            name: 'main',
            key: 'unfinished-inbox',
            order: 60,
            label: '未竟待办',
          }, MainPanel);
        });

        // 插件卸载/HMR 时清掉轮询、提示定时器与旧样式
        if (ctx && typeof ctx.on === 'function') {
          ctx.on('dispose', function () {
            store.dispose();
            if (runtimeCtx === ctx) runtimeCtx = null;
            if (typeof document !== 'undefined') {
              const node = document.getElementById(STYLE_ID);
              if (node && node.getAttribute('data-instance') === INSTANCE_TAG) node.remove();
            }
          });
        }
      },
    };
  },
});
