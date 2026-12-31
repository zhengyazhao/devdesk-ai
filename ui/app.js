(() => {
  const MAX_PLAN_STEPS = 15;

  const state = {
    nav: 'inbox', // inbox | dingtalk | sprint | settings
    tab: 'all',
    search: '',
    selectedId: null,
    drawerTaskId: null,
    drawerMode: null, // 'inbox' | 'sprint' | 'dingtalk'
    editingPlanKey: null, // `${taskId}:${idx}`
    inboxSource: 'all', // all | dingtalk | azure
    inboxSearch: '',
    inboxRepo: 'all',
    dtTab: 'all', // all | pending | in_inbox
    dtSearch: '',
    sprintAssignee: 'all',
    sprintSearch: '',
    sprintSwitching: false,
    settingsTab: 'general', // general | archived
    settingsSheet: null, // null | 'azure' | 'dingtalk' | 'team' | 'add-repo' | `repo:${id}`
    settingsDirty: false,
    dtShowReplaceBundle: false,
    dtAdminOpen: false,
    _azEventSeq: 0,
    archiveSearch: '',
    archiveSource: 'all', // all | dingtalk | azure
    tasks: [],
    logs: [],
    sprint: null,
    config: null,
    dingtalkStatus: { status: '未连接', connected: false },
    azureStatus: null,
    engineModels: {
      agy: { defaultModel: '', source: 'none', models: [], families: [] },
      codex: { defaultModel: '', defaultReasoningEffort: 'medium', source: 'none', models: [], families: [] },
    },
    expandedDiffIds: new Set(),
    drawerTabByTask: {}, // `${taskId}` -> 'plan' | 'chat'
    originOpenByTask: {}, // `${taskId}:${tab}` -> boolean
    convCacheByTask: {}, // `${taskId}` -> { syncKey, loading, items }
    convInputDrafts: {}, // `${taskId}` -> string
    expandedRawTurnIds: new Set(),
    expandedHistoryTasks: new Set(),
    constraintDrafts: {},
    skipPriorNote: new Set(),
    planDrafts: {},
    planDraftVersions: {},
    engineDrafts: {},
    modelDrafts: {},
    modelFamilyDrafts: {},
    modelLevelDrafts: {},
    imeComposing: false,
    appVersion: '',
    updateInfo: null,
    updateChecking: false,
    updateDownloading: false,
    pendingManualUpdateToast: false,
    pendingAction: false,
  };

  const els = {
    detailPane: document.getElementById('detailPane'),
    inboxBadge: document.getElementById('inboxBadge'),
    runningDot: document.getElementById('runningDot'),
    updateDot: document.getElementById('updateDot'),
    drawerBackdrop: document.getElementById('drawerBackdrop'),
    drawerPanel: document.getElementById('drawerPanel'),
    toastStack: document.getElementById('toastStack'),
    modalBackdrop: document.getElementById('modalBackdrop'),
    modalTitle: document.getElementById('modalTitle'),
    modalDesc: document.getElementById('modalDesc'),
    modalInput: document.getElementById('modalInput'),
    modalCancel: document.getElementById('modalCancel'),
    modalConfirm: document.getElementById('modalConfirm'),
    imgLightboxBackdrop: document.getElementById('imgLightboxBackdrop'),
    imgLightboxImg: document.getElementById('imgLightboxImg'),
    imgLightboxClose: document.getElementById('imgLightboxClose'),
    imgLightboxCaption: document.getElementById('imgLightboxCaption'),
  };

  let lastLightboxTrigger = null;

  const RASTER_DATA_IMG_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
  const ICON_ZOOM_IN = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="11" y1="8" x2="11" y2="14"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>`;
  const ICON_PAPERCLIP = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg>`;
  const ICON_AI_SPARKLE = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M10 4Q11 12 18 13Q11 14 10 22Q9 14 2 13Q9 12 10 4Z"></path><path d="M19 2v6M16 5h6"></path></svg>`;
  const ICON_CHAT_BUBBLE = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg>`;
  const ICON_PERSON_MINI = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"></circle><path d="M4 20a8 7 0 0 1 16 0"></path></svg>`;
  const ICON_FOLDER_MINI = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6a2 2 0 0 1 2-2h5l2 2.5h7a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z"></path></svg>`;
  const ICON_DING_PLANE = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none"><path fill="#118dfb" d="M2 5.2 12.2 9l9.8-5.4-5.4 13.8-5.4-2.7-3.6 4.5-.9-7.2Z"></path><path fill="#5cc3ff" d="M2 5.2 12.2 9 22 3.6 6.7 12Z"></path><path fill="#0568db" d="M6.7 12 22 3.6 10.8 14.5l-3.2 4.7Z"></path></svg>`;
  const ICON_COPY_MINI = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
  const ICON_SYNC_MINI = `<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>`;

  // 稳定按姓名分配柔和色彩姓氏圆头像（跨迭代看板、待办看板与抽屉保持同一人同色）
  function cleanPersonDisplayName(rawName) {
    const raw = String(rawName || '').trim();
    if (!raw) return '未指派';
    const noAngle = raw.replace(/<[^>]+>/g, '').trim();
    if (noAngle.includes('@')) {
      return noAngle.split('@')[0].trim() || noAngle;
    }
    return noAngle;
  }

  function renderPersonBadge(rawName, { compact = false } = {}) {
    const display = cleanPersonDisplayName(rawName);
    const ch = [...display][0] || '?';
    let hash = 0;
    for (let i = 0; i < display.length; i += 1) {
      hash = (hash * 31 + display.charCodeAt(i)) >>> 0;
    }
    const tone = hash % 5;
    return `<span class="person-chip${compact ? ' is-compact' : ''}" title="${esc(rawName || display)}"><i class="person-avatar tone-${tone}" aria-hidden="true">${esc(ch.toUpperCase())}</i><span class="person-name">${esc(display)}</span></span>`;
  }

  function formatShortClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  function formatModelShortBadge(engine, model, effort) {
    const eng = engine ? String(engine).toUpperCase() : '';
    const cleanModel = String(model || '')
      .replace(/^gemini-4-/i, '')
      .replace(/^claude-/i, 'Claude ')
      .replace(/-/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .trim();
    const cleanEffort = effort && !cleanModel.toLowerCase().includes(String(effort).toLowerCase())
      ? String(effort).replace(/^\w/, (c) => c.toUpperCase())
      : '';
    return [eng, cleanModel, cleanEffort].filter(Boolean).join(' · ');
  }

  // 读取并缓存单个任务的多轮 AI 对话记录（兼容历史无 jsonl 任务自动回填）
  function buildSynthesizedConversation(task) {
    const out = [];
    const auths = Array.isArray(task.authorizations) ? task.authorizations : [];
    const corrs = Array.isArray(task.correctionHistory) ? task.correctionHistory : [];
    for (const a of auths) {
      out.push({
        id: a.id || `auth-${out.length}`,
        ts: a.authorizedAt || task.createdAt,
        role: 'user',
        kind: a.action === 'develop' ? 'develop_request' : 'analyze_request',
        engine: a.engine || task.engine,
        model: a.model || task.model,
        reasoningEffort: a.reasoningEffort || task.reasoningEffort,
        planVersion: a.planVersion || 0,
        summary: a.action === 'develop'
          ? '确认按方案隔离开发并提 PR'
          : (a.constraintNote ? `只读排查：${a.constraintNote}` : '发起 AI 只读查代码'),
      });
    }
    for (const c of corrs) {
      out.push({
        id: `corr-${c.version || 0}-${c.createdAt || out.length}`,
        ts: c.createdAt || task.updatedAt,
        role: 'user',
        kind: 'correction',
        planVersion: c.version || 0,
        summary: c.feedback || '',
      });
    }
    const analysis = task.analysis || task.investigation;
    if (analysis?.headline) {
      out.push({
        id: `ana-cur-${task.planVersion || 1}`,
        ts: task.updatedAt,
        role: 'assistant',
        kind: 'analysis_result',
        engine: task.engine,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        planVersion: task.planVersion || 1,
        summary: analysis.headline,
        details: Array.isArray(task.plan) ? task.plan : [],
        rawOutput: analysis.rawOutput || '',
      });
    }
    if (task.pr) {
      out.push({
        id: `pr-${task.pr.number}`,
        ts: task.updatedAt,
        role: 'assistant',
        kind: 'develop_result',
        engine: task.engine,
        model: task.model,
        planVersion: task.planVersion || 1,
        summary: `PR #${task.pr.number} · 分支 ${task.pr.branch || ''} · ${task.pr.testSummary || '开发完成'}`,
        details: Array.isArray(task.pr.highlights) ? task.pr.highlights : [],
      });
    }
    if (task.lastError) {
      out.push({
        id: `err-latest`,
        ts: task.updatedAt,
        role: 'system',
        kind: 'run_failed',
        engine: task.engine,
        model: task.model,
        summary: task.lastError,
      });
    }
    return out;
  }

  function normalizeConversationTimeline(task, rawItems = []) {
    const source = Array.isArray(rawItems) && rawItems.length > 0 ? rawItems : buildSynthesizedConversation(task);
    const merged = [];
    for (let i = 0; i < source.length; i += 1) {
      const cur = source[i];
      if (!cur) continue;
      // 紧跟在「纠正 AI」后的自动重查请求合并模型元信息，不重复渲染一条冗余的“发起只读查代码”气泡
      if (
        cur.kind === 'correction' &&
        source[i + 1]?.kind === 'analyze_request'
      ) {
        const nextReq = source[i + 1];
        merged.push({
          ...cur,
          engine: cur.engine || nextReq.engine,
          model: cur.model || nextReq.model,
          reasoningEffort: cur.reasoningEffort || nextReq.reasoningEffort,
        });
        i += 1;
        continue;
      }
      merged.push(cur);
    }
    return merged;
  }

  function bindRawTurnToggles(container) {
    if (!container) return;
    container.querySelectorAll('[data-raw-turn]').forEach((det) => {
      det.addEventListener('toggle', () => {
        const tid = det.dataset.rawTurn;
        if (!tid) return;
        if (det.open) state.expandedRawTurnIds.add(tid);
        else state.expandedRawTurnIds.delete(tid);
      });
    });
    container.querySelectorAll('[data-history-fold]').forEach((det) => {
      det.addEventListener('toggle', () => {
        const tid = det.dataset.historyFold;
        if (!tid) return;
        if (det.open) state.expandedHistoryTasks.add(tid);
        else state.expandedHistoryTasks.delete(tid);
      });
    });
    container.querySelectorAll('[data-quick-prompt]').forEach((btn) => {
      btn.onclick = () => {
        const text = btn.dataset.quickPrompt || '';
        const inp = els.drawerPanel?.querySelector('#convInlineInput');
        if (!inp || inp.disabled) return;
        const cur = inp.value.trim();
        inp.value = cur ? (cur.includes(text) ? cur : `${cur}\n${text}`) : text;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.focus();
        try {
          inp.setSelectionRange(inp.value.length, inp.value.length);
        } catch {
          // ignore
        }
      };
    });
  }

  function snapshotDrawerScroll(nextKey) {
    const prevKey = state._drawerScrollKey || '';
    const bodyEl = els.drawerPanel?.querySelector('.drawer-body');
    const prevTop = bodyEl ? bodyEl.scrollTop : 0;
    state._drawerScrollKey = nextKey;
    return { preserve: Boolean(nextKey && prevKey === nextKey), scrollTop: prevTop };
  }

  function restoreDrawerScroll(snap) {
    if (!snap?.preserve || !(snap.scrollTop > 0)) return;
    const bodyEl = els.drawerPanel?.querySelector('.drawer-body');
    if (bodyEl) bodyEl.scrollTop = snap.scrollTop;
  }

  async function ensureTaskConversationLoaded(task, { force = false } = {}) {
    if (!task?.id) return;
    const syncKey = `${task.conversationCount || 0}:${task.updatedAt || ''}:${task.status || ''}`;
    const cached = state.convCacheByTask[task.id];
    if (!force && cached && (cached.loading || cached.syncKey === syncKey)) {
      return;
    }
    state.convCacheByTask[task.id] = {
      syncKey,
      loading: true,
      items: cached?.items || [],
    };
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/conversation?limit=80`);
      state.convCacheByTask[task.id] = {
        syncKey,
        loading: false,
        items: Array.isArray(res?.items) ? res.items : [],
      };
    } catch {
      state.convCacheByTask[task.id] = {
        syncKey,
        loading: false,
        items: cached?.items || [],
      };
    }
    // 就地轻量刷新一体化对话流，仅在未处于步骤内联编辑时更新消息区，绝不冲掉输入草稿与滚动位置
    if (state.drawerTaskId === task.id && state.drawerMode === 'inbox') {
      const latestTask = state.tasks.find((t) => t.id === task.id) || task;
      const wrap = els.drawerPanel.querySelector('#convTimelineList');
      const editingInsideStream = Boolean(
        wrap &&
        wrap.contains(document.activeElement) &&
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
      );
      if (wrap && !editingInsideStream && !state.editingPlanKey) {
        const bodyEl = els.drawerPanel.querySelector('.drawer-body');
        const prevScrollTop = bodyEl ? bodyEl.scrollTop : 0;
        wrap.innerHTML = renderConversationStreamHtml(latestTask);
        bindRawTurnToggles(wrap);
        bindRichTaskActions(els.drawerPanel, latestTask, {
          inDrawer: true,
          onReRender: () => renderDrawer(),
        });
        if (bodyEl && prevScrollTop > 0) {
          bodyEl.scrollTop = prevScrollTop;
        }
      }
    }
  }

  function getTaskDisplayTurnCount(task) {
    const cached = state.convCacheByTask[task.id];
    if (cached && Array.isArray(cached.items) && (cached.items.length > 0 || !cached.loading)) {
      return normalizeConversationTimeline(task, cached.items).length;
    }
    if (task.conversationCount > 0) {
      const corrCount = Array.isArray(task.correctionHistory) ? task.correctionHistory.length : 0;
      return Math.max(1, task.conversationCount - corrCount);
    }
    return normalizeConversationTimeline(task, []).length;
  }

  function renderPlanStepsCardHtml(task, analysis) {
    const ver = task.planVersion || 1;
    if (state.planDraftVersions[task.id] !== undefined && state.planDraftVersions[task.id] !== ver) {
      delete state.planDrafts[task.id];
      delete state.planDraftVersions[task.id];
    }
    const currentPlan = Array.isArray(state.planDrafts[task.id])
      ? state.planDrafts[task.id]
      : (Array.isArray(task.plan) ? [...task.plan] : []);
    const planAtLimit = currentPlan.length >= MAX_PLAN_STEPS;
    const facts = Array.isArray(analysis?.facts) ? analysis.facts.filter(Boolean) : [];
    const factsOpen = state.expandedRawTurnIds.has(`facts:${task.id}:${ver}`);
    return `
      <section class="chat-plan-current ai-proposal-card" id="planEditor">
        <header class="chat-plan-head">
          <span class="chat-plan-title-group">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 6h10M10 12h10M10 18h10M3 5l1.5 1.5L7 4M3 11l1.5 1.5L7 10M3 17l1.5 1.5L7 16"/></svg>
            <strong class="ai-proposal-badge">执行方案 v${ver}</strong>
            <span class="chat-current-pill">当前</span>
          </span>
          <span class="chat-plan-head-right">
            <span class="plan-card-tip"><span id="planSaveHint"></span></span>
            <button class="chat-ghost-btn" id="editFirstStepBtn" type="button">✎ 编辑步骤</button>
          </span>
        </header>
        <div class="ai-proposal-steps">
          ${!currentPlan.length ? '<div class="plan-card-tip">没有识别到步骤，可添加步骤或直接按工单需求开发。</div>' : ''}
          ${analysis.notes?.length ? '<details><summary>排查说明（不执行）</summary>' + esc(analysis.notes.join('\n')) + '</details>' : ''}
          ${task.constraintNote ? '<div class="plan-card-tip">仅用于排查 · ' + esc(task.constraintNote) + ' <button type="button" id="includeNote" class="chat-ghost-btn">加入开发步骤</button></div>' : ''}
          ${task.developmentNote ? '<label class="plan-card-tip"><input type="checkbox" id="reuseDevelopmentNote" checked>沿用上次开发补充 · ' + esc(task.developmentNote) + '</label>' : ''}
          <div class="plan-step-list">
            ${currentPlan.map((step, idx) => {
              const isEditing = state.editingPlanKey === `${task.id}:${idx}`;
              return `
                <div class="plan-step-card ${isEditing ? 'is-editing' : ''}" data-plan-row="${idx}">
                  <span class="plan-step-badge">${idx + 1}</span>
                  ${isEditing
                    ? `<textarea class="plan-edit-input" data-plan-idx="${idx}" rows="1" placeholder="输入步骤内容...">${esc(step)}</textarea>`
                    : `<div class="plan-step-view" data-plan-edit="${idx}" title="点击修改此步骤">${formatPlanStepHtml(step)}</div>`}
                  <button class="plan-del-btn" data-plan-del="${idx}" type="button" title="删除此步骤">×</button>
                </div>
              `;
            }).join('')}
          </div>
          <button class="plan-add-btn" id="addPlanStepBtn" type="button" ${planAtLimit ? 'disabled' : ''}>${planAtLimit ? `已达 ${MAX_PLAN_STEPS} 步上限` : '+ 添加步骤'}</button>
        </div>
        ${facts.length > 0 ? `
          <details class="chat-facts-fold" data-raw-turn="${esc(`facts:${task.id}:${ver}`)}" ${factsOpen ? 'open' : ''}>
            <summary><span class="origin-caret">▸</span>查看排查依据与代码定位（${facts.length}）</summary>
            <ul class="chat-facts-list">
              ${facts.map((f) => `<li>${formatRichInline(f)}</li>`).join('')}
            </ul>
          </details>
        ` : ''}
      </section>
    `;
  }

  function renderPrDeliveryCardHtml(task) {
    const pr = task.pr;
    if (!pr) return '';
    const expanded = state.expandedDiffIds.has(task.id);
    const unverifiedHint = pr.isSimulated
      ? '本地隔离分支演练提交，未推送远端仓库'
      : '尚未联调线上/测试服真实环境，合并前请在 PR 页核对改动明细';
    return `
      <section class="chat-pr-card pr-card">
        <div class="chat-pr-top">
          <div class="chat-pr-title-row">
            <span class="chat-pr-icon" aria-hidden="true">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4m2.5-2.5L11 6l2.5 2.5"/></svg>
            </span>
            <strong class="chat-pr-num">PR #${esc(pr.number)}</strong>
            <span class="chat-pr-status-pill">${pr.isSimulated ? '本地预览' : '待评审'}</span>
            ${pr.url ? `<a class="btn btn-primary btn-sm chat-pr-open-btn" href="${esc(pr.url)}" target="_blank" rel="noreferrer">打开 PR ↗</a>` : ''}
          </div>
          <div class="chat-pr-branch-row">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="18" r="2.5"/><path d="M6 15.5V4"/><circle cx="18" cy="6" r="2.5"/><path d="M18 8.5c0 5.5-4.5 8-9.5 8"/></svg>
            <span class="branch-code">${esc(pr.branch || task.branch || 'feat/task')} → ${esc(pr.baseBranch || '目标未记录')}</span>
            <button class="chat-icon-mini" id="copyBranchBtn" type="button" title="复制开发分支名">${ICON_COPY_MINI}</button>
          </div>
        </div>
        <div class="chat-pr-files-bar">
          <span>改动 <strong>${esc(pr.filesChanged ?? 0)}</strong> 个文件　<b class="diff-plus">+${esc(pr.insertions ?? 0)}</b> <b class="diff-minus">−${esc(pr.deletions ?? 0)}</b></span>
          <button class="diff-toggle" id="toggleDiffBtn" type="button">${expanded ? '收起 Diff ▾' : '查看 Diff ▸'}</button>
        </div>
        ${expanded ? `<div class="diff-view chat-pr-diff">${esc(pr.diff || '暂无 Diff 内容')}</div>` : ''}
        ${(() => {
          const customHighlights = (Array.isArray(pr.highlights) ? pr.highlights : []).filter(
            (h) => !/^(?:已完成隔离分支开发|自动验证：|未验证：|仅本地隔离分支提交)/.test(String(h || '').trim())
          );
          return customHighlights.length > 0
            ? `<ul class="chat-pr-highlights">${customHighlights.slice(0, 3).map((h) => `<li>${esc(h)}</li>`).join('')}</ul>`
            : '';
        })()}
        <div class="chat-pr-checks">
          <div class="chat-check-ok">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="m8 12.2 2.7 2.8 5.5-5.6"/></svg>
            <span>${esc(pr.testSummary || '测试已完成')}</span>
          </div>
          <div class="chat-check-warn">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v4.8l3 1.8"/></svg>
            <span>${esc(unverifiedHint)}</span>
          </div>
        </div>
      </section>
    `;
  }

  function renderSingleTurnHtml(task, item, idx, { latestPlanIdx = -1, latestDevIdx = -1 } = {}) {
    const turnId = item.id || `turn-${idx}`;
    const isFailed = item.kind === 'run_failed';
    const isStopped = item.kind === 'run_stopped';
    const engLabel = (item.engine || task.engine || 'AGY').toLowerCase() === 'codex' ? 'Codex' : 'AGY';
    const clock = formatShortClock(item.ts);
    const analysis = task.analysis || task.investigation;

    if (item.role === 'user') {
      let userText = String(item.summary || '').trim();
      if (item.kind === 'analyze_request') {
        const cleanNote = userText.replace(/^(?:只读排查：|发起 AI 只读查代码)/, '').trim();
        userText = cleanNote || '只读定位根因，给出最小改动方案';
      } else if (item.kind === 'develop_request') {
        const vLabel = item.planVersion > 0 ? ` v${item.planVersion}` : '';
        userText = `✓ 确认按方案${vLabel} 开发`;
      } else if (isStopped) {
        userText = '已手动中止本次执行';
      }
      return `<div class="chat-user-row"><div class="chat-user-msg conv-bubble">${esc(userText)}</div></div>`;
    }

    if (isFailed) {
      return `
        <article class="chat-ai-turn">
          <div class="chat-byline">${ICON_AI_SPARKLE}<strong>${esc(engLabel)}</strong>${clock ? `<time>${esc(clock)}</time>` : ''}</div>
          <div class="chat-ai-body">
            <div class="conv-bubble is-error">${esc(item.summary || '执行失败')}</div>
          </div>
        </article>
      `;
    }

    if (item.kind === 'develop_result') {
      const isLatestPr = idx === latestDevIdx && task.pr;
      const leadText = analysis?.headline
        ? `已按方案${item.planVersion > 0 ? ` v${item.planVersion}` : ''} 完成隔离分支修改：${analysis.headline}`
        : (item.summary || '已完成隔离分支开发并生成 PR。');
      return `
        <article class="chat-ai-turn">
          <div class="chat-byline">${ICON_AI_SPARKLE}<strong>${esc(engLabel)}</strong>${clock ? `<time>${esc(clock)}</time>` : ''}</div>
          <div class="chat-ai-body">
            <p class="chat-ai-lead">${formatRichInline(leadText)}</p>
            ${isLatestPr ? renderPrDeliveryCardHtml(task) : ''}
          </div>
        </article>
      `;
    }

    if (item.kind === 'analysis_result') {
      const ver = item.planVersion || 1;
      const isCurrentActivePlan = idx === latestPlanIdx && ['plan_ready','failed'].includes(task.status) && task.analysisReady && Boolean(analysis);
      const detailsList = Array.isArray(item.details) ? item.details.filter(Boolean) : [];
      if (isCurrentActivePlan) {
        return `
          <article class="chat-ai-turn">
            <div class="chat-byline">${ICON_AI_SPARKLE}<strong>${esc(engLabel)}</strong>${clock ? `<time>${esc(clock)}</time>` : ''}</div>
            <div class="chat-ai-body">
              <p class="chat-ai-lead ai-proposal-conclusion-text">${formatRichInline(analysis.headline || item.summary || '')}</p>
              ${renderPlanStepsCardHtml(task, analysis)}
            </div>
          </article>
        `;
      }
      const oldOpen = state.expandedRawTurnIds.has(turnId);
      const replacedHint = (task.planVersion || 1) > ver
        ? `已被 v${task.planVersion} 替代`
        : (task.status === 'pending_review' ? '已执行' : '');
      return `
        <article class="chat-ai-turn">
          <div class="chat-byline">${ICON_AI_SPARKLE}<strong>${esc(engLabel)}</strong>${clock ? `<time>${esc(clock)}</time>` : ''}</div>
          <div class="chat-ai-body">
            <details class="chat-plan-old" data-raw-turn="${esc(turnId)}" ${oldOpen ? 'open' : ''}>
              <summary>
                <div class="chat-plan-old-head">
                  <strong class="conv-bubble-title">${ver > 1 ? `方案 v${ver}` : `初版方案 v${ver}`}</strong>
                  ${replacedHint ? `<small>${esc(replacedHint)}</small>` : ''}
                  <span class="origin-caret chat-old-caret">▸</span>
                </div>
                <p>${formatRichInline(item.summary || '')}</p>
              </summary>
              ${detailsList.length > 0 ? `
                <ol class="chat-plan-old-steps">
                  ${detailsList.map((d) => `<li>${formatRichInline(d)}</li>`).join('')}
                </ol>
              ` : ''}
            </details>
          </div>
        </article>
      `;
    }

    return `
      <article class="chat-ai-turn">
        <div class="chat-byline">${ICON_AI_SPARKLE}<strong>${esc(engLabel)}</strong>${clock ? `<time>${esc(clock)}</time>` : ''}</div>
        <div class="chat-ai-body"><p class="chat-ai-lead">${formatRichInline(item.summary || '')}</p></div>
      </article>
    `;
  }

  function renderConversationStreamHtml(task) {
    const cached = state.convCacheByTask[task.id];
    const items = normalizeConversationTimeline(task, cached?.items || []);
    const analysis = task.analysis || task.investigation;
    const isBusy = task.status === 'running' || task.status === 'queued';

    if (items.length === 0 && !task.analysisReady && !task.pr && !isBusy && !task.highRisk) {
      const isBugLike = task.shortType === 'Bug' || /报错|超时|异常|失败|不生效|白屏|崩溃/.test(`${task.title} ${task.summary || ''}`);
      const quickPrompts = isBugLike
        ? [
            '只读定位根因，给出最小改动方案',
            '重点排查接口超时与前端错误兜底',
            '梳理相关调用链路，找出可能的失败点',
          ]
        : [
            '只读梳理涉及的模块与接口，给出最小实施步骤',
            '重点核对现有数据结构与边界兼容要求',
            '列出需要改动的文件清单与回归测试点',
          ];
      return `
        <section class="chat-starter">
          <h3 class="chat-starter-title">${ICON_AI_SPARKLE}<span>想先从哪里查起？</span></h3>
          <p class="chat-starter-desc">我会先只读查清代码原因并拟定方案，等你确认方案后再在独立分支改代码。</p>
          <div class="chat-quick-list">
            ${quickPrompts.map((p, idx) => `
              <button class="chat-quick-prompt" type="button" data-quick-prompt="${esc(p)}">
                <span class="chat-quick-ico">${idx === 0 ? '⌕' : idx === 1 ? '⚡' : '☰'}</span>
                <span>${esc(p)}</span>
                <span class="chat-quick-fill" aria-hidden="true">↙</span>
              </button>
            `).join('')}
          </div>
        </section>
      `;
    }

    let latestPlanIdx = -1;
    let latestDevIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (latestPlanIdx === -1 && items[i].kind === 'analysis_result') latestPlanIdx = i;
      if (latestDevIdx === -1 && items[i].kind === 'develop_result') latestDevIdx = i;
    }

    if (task.status === 'pending_review' && task.pr && latestDevIdx > 0) {
      let splitIdx = latestDevIdx;
      if (items[latestDevIdx - 1]?.kind === 'develop_request') {
        splitIdx = latestDevIdx - 1;
      }
      if (splitIdx >= 2) {
        const priorItems = items.slice(0, splitIdx);
        const tailItems = items.slice(splitIdx);
        const priorRounds = Math.max(1, priorItems.filter((x) => x.role === 'assistant').length);
        const histOpen = state.expandedHistoryTasks.has(task.id);
        return `
          <details class="chat-history-fold" data-history-fold="${esc(task.id)}" ${histOpen ? 'open' : ''}>
            <summary>
              <span class="chat-history-line"></span>
              <span class="chat-history-label"><span class="origin-caret">▸</span>查看之前的 ${priorRounds} 轮对话</span>
              <span class="chat-history-line"></span>
            </summary>
            <div class="chat-history-body">
              ${priorItems.map((it, i) => renderSingleTurnHtml(task, it, i, { latestPlanIdx, latestDevIdx })).join('')}
            </div>
          </details>
          <div class="chat-talk-list">
            ${tailItems.map((it, i) => renderSingleTurnHtml(task, it, splitIdx + i, { latestPlanIdx, latestDevIdx })).join('')}
          </div>
        `;
      }
    }

    let html = `<div class="chat-talk-list">${items.map((it, i) => renderSingleTurnHtml(task, it, i, { latestPlanIdx, latestDevIdx })).join('')}</div>`;
    if (['plan_ready','failed'].includes(task.status) && task.analysisReady && analysis && latestPlanIdx === -1) {
      html += `
        <article class="chat-ai-turn">
          <div class="chat-byline">${ICON_AI_SPARKLE}<strong>${esc((task.engine || 'AGY').toLowerCase() === 'codex' ? 'Codex' : 'AGY')}</strong></div>
          <div class="chat-ai-body">
            <p class="chat-ai-lead ai-proposal-conclusion-text">${formatRichInline(analysis.headline || '')}</p>
            ${renderPlanStepsCardHtml(task, analysis)}
          </div>
        </article>
      `;
    } else if (task.status === 'pending_review' && task.pr && latestDevIdx === -1) {
      html += renderPrDeliveryCardHtml(task);
    }
    return html;
  }

  function resolveTaskImageSrc(rawUrl) {
    const clean = String(rawUrl || '').trim();
    if (!clean) return '';
    if (RASTER_DATA_IMG_RE.test(clean)) return clean;
    return `/api/azure/image?url=${encodeURIComponent(clean)}`;
  }

  function collectTaskImages(task) {
    const blocks = Array.isArray(task?.contentBlocks) ? task.contentBlocks : [];
    const attachments = Array.isArray(task?.attachments) ? task.attachments : [];
    const seen = new Set();
    const all = [];
    for (const b of blocks) {
      if (b?.type === 'image' && b.url) {
        const key = b.guid || b.url;
        if (!seen.has(key)) {
          seen.add(key);
          all.push({ url: b.url, name: b.name || '卡片截图', guid: b.guid || '' });
        }
      }
    }
    for (const a of attachments) {
      if (a?.url) {
        const key = a.guid || a.url;
        if (!seen.has(key)) {
          seen.add(key);
          all.push({ url: a.url, name: a.name || '附件截图', guid: a.guid || '' });
        }
      }
    }
    return { blocks, attachments, allImages: all };
  }

  function renderTaskPicButton(imgItem, { showCaption = false } = {}) {
    const src = resolveTaskImageSrc(imgItem?.url);
    if (!src) return '';
    const name = String(imgItem?.name || '卡片截图').trim() || '卡片截图';
    return `
      <button class="task-pic-btn" type="button" data-lightbox-src="${esc(src)}" data-lightbox-name="${esc(name)}" title="点击查看大图：${esc(name)}">
        <span class="task-pic-frame">
          <img src="${esc(src)}" alt="${esc(name)}" loading="lazy" />
          <i class="task-pic-zoom" aria-hidden="true">${ICON_ZOOM_IN}</i>
        </span>
        ${showCaption ? `<span class="task-pic-caption">${esc(name)}</span>` : ''}
      </button>
    `;
  }

  function formatRichTextBlockHtml(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return '';
    const subheadMatch = text.match(/^(重现步骤|验收标准)\n([\s\S]*)$/);
    if (subheadMatch) {
      const rest = subheadMatch[2].trim();
      return `<div class="task-rich-subhead">${esc(subheadMatch[1])}</div>${rest ? `<div class="task-rich-text">${esc(rest)}</div>` : ''}`;
    }
    return `<div class="task-rich-text">${esc(text)}</div>`;
  }

  function formatSprintSection(source, images) {
    // Keep all external markup inert. Only this renderer may create interactive image controls.
    const tags = 'p div span br hr strong b em i u s del ul ol li blockquote pre code h1 h2 h3 h4 h5 h6 table thead tbody tfoot tr th td a input img sub sup'.split(' ');
    const clean = raw => window.DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: tags, ALLOWED_ATTR: ['href', 'rowspan', 'colspan', 'start', 'checked', 'type', 'alt', 'src'],
      ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
    });
    const out = document.createElement('div');
    const isHtml = /<\/?(?:div|p|br|span|table|ol|ul|h[1-6]|pre|img|strong|a|b|blockquote)\b/i.test(source);
    const md = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|\x60{3}|>\s)|\*\*.+?\*\*|\[[^\]]+\]\(|\|\s*:?-{3,}|\x60[^\n]+\x60|~~.+?~~/m;
    if (isHtml) {
      out.append(clean(source));
      // Azure can mix real rich text with a pasted Markdown block inside a list item.
      // Parse only line wrappers, keeping surrounding lists, attachments and tables intact.
      const containers = [out, ...out.querySelectorAll('li,div,span,blockquote')];
      for (const block of containers) {
        if (block !== out && !out.contains(block)) continue;
        if (block.closest('table,pre,code') || block.querySelector('img,table,ol,ul,pre,code,a,blockquote,h1,h2,h3,h4,h5,h6')) continue;
        const lines = block.innerHTML
          .replace(/<\/?span>/gi, '')
          .replace(/<br\s*\/?>\s*(?=<\/(?:div|p)>)/gi, '')
          .replace(/<br\s*\/?>|<\/(?:div|p)>/gi, '\n')
          .replace(/<(?:div|p)>/gi, '')
          .replace(/&nbsp;/gi, ' ');
        if (!md.test(lines)) continue;
        // Editors sometimes lose the header but retain the table separator and data.
        const text = lines.replace(/(^|\n[ \t]*\n)(\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+)[ \t]*\n(?=\|)/g,
          (_, gap, rule) => gap + rule.replace(/:?-{3,}:?/g, ' ') + '\n' + rule + '\n');
        block.replaceChildren(clean(window.marked.parse(text, { breaks: true })));
      }
    } else if (md.test(source)) {
      out.append(clean(window.marked.parse(source, { breaks: true })));
    } else {
      out.className = 'task-rich-text';
      out.textContent = source;
    }
    for (const link of out.querySelectorAll('a')) {
      const href = link.getAttribute('href') || '';
      if (!/^https?:\/\//i.test(href)) link.removeAttribute('href');
      else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    }
    for (const input of out.querySelectorAll('input')) {
      if (input.type !== 'checkbox') input.remove();
      else input.disabled = true;
    }
    for (const img of out.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      const match = images.find(i => i.url === src || (i.guid && src.includes(i.guid)));
      if (match) img.outerHTML = renderTaskPicButton(match);
      else img.replaceWith(document.createTextNode(img.alt || '图片不可用'));
    }
    return out.outerHTML;
  }

  function renderSprintTaskRichContent(task) {
    if (task.richSections?.length && window.DOMPurify && window.marked) {
      try {
        const images = collectTaskImages(task).allImages;
        return '<div class="sprint-document">' + task.richSections.map(({ label, source }) =>
          (label ? `<h4 class="sprint-heading">${esc(label)}</h4>` : '') + formatSprintSection(source, images)
        ).join('') + '</div>';
      } catch { /* Old snapshots and malformed documents use the original plain-text renderer. */ }
    }
    const { blocks } = collectTaskImages(task);
    const summary = task.hasDescription === false || /^(Task|PBI|Bug) · 状态：/.test(task.summary) ? '' : task.summary;
    const parts = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const blk = blocks[i];
      if (!blk) continue;
      if (blk.type === 'text') {
        const heading = /^(验收标准|重现步骤)(?:\n|$)/.exec(blk.text);
        if (heading) parts.push(`<h4 class="sprint-heading">${heading[1]}</h4>`);
        const html = formatRichTextBlockHtml(heading ? blk.text.slice(heading[0].length) : blk.text);
        if (html) parts.push(html);
      } else if (blk.type === 'image' && blk.url) {
        const group = [blk];
        while (blocks[i + 1]?.type === 'image' && blocks[i + 1]?.url) {
          group.push(blocks[i + 1]);
          i += 1;
        }
        if (group.length === 1) {
          parts.push(`<div class="task-inline-pic-wrap">${renderTaskPicButton(group[0])}</div>`);
        } else {
          parts.push(`<div class="task-pic-gallery is-inline-group">${group.map((g) => renderTaskPicButton(g)).join('')}</div>`);
        }
      }
    }

    if (!parts.length) {
      return summary ? `<div class="task-rich-text">${esc(summary)}</div>` : '';
    }
    return `<div class="task-rich-content">${parts.join('')}</div>`;
  }

  function renderInboxOriginRichBody(task) {
    const { allImages } = collectTaskImages(task);
    const text = String(task.summary || '暂无描述').trim() || '暂无描述';
    if (allImages.length === 0) {
      return esc(text);
    }
    const primaryImages = allImages.slice(0, 2);
    const extraImages = allImages.slice(2);
    return `
      <div class="drawer-origin-rich">
        <div class="drawer-origin-text">${esc(text)}</div>
        <div class="task-pic-gallery is-origin-compact${primaryImages.length === 1 ? ' is-single' : ''}">
          ${primaryImages.map((img) => renderTaskPicButton(img)).join('')}
        </div>
        ${extraImages.length > 0 ? `
          <details class="origin-more-pics">
            <summary>查看其余 ${extraImages.length} 张截图</summary>
            <div class="task-pic-gallery is-origin-compact" style="margin-top:8px">
              ${extraImages.map((img) => renderTaskPicButton(img)).join('')}
            </div>
          </details>
        ` : ''}
      </div>
    `;
  }

  function openImageLightbox({ src, name = '卡片截图', triggerEl = null } = {}) {
    if (!src || !els.imgLightboxBackdrop || !els.imgLightboxImg) return;
    lastLightboxTrigger = triggerEl || null;
    els.imgLightboxImg.src = src;
    els.imgLightboxImg.alt = name;
    if (els.imgLightboxCaption) {
      els.imgLightboxCaption.textContent = `${name} · 点击图片外任意区域或按 Esc 关闭`;
    }
    els.imgLightboxBackdrop.hidden = false;
    els.imgLightboxClose?.focus();
  }

  function closeImageLightbox({ restoreFocus = true } = {}) {
    if (!els.imgLightboxBackdrop || els.imgLightboxBackdrop.hidden) return;
    els.imgLightboxBackdrop.hidden = true;
    if (els.imgLightboxImg) {
      els.imgLightboxImg.removeAttribute('src');
      els.imgLightboxImg.alt = '';
    }
    const prevTrigger = lastLightboxTrigger;
    lastLightboxTrigger = null;
    if (restoreFocus && prevTrigger && document.contains(prevTrigger)) {
      prevTrigger.focus();
    }
  }

  function esc(str) {
    return String(str ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  // 安全渲染 AI 输出里的 [label](file://...) 链接与 `code` 片段，去掉冗长绝对路径
  function formatRichInline(raw) {
    const tokenRe = /\[([^\]]+)\]\((?:file|https?):\/\/[^)]+\)|`([^`]+)`/g;
    const text = String(raw ?? '');
    let out = '';
    let last = 0;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
      out += esc(text.slice(last, m.index));
      if (m[1] !== undefined) {
        out += `<span class="fact-path">${esc(m[1])}</span>`;
      } else {
        out += `<code class="inline-code-pill">${esc(m[2])}</code>`;
      }
      last = tokenRe.lastIndex;
    }
    out += esc(text.slice(last));
    return out;
  }

  // 把 AI 建议方案单步渲染为易读富文本：短标题自动加粗、代码名变胶囊、消除反引号
  function formatPlanStepHtml(rawStep) {
    const text = String(rawStep ?? '').trim();
    if (!text) return '<span style="color:var(--text-subtle)">点击填写步骤内容...</span>';
    const leadMatch = text.match(/^([^：:`./]{2,18}：)\s*([\s\S]*)$/)
      || text.match(/^([\u4e00-\u9fa5A-Za-z0-9\s]{2,14}:)\s+([\s\S]*)$/);
    if (leadMatch) {
      return `<strong class="plan-step-lead">${esc(leadMatch[1])}</strong>${formatRichInline(leadMatch[2])}`;
    }
    return formatRichInline(text);
  }

  // 拆分钉钉工单正文与【补充评论】
  function splitDingTalkSummary(rawSummary) {
    const text = String(rawSummary || '').trim();
    if (!text) return { mainText: '暂无描述', preview: '暂无描述', comments: [] };
    const idx = text.indexOf('【补充评论】');
    const mainText = (idx >= 0 ? text.slice(0, idx) : text).trim() || '暂无描述';
    const commentBlock = idx >= 0 ? text.slice(idx + '【补充评论】'.length).trim() : '';
    const comments = commentBlock
      ? commentBlock
          .split(/\n+/)
          .map((l) => l.replace(/^[-*•]\s*/, '').trim())
          .filter(Boolean)
      : [];
    const preview = mainText
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l && !/^static\/dingtalk\/media/i.test(l))[0] || mainText.slice(0, 80);
    return { mainText, preview, comments };
  }

  const DEFAULT_AZURE_COLS = [
    { name: 'To Do', key: 'planned' },
    { name: 'In Progress', key: 'in_progress' },
    { name: 'Done', key: 'done' },
  ];

  function isDoneColLabel(low) {
    if (!low) return false;
    if (/(?:未|待|不|非)完成|incomplete|unfinished|undone|not\s+done/i.test(low)) {
      return false;
    }
    return low === '完成' || low === '已完成' || low === 'done' || low === 'closed' || low === 'completed' || low.includes('closed') || /(?:^|[\s/·-])(?:已)?完成(?:$|[\s/·-])/.test(low);
  }

  function colKeyFromName(name) {
    const low = String(name || '').trim().toLowerCase();
    if (isDoneColLabel(low)) return 'done';
    if (low.includes('测试') || low.includes('test') || low.includes('qa') || low.includes('verify')) return 'to_test';
    if (low.includes('bug')) return 'bug_confirm';
    if (low.includes('进行') || low.includes('progress') || low.includes('doing') || low.includes('active')) return 'in_progress';
    return 'planned';
  }

  // Snapshots contain Azure items only. Never replace the live inbox or AI execution state.
  const boardCache = new Map();
  let boardPreview = null;
  let boardGeneration = 0;
  let preloadTimer;
  const boardScope = (cfg) => JSON.stringify([cfg?.azure?.organization, cfg?.azure?.project, cfg?.azure?.team]);
  function rememberBoard(sprint, tasks) {
    if (!sprint?.id) return;
    boardCache.delete(sprint.id);
    boardCache.set(sprint.id, { sprint, tasks, at: Date.now() });
    if (boardCache.size > 8) boardCache.delete(boardCache.keys().next().value);
  }
  function boardTasks() { return boardPreview?.tasks || state.tasks; }
  async function restoreBoards() {
    const generation = boardGeneration;
    try {
      const { boards } = await api('/api/azure/sprint-cache');
      if (generation !== boardGeneration) return;
      for (const { sprint, items, at } of boards) {
        if (boardCache.has(sprint.id)) continue;
        rememberBoard(sprint, items.map(t => ({ ...t, source:'azure', sprintTeam:sprint.team,
          azureCompleted:t.isArchived, status:'not_started', inCurrentSprint:true })));
        boardCache.get(sprint.id).at = at;
      }
    } catch { /* Cold start can still sync normally. */ }
  }

  function warmNeighbors(sprint) {
    clearTimeout(preloadTimer);
    const generation = boardGeneration;
    preloadTimer = setTimeout(async () => {
      for (const id of [sprint?.prevIterationId, sprint?.nextIterationId]) {
        if (state.nav !== 'sprint' || generation !== boardGeneration || state.sprintSwitching) return;
        if (!id || Date.now() - (boardCache.get(id)?.at || 0) < 300000) continue;
        try {
          const data = await api('/api/azure/sprint-preview?iterationId=' + encodeURIComponent(id));
          if (generation !== boardGeneration) return;
          if (data.ok && data.sprint?.id === id && Array.isArray(data.items)) {
            rememberBoard(data.sprint, data.items.map(t => ({...t, source: 'azure', sprintTeam: data.sprint.team,
              azureCompleted: t.isArchived, status: 'not_started', inCurrentSprint: true})));
          }
        } catch { /* A preload cannot interrupt foreground browsing. */ }
      }
    }, 250);
  }

  function getActiveSprint() {
    const sp = boardPreview?.sprint || state.sprint;
    if (!sp) return null;
    const cfgAz = state.config?.azure || {};
    const cfgOrg = String(cfgAz.organization || '').trim().replace(/\/+$/, '').toLowerCase();
    const cfgProj = String(cfgAz.project || '').trim().toLowerCase();
    const cfgTeam = String(cfgAz.team || '').trim().toLowerCase();
    const spOrg = String(sp.organization || '').trim().replace(/\/+$/, '').toLowerCase();
    const spProj = String(sp.project || '').trim().toLowerCase();
    const spTeam = String(sp.team || '').trim().toLowerCase();
    if (
      (cfgOrg && spOrg && cfgOrg !== spOrg) ||
      (cfgProj && spProj && cfgProj !== spProj) ||
      (!cfgOrg && !cfgProj && (spOrg || spProj)) ||
      (cfgTeam && spTeam && cfgTeam !== spTeam)
    ) {
      return null;
    }
    return sp;
  }

  function getAzureColumns() {
    const cols = getActiveSprint()?.columns;
    if (Array.isArray(cols) && cols.length > 0) {
      return cols.map((c) => ({
        name: String(c.name || '').trim(),
        key: c.key || colKeyFromName(c.name),
      })).filter((c) => c.name);
    }
    return DEFAULT_AZURE_COLS;
  }

  function resolveAzureColumn(task) {
    const cols = getAzureColumns();
    const raw = String(task?.taskboardColumn || '').trim();
    if (raw && cols.some((c) => c.name === raw)) return raw;
    const byKey = task?.boardColumn && cols.find((c) => c.key === task.boardColumn);
    if (byKey) return byKey.name;
    const s = String(task?.azureState || '').trim().toLowerCase();
    const wantKey = ['done', 'closed', 'removed'].includes(s)
      ? 'done'
      : ['test', 'resolved', 'qa', 'verifying'].includes(s)
        ? 'to_test'
        : ['in progress', 'committed', 'active', 'doing'].includes(s)
          ? 'in_progress'
          : 'planned';
    return (cols.find((c) => c.key === wantKey) || cols[0]).name;
  }

  function relTime(iso) {
    if (!iso) return '刚刚';
    const diffMin = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (diffMin < 1) return '刚刚';
    if (diffMin < 60) return `${diffMin}分钟前`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `${diffH}小时前`;
    return `${Math.floor(diffH / 24)}天前`;
  }

  function formatElapsed(iso) {
    if (!iso) return '已运行 0秒';
    const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (sec < 60) return `已运行 ${sec}秒`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `已运行 ${min}分${String(rem).padStart(2, '0')}秒`;
  }

  function getRunningStartIso(task) {
    const auths = Array.isArray(task.authorizations) ? task.authorizations : [];
    const lastAuth = auths.length > 0 ? auths[auths.length - 1] : null;
    return lastAuth?.authorizedAt || task.updatedAt || null;
  }

  function hasStaleBoundRepo(task) {
    const repos = state.config?.repos || [];
    if (!task || (!task.analysisReady && !task.pr)) return false;
    return Boolean(task.repoId && !repos.some((r) => r.id === task.repoId));
  }

  function resolveTaskRepo(task) {
    const repos = state.config?.repos || [];
    if (repos.length === 0) return null;
    if (task?.repoId) {
      const exact = repos.find((r) => r.id === task.repoId);
      if (exact) return exact;
      // 已有分析方案或 PR 但原绑定仓库已被移除：禁止静默改绑到其他仓库
      if (hasStaleBoundRepo(task)) return null;
    }
    if (repos.length === 1) return repos[0];
    return repos.find((r) => r.isDefault) || repos[0] || null;
  }

  function getRepoName(repoId, task = null) {
    if (task) {
      return resolveTaskRepo(task)?.name || '';
    }
    const repo = (state.config?.repos || []).find((r) => r.id === repoId);
    return repo ? repo.name : '';
  }

  setInterval(() => {
    document.querySelectorAll('[data-elapsed-since]').forEach((el) => {
      const iso = el.getAttribute('data-elapsed-since');
      if (iso) el.textContent = formatElapsed(iso);
    });
  }, 1000);

  function statusInfo(task) {
    if (task.status === 'archived') {
      return { text: task.archiveReason || '已归档', dot: 'dot-gray' };
    }
    if (task.highRisk) {
      return { text: '高风险拦截', dot: 'dot-red' };
    }
    switch (task.status) {
      case 'pending_analysis': return { text: '待分析', dot: 'dot-amber' };
      case 'plan_ready': return { text: '待确认方案', dot: 'dot-amber' };
      case 'queued': return { text: '排队中', dot: 'dot-indigo' };
      case 'running': return { text: '执行中', dot: 'dot-indigo' };
      case 'pending_review': return { text: 'PR 待验收', dot: 'dot-green' };
      case 'not_started': return { text: task.azureState || '未开始', dot: 'dot-gray' };
      case 'stopped': return { text: '已停止', dot: 'dot-red' };
      case 'failed': return { text: '执行失败', dot: 'dot-red' };
      default: return { text: task.status, dot: 'dot-gray' };
    }
  }

  function toast(msg, type = 'info') {
    while (els.toastStack.children.length >= 2) {
      els.toastStack.firstElementChild?.remove();
    }
    const div = document.createElement('div');
    div.className = `toast${type === 'error' ? ' error' : ''}`;
    div.textContent = msg;
    div.title = '点击关闭';
    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      div.classList.add('leaving');
      setTimeout(() => div.remove(), 180);
    };
    div.addEventListener('click', dismiss);
    els.toastStack.appendChild(div);
    setTimeout(dismiss, type === 'error' ? 4200 : 2600);
  }

  function openModal({ title, desc, withInput = false, initialValue = '', readOnly = false, placeholder = '', confirmText = '确认', cancelText = '取消', onConfirm }) {
    els.modalTitle.textContent = title;
    els.modalDesc.textContent = desc;
    els.modalInput.hidden = !withInput;
    els.modalInput.value = initialValue || '';
    els.modalInput.readOnly = Boolean(readOnly);
    els.modalInput.placeholder = placeholder;
    els.modalConfirm.textContent = confirmText;
    els.modalCancel.textContent = cancelText;
    els.modalBackdrop.hidden = false;
    if (withInput) {
      setTimeout(() => {
        els.modalInput.focus();
        if (readOnly) els.modalInput.select();
      }, 50);
    }

    const cleanup = () => {
      els.modalBackdrop.hidden = true;
      els.modalInput.readOnly = false;
      els.modalConfirm.onclick = null;
      els.modalCancel.onclick = null;
    };
    els.modalCancel.onclick = cleanup;
    els.modalConfirm.onclick = async () => {
      const val = els.modalInput.value.trim();
      if (withInput && !readOnly && !val) {
        toast('请先填写内容', 'error');
        return;
      }
      cleanup();
      if (onConfirm) await onConfirm(val);
    };
  }

  async function copyText(text) {
    const value = String(text ?? '');
    if (!value) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // 降级到 execCommand（兼容 WKWebView）
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function autoSizeTextarea(el) {
    el.style.height = 'auto';
    el.style.height = `${Math.max(34, el.scrollHeight)}px`;
  }

  async function api(url, opts = {}) {
    const csrfToken = document.querySelector('meta[name="devdesk-csrf"]')?.getAttribute('content') || '';
    const headers = {
      'Content-Type': 'application/json',
      ...(csrfToken ? { 'X-DevDesk-Token': csrfToken } : {}),
      ...(opts.headers || {}),
    };
    const res = await fetch(url, {
      ...opts,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `请求失败（${res.status}）`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const SEARCH_INPUT_IDS = new Set(['inboxSearchInput', 'dtSearchInput', 'boardSearch', 'archSearch']);

  function isActiveSearchComposing() {
    const el = state.imeComposingEl;
    if (!el || !el.isConnected || document.activeElement !== el) {
      state.imeComposing = false;
      state.imeComposingEl = null;
      return false;
    }
    return Boolean(state.imeComposing);
  }

  function bindComposingSearchInput(inputId, stateKey, rerenderFn) {
    const el = document.getElementById(inputId);
    if (!el) return;
    let localComposing = false;
    const applySearch = () => {
      state[stateKey] = el.value;
      state._pendingDetailRender = false;
      const startPos = el.selectionStart;
      const endPos = el.selectionEnd;
      rerenderFn();
      const next = document.getElementById(inputId);
      if (next) {
        next.focus();
        try {
          next.setSelectionRange(startPos, endPos);
        } catch {
          // ignore
        }
      }
    };
    el.addEventListener('compositionstart', () => {
      localComposing = true;
      state.imeComposing = true;
      state.imeComposingEl = el;
    });
    el.addEventListener('compositionend', () => {
      localComposing = false;
      if (state.imeComposingEl === el) {
        state.imeComposing = false;
        state.imeComposingEl = null;
      }
      applySearch();
    });
    el.addEventListener('blur', () => {
      localComposing = false;
      if (state.imeComposingEl === el) {
        state.imeComposing = false;
        state.imeComposingEl = null;
      }
      if (state._pendingDetailRender) {
        state._pendingDetailRender = false;
        renderDetail();
      }
    });
    el.addEventListener('input', (e) => {
      if (e.isComposing || localComposing) return;
      applySearch();
    });
  }

  async function loadState(preserveSelection = true, { fromEvent = false, forceSettingsRender = false } = {}) {
    const data = await api('/api/state');
    if (data.version) {
      state.appVersion = data.version;
    }
    if (boardScope(data.config) !== boardScope(state.config) || (state.sprint && !data.sprint)) {
      boardCache.clear();
      boardPreview = null;
      boardGeneration++;
      state.sprintSwitching = false;
    }
    const previousRunning = state.tasks.filter(t => t.activeRunId);
    const hadTasks = state.tasks.length > 0;
    const previousIssues = new Map(state.tasks.filter(t => t.engineIssue).map(t => [t.id, t.updatedAt]));
    state.tasks = data.tasks || [];
    for (const old of previousRunning) {
      const now = state.tasks.find(t => t.id === old.id);
      if (old.activeRunId !== now?.activeRunId) quotaCache.delete(old.engine);
      else if (old.streamSequence > now.streamSequence) {
        now.streamSequence = old.streamSequence;
        now.streamText = old.streamText;
      }
    }
    if (hadTasks && state.tasks.some(t => t.engineIssue && previousIssues.get(t.id) !== t.updatedAt)) {
      loadEngineModels();
    }
    state.logs = data.logs || [];
    state.sprint = data.sprint || null;
    if (state.sprint?.id) rememberBoard(state.sprint, state.tasks.filter(t =>
      t.source === 'azure' && t.sprintId === state.sprint.id && t.inCurrentSprint !== false));
    state.config = data.config;
    state.dingtalkStatus = data.dingtalkStatus || state.dingtalkStatus;

    if (!preserveSelection || !state.tasks.some((t) => t.id === state.selectedId)) {
      state.selectedId = getInboxTasks()[0]?.id || null;
    }
    const prevDrawerStatus = state._lastDrawerStatus;
    const activeDrawerTask = state.drawerTaskId ? state.tasks.find((t) => t.id === state.drawerTaskId) : null;
    const inDrawerEdit = Boolean(
      state.drawerTaskId &&
      els.drawerPanel.contains(document.activeElement) &&
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) &&
      activeDrawerTask &&
      activeDrawerTask.status === prevDrawerStatus
    );
    state._lastDrawerStatus = activeDrawerTask?.status || null;
    const hasSettingsFocus =
      state.nav === 'settings' &&
      state.settingsTab === 'general' &&
      els.detailPane.contains(document.activeElement) &&
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    const protectSettingsDraft =
      !forceSettingsRender &&
      state.nav === 'settings' &&
      state.settingsTab === 'general' &&
      (state.settingsDirty || hasSettingsFocus || Boolean(state.settingsSheet));
    renderNav();
    if (state.nav === 'sprint' && state.sprintSwitching) return;
    if (protectSettingsDraft) {
      updateMacSettingsRowsInPlace();
    } else if (!inDrawerEdit || state.nav !== 'inbox') {
      renderDetail({ fromBackground: fromEvent });
    } else if (isActiveSearchComposing()) {
      state._pendingDetailRender = true;
    } else {
      renderDetail({ fromBackground: fromEvent });
    }
    if (state.drawerTaskId && !inDrawerEdit) {
      renderDrawer();
    }
  }

  async function loadAzureStatus() {
    try {
      state.azureStatus = await api('/api/azure/status');
      const activeTag = document.activeElement?.tagName;
      const isEditingSettings =
        state.nav === 'settings' &&
        (state.settingsDirty || activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT');
      if (state.nav === 'settings') {
        if (state.settingsTab === 'general' && !isEditingSettings && !state.settingsSheet) {
          renderDetail();
        } else {
          const azCard = document.getElementById('azSettingsCard');
          const hasAzInputFocus = Boolean(
            azCard &&
            azCard.contains(document.activeElement) &&
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
          );
          if (azCard && !hasAzInputFocus) {
            azCard.innerHTML = renderAzureSettingsCardInner();
            bindAzureSettingsCardActions();
          }
          updateMacSettingsRowsInPlace();
        }
      }
    } catch {
      // ignore
    }
  }

  let engineRequest = 0;
  async function loadEngineModels(force = false) {
    const request = ++engineRequest;
    const load = async (engine, cached = false) => {
      try {
        const r = await api('/api/engines/models?engine=' + engine + (force ? '&refresh=1' : cached ? '&cached=1' : ''));
        if (request !== engineRequest || !r[engine]) return false;
        state.engineModels[engine] = r[engine];
        const activeTag = document.activeElement?.tagName;
        const isEditing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag);
        const isEditingSettings = state.nav === 'settings' && (state.settingsDirty || isEditing || Boolean(state.settingsSheet));
        if (state.nav === 'settings' && state.settingsTab === 'general' && !isEditingSettings) {
          renderDetail();
        }
        if (state.drawerTaskId && !isEditing) {
          renderDrawer();
        }
        return r[engine];
      } catch { return false; }
    };
    const codex = async () => {
      if (!force) {
        const initial = await load('codex', true);
        if (request !== engineRequest || !initial?.cached) return initial;
      }
      return load('codex');
    };
    return (await Promise.all([load('agy'), codex()])).every(Boolean);
  }

  function engineHint(engine) {
    const info = state.engineModels[engine];
    return info?.status && info.status !== 'ready' ? info.message : '';
  }

  function getEngineFamilies(engine) {
    const bucket = state.engineModels?.[engine];
    if (Array.isArray(bucket?.families) && bucket.families.length > 0) {
      return bucket.families;
    }
    const models = Array.isArray(bucket?.models) ? bucket.models : [];
    return models.map((m) => ({
      id: m.id,
      label: m.label || m.id,
      defaultLevel: 'default',
      levels: [{ level: 'default', label: '默认', modelId: m.id, reasoningEffort: '' }],
    }));
  }

  function renderModelFamilyOptions(engine, selectedFamilyId = '') {
    const families = getEngineFamilies(engine);
    const items = [`<option value="" ${!selectedFamilyId ? 'selected' : ''}>自动（跟随本机）</option>`];
    for (const f of families) {
      items.push(`<option value="${esc(f.id)}" ${f.id === selectedFamilyId ? 'selected' : ''}>${esc(f.label)}</option>`);
    }
    return items.join('');
  }

  function renderModelLevelOptions(engine, selectedFamilyId = '', selectedLevel = '') {
    if (!selectedFamilyId) {
      return '<option value="" selected>默认</option>';
    }
    const fam = getEngineFamilies(engine).find((f) => f.id === selectedFamilyId);
    const levels = Array.isArray(fam?.levels) && fam.levels.length > 0
      ? fam.levels
      : [{ level: 'default', label: '默认', modelId: selectedFamilyId, reasoningEffort: '' }];
    const activeLevel = levels.some((l) => l.level === selectedLevel)
      ? selectedLevel
      : (fam?.defaultLevel && levels.some((l) => l.level === fam.defaultLevel) ? fam.defaultLevel : levels[0].level);
    return levels
      .map((l) => `<option value="${esc(l.level)}" ${l.level === activeLevel ? 'selected' : ''}>${esc(l.label)}</option>`)
      .join('');
  }

  function isModelIdForEngine(engine, modelId) {
    const id = String(modelId || '').trim();
    if (!id) return false;
    if (engine === 'codex') return !/^(?:gemini|claude)-/i.test(id);
    if (engine === 'agy') return !/^(?:gpt-|o[134](?:-|$)|codex-)/i.test(id);
    return true;
  }

  function inferFamilyAndLevelFromTask(engine, modelId, reasoningEffort) {
    const cleanModel = String(modelId || '').trim();
    if (!cleanModel || !isModelIdForEngine(engine, cleanModel)) {
      return { familyId: '', level: '' };
    }
    const families = getEngineFamilies(engine);
    for (const fam of families) {
      const levels = Array.isArray(fam.levels) ? fam.levels : [];
      if (engine === 'codex' && fam.id === cleanModel) {
        const cleanEff = String(reasoningEffort || '').trim().toLowerCase();
        const matchedLv = levels.find((l) => l.level === cleanEff);
        return {
          familyId: fam.id,
          level: matchedLv ? matchedLv.level : (fam.defaultLevel || levels[0]?.level || ''),
        };
      }
      const byModel = levels.find((l) => l.modelId === cleanModel);
      if (byModel) {
        return { familyId: fam.id, level: byModel.level };
      }
    }
    return { familyId: '', level: '' };
  }

  function getTaskEffectiveSelection(task) {
    const engine = state.engineDrafts[task.id] || task.engine || state.config?.defaultEngine || 'agy';
    const cleanEng = engine === 'codex' ? 'codex' : 'agy';
    let familyId = state.modelFamilyDrafts[task.id];
    let level = state.modelLevelDrafts[task.id];
    if (familyId === undefined) {
      if (!state.engineDrafts[task.id] || state.engineDrafts[task.id] === task.engine) {
        const inferred = inferFamilyAndLevelFromTask(cleanEng, task.model || state.engineModels[cleanEng]?.defaultModel, task.reasoningEffort);
        familyId = inferred.familyId;
        if (level === undefined) level = inferred.level;
      } else {
        familyId = '';
        level = '';
      }
    }
    const resolved = resolveSelectedModelPayload(cleanEng, familyId || '', level || '');
    return { engine: cleanEng, familyId: resolved.model ? familyId : '', level: level || '', ...resolved };
  }

  function resolveSelectedModelPayload(engine, familyId = '', level = '') {
    if (!familyId) return { model: '', reasoningEffort: '' };
    const fam = getEngineFamilies(engine).find((f) => f.id === familyId);
    if (!fam) return { model: '', reasoningEffort: '' };
    const levels = Array.isArray(fam.levels) ? fam.levels : [];
    const chosen = levels.find((l) => l.level === level)
      || levels.find((l) => l.level === fam.defaultLevel)
      || levels[0];
    return {
      model: chosen?.modelId || fam.id,
      reasoningEffort: chosen?.reasoningEffort || '',
    };
  }

  function renderModelOptions(engine, selectedModel = '') {
    const bucket = state.engineModels?.[engine] || { defaultModel: '', models: [] };

    const models = Array.isArray(bucket.models) ? bucket.models : [];
    const items = [`<option value="" ${!selectedModel ? 'selected' : ''}>自动（跟随本机）</option>`];
    if (selectedModel && !models.some(m => m.id === selectedModel)) {
      items.push(`<option value="${esc(selectedModel)}" selected disabled>原模型不可用，请重选</option>`);
    }
    for (const m of models) {
      items.push(`<option value="${esc(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>${esc(m.label || m.id)}</option>`);
    }
    return items.join('');
  }

  function hasArchive(task) {
    return task.status === 'archived' || Boolean(task.inboxArchive);
  }

  function getInboxTasks() {
    return state.tasks.filter((t) => t.inInbox && t.status !== 'archived');
  }

  function azStateClass(azState) {
    const s = String(azState || '').trim().toLowerCase();
    if (s === '完成' || s === 'done' || s === 'closed') return 's-done';
    if (s === '待测试' || s === 'test' || s === 'resolved') return 's-test';
    if (s === 'bug确认') return 's-bug';
    if (s === '进行中' || s === 'in progress' || s === 'committed') return 's-inprogress';
    if (s === 'approved') return 's-approved';
    return 's-todo';
  }

  function renderNav() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === state.nav);
    });
    const inboxCount = getInboxTasks().length;
    els.inboxBadge.textContent = String(inboxCount);
    els.inboxBadge.hidden = inboxCount === 0;
    const hasRunning = state.tasks.some((t) => t.status === 'running' || t.status === 'queued');
    els.runningDot.hidden = !hasRunning;
    if (els.updateDot) {
      els.updateDot.hidden = !state.updateInfo?.hasUpdate;
    }
  }

  function renderRepoPicker(task) {
    const repos = state.config?.repos || [];
    if (repos.length === 0) return '';
    const staleRepo = hasStaleBoundRepo(task);
    if (repos.length === 1 && !staleRepo) {
      const onlyRepo = resolveTaskRepo(task) || repos[0];
      return `<strong>${esc(onlyRepo.name)}</strong>`;
    }
    const resolvedId = staleRepo ? '' : (resolveTaskRepo(task)?.id || task.repoId || '');
    return `
      <div class="engine-select-wrap">
        <select class="engine-select repo-picker-select" id="repoSelect" aria-label="选择目标仓库" title="选择 AI 要扫描/开发的本地仓库">
          ${staleRepo ? '<option value="" selected disabled>原仓库已移除，请重选</option>' : ''}
          ${repos.map((r) => `<option value="${esc(r.id)}" ${r.id === resolvedId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
        </select>
        <svg class="engine-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="6 9 12 15 18 9"></polyline>
        </svg>
      </div>
    `;
  }

  // 共用任务交互绑定（钉钉详情主区 & 待办右侧抽屉共用）
  function bindRichTaskActions(root, task, { inDrawer = false, onReRender } = {}) {
    const analysis = task.analysis || task.investigation;
    const q = (sel) => root.querySelector(sel);

    const backBtn = q('#backToBoardBtn');
    if (backBtn) {
      backBtn.onclick = () => {
        state.fromBoard = false;
        renderDetail();
      };
    }

    const copySummaryBtn = q('#copySummaryBtn');
    if (copySummaryBtn) {
      copySummaryBtn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ok = await copyText(`${task.title}\n\n${task.summary}`);
        toast(ok ? '已复制标题与需求摘要' : '复制失败，请手动选中后按 ⌘C', ok ? 'info' : 'error');
      };
    }

    const reuseNote = q('#reuseDevelopmentNote');
    if (reuseNote) {
      reuseNote.checked = !state.skipPriorNote.has(task.id);
      reuseNote.onchange = () => reuseNote.checked ? state.skipPriorNote.delete(task.id) : state.skipPriorNote.add(task.id);
    }
    const constraintInput = q('#constraintInput');
    if (constraintInput) {
      constraintInput.addEventListener('input', () => {
        state.constraintDrafts[task.id] = constraintInput.value;
      });
    }

    const engineSelect = q('#engineSelect');
    const familySelect = q('#modelFamilySelect');
    const levelSelect = q('#modelLevelSelect');
    const syncLevelControl = (eng, famId, preferredLevel = '') => {
      if (!levelSelect) return;
      levelSelect.innerHTML = renderModelLevelOptions(eng, famId, preferredLevel);
      levelSelect.disabled = !famId || levelSelect.options.length <= 1;
      levelSelect.closest('.picker-pill')?.classList.toggle('is-disabled', levelSelect.disabled);
    };
    if (engineSelect) {
      engineSelect.onchange = () => {
        const nextEng = engineSelect.value === 'codex' ? 'codex' : 'agy';
        state.engineDrafts[task.id] = nextEng;
        if (q('#engineHint')) q('#engineHint').textContent = engineHint(nextEng);
        state.modelFamilyDrafts[task.id] = '';
        state.modelLevelDrafts[task.id] = '';
        delete state.modelDrafts[task.id];
        if (familySelect) {
          familySelect.innerHTML = renderModelFamilyOptions(nextEng, '');
        }
        syncLevelControl(nextEng, '', '');
        void showQuota();
      };
    }
    if (familySelect) {
      familySelect.onchange = () => {
        const curEng = engineSelect?.value === 'codex'
          ? 'codex'
          : ((state.engineDrafts[task.id] || task.engine || state.config?.defaultEngine) === 'codex' ? 'codex' : 'agy');
        const famId = familySelect.value;
        state.engineDrafts[task.id] = curEng;
        state.modelFamilyDrafts[task.id] = famId;
        state.modelLevelDrafts[task.id] = '';
        syncLevelControl(curEng, famId, '');
        void showQuota();
        if (levelSelect) {
          state.modelLevelDrafts[task.id] = levelSelect.value;
        }
      };
    }
    if (levelSelect) {
      levelSelect.onchange = () => {
        state.modelLevelDrafts[task.id] = levelSelect.value;
      };
    }

    const repoSelect = q('#repoSelect');
    if (repoSelect) {
      repoSelect.onchange = async () => {
        const prevRepoId = task.repoId;
        const nextRepoId = repoSelect.value;
        task.repoId = nextRepoId;
        try {
          await api(`/api/tasks/${encodeURIComponent(task.id)}/repo`, {
            method: 'POST',
            body: JSON.stringify({ repoId: nextRepoId }),
          });
          delete state.planDrafts[task.id];
          delete state.planDraftVersions[task.id];
          await loadState(true);
        } catch (err) {
          task.repoId = prevRepoId;
          repoSelect.value = prevRepoId;
          toast(err.message, 'error');
        }
      };
    }

    const persistPlanDraft = async (steps) => {
      const cleaned = steps.map((s) => String(s || '').trim()).filter(Boolean);
      if (cleaned.length > MAX_PLAN_STEPS) {
        toast(`建议方案最多支持 ${MAX_PLAN_STEPS} 个步骤，请合并部分步骤后再保存`, 'error');
        return false;
      }
      const hintEl = q('#planSaveHint');
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/plan`, {
          method: 'POST',
          body: JSON.stringify({ plan: cleaned }),
        });
        task.plan = Array.isArray(res?.task?.plan) ? res.task.plan : cleaned;
        delete state.planDrafts[task.id];
        if (hintEl) {
          hintEl.textContent = '已保存';
          setTimeout(() => {
            if (hintEl.textContent === '已保存') hintEl.textContent = '';
          }, 1800);
        }
        return true;
      } catch (err) {
        toast(err.message, 'error');
        return false;
      }
    };

    const planEditor = q('#planEditor');
    if (planEditor) {
      const getCurrentPlan = () => Array.isArray(state.planDrafts[task.id])
        ? [...state.planDrafts[task.id]]
        : (Array.isArray(task.plan) ? [...task.plan] : []);

      const editFirstBtn = q('#editFirstStepBtn');
      if (editFirstBtn) {
        editFirstBtn.onclick = () => {
          state.editingPlanKey = `${task.id}:0`;
          if (!Array.isArray(state.planDrafts[task.id])) {
            state.planDrafts[task.id] = getCurrentPlan();
            state.planDraftVersions[task.id] = task.planVersion || 1;
          }
          onReRender?.();
          const input = root.querySelector('.plan-edit-input[data-plan-idx="0"]');
          if (input) {
            autoSizeTextarea(input);
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
          }
        };
      }

      // 阅读态点击某一步切入编辑态
      planEditor.querySelectorAll('[data-plan-edit]').forEach((viewEl) => {
        viewEl.onclick = () => {
          const idx = Number(viewEl.dataset.planEdit);
          state.editingPlanKey = `${task.id}:${idx}`;
          if (!Array.isArray(state.planDrafts[task.id])) {
            state.planDrafts[task.id] = getCurrentPlan();
            state.planDraftVersions[task.id] = task.planVersion || 1;
          }
          onReRender?.();
          const input = root.querySelector(`.plan-edit-input[data-plan-idx="${idx}"]`);
          if (input) {
            autoSizeTextarea(input);
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
          }
        };
      });

      // 编辑态输入、失焦自动保存并切回阅读态（不打断抽屉内其他按钮点击或新聚焦输入框）
      planEditor.querySelectorAll('.plan-edit-input').forEach((ta) => {
        autoSizeTextarea(ta);
        const idx = Number(ta.dataset.planIdx);
        ta.addEventListener('input', () => {
          autoSizeTextarea(ta);
          const steps = getCurrentPlan();
          steps[idx] = ta.value;
          state.planDrafts[task.id] = steps;
          state.planDraftVersions[task.id] = task.planVersion || 1;
        });
        ta.addEventListener('keydown', (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            ta.blur();
          }
        });
        ta.addEventListener('blur', async (e) => {
          const nextEl = e.relatedTarget;
          const steps = getCurrentPlan();
          steps[idx] = ta.value;
          state.planDrafts[task.id] = steps;
          state.planDraftVersions[task.id] = task.planVersion || 1;
          if (state.editingPlanKey === `${task.id}:${idx}`) {
            state.editingPlanKey = null;
          }
          if (
            nextEl &&
            (nextEl.closest('#developBtn') || nextEl.closest('#analyzeBtn') || nextEl.closest('[data-plan-del]'))
          ) {
            return;
          }
          const movedToInteractiveInDrawer = Boolean(
            nextEl &&
            els.drawerPanel?.contains(nextEl) &&
            nextEl.closest('button, summary, a, input, textarea, select, [data-plan-edit]')
          );
          await persistPlanDraft(steps);
          const activeNow = document.activeElement;
          const hasActiveDrawerField = Boolean(
            activeNow &&
            els.drawerPanel?.contains(activeNow) &&
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeNow.tagName)
          );
          if (!movedToInteractiveInDrawer && !hasActiveDrawerField && !state.editingPlanKey) {
            onReRender?.();
          }
        });
      });

      planEditor.querySelectorAll('[data-plan-del]').forEach((btn) => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.planDel);
          const steps = getCurrentPlan().filter((_, i) => i !== idx);
          state.planDrafts[task.id] = steps;
          state.editingPlanKey = null;
          await persistPlanDraft(steps);
          onReRender?.();
        };
      });

      const includeNote = q('#includeNote');
      if (includeNote) includeNote.onclick = async () => {
        const steps = getCurrentPlan();
        if (!steps.includes(task.constraintNote) && await persistPlanDraft([...steps, task.constraintNote])) onReRender?.();
      };
      const addBtn = q('#addPlanStepBtn');
      if (addBtn) {
        addBtn.onclick = () => {
          if (getCurrentPlan().length >= MAX_PLAN_STEPS) {
            toast(`建议方案最多支持 ${MAX_PLAN_STEPS} 个步骤`, 'error');
            return;
          }
          const nextSteps = [...getCurrentPlan(), ''];
          const newIdx = nextSteps.length - 1;
          state.planDrafts[task.id] = nextSteps;
          state.editingPlanKey = `${task.id}:${newIdx}`;
          onReRender?.();
          const input = root.querySelector(`.plan-edit-input[data-plan-idx="${newIdx}"]`);
          if (input) {
            autoSizeTextarea(input);
            input.focus();
          }
        };
      }
    }

    const triggerAuthorize = async (mode) => {
      if (state.pendingAction) return;
      state.pendingAction = true;
      try {
        const effSel = getTaskEffectiveSelection(task);
        const chosenEngine = q('#engineSelect')?.value || effSel.engine;
        const chosenFam = q('#modelFamilySelect')?.value ?? effSel.familyId;
        const chosenLv = q('#modelLevelSelect')?.value ?? effSel.level;
        const resolved = resolveSelectedModelPayload(chosenEngine, chosenFam, chosenLv);
        const chosenModel = resolved.model || (chosenEngine === effSel.engine ? effSel.model : '');
        const reasoningEffort = resolved.reasoningEffort || (chosenEngine === effSel.engine && !chosenFam ? effSel.reasoningEffort : '');
        const chosenRepo = q('#repoSelect')?.value || resolveTaskRepo(task)?.id || task.repoId;
        const composerText = q('#convInlineInput')?.value?.trim() || state.convInputDrafts[task.id]?.trim() || '';
        const note = mode === 'analyze' && composerText
          ? composerText
          : (state.constraintDrafts[task.id] ?? task.constraintNote ?? '');
        const latestPlan = Array.isArray(state.planDrafts[task.id])
          ? state.planDrafts[task.id].map((s) => String(s || '').trim()).filter(Boolean)
          : (task.plan || []);
        if (mode === 'develop' && latestPlan.length > MAX_PLAN_STEPS) {
          toast(`建议方案最多支持 ${MAX_PLAN_STEPS} 个步骤，请合并部分步骤后再保存`, 'error');
          return;
        }
        const payload = {
          mode,
          engine: chosenEngine,
          model: chosenModel,
          planning: planModes.has(task.id),
          automatic: !chosenModel,
          reasoningEffort,
          repoId: chosenRepo,
          ...(mode === 'analyze' ? { constraintNote: note } : { developmentNote: [q('#reuseDevelopmentNote')?.checked && task.developmentNote, composerText].filter(Boolean).join('\n') }),
        };
        if (mode === 'develop') {
          payload.plan = latestPlan;
        }
        const r = await api(`/api/tasks/${encodeURIComponent(task.id)}/authorize`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        delete state.planDrafts[task.id];
        delete state.planDraftVersions[task.id];
        delete state.engineDrafts[task.id];
        state.skipPriorNote.delete(task.id);
        delete state.convInputDrafts[task.id];
        if (mode === 'analyze') {
          delete state.convCacheByTask[task.id];
        }
        if (r.queued) {
          toast(`当前并发已满，已加入排队（第 ${r.queuePosition || 1} 位），前序完成后自动启动`);
        } else {
          toast(mode === 'analyze' ? `已让 ${chosenEngine.toUpperCase()} 只读查代码并拟定方案` : `已确认开发，${chosenEngine.toUpperCase()} 正在隔离分支执行`);
        }
        await loadState(true);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.pendingAction = false;
      }
    };

    const autoBtn = q('#retryAutomatic');
    if (autoBtn) autoBtn.onclick = () => {
      familySelect.value = '';
      familySelect.onchange();
      triggerAuthorize('analyze');
    };
    const analyzeBtn = q('#analyzeBtn');
    if (analyzeBtn) analyzeBtn.onclick = () => triggerAuthorize('analyze');
    const developBtn = q('#developBtn');
    if (developBtn) developBtn.onclick = () => triggerAuthorize('develop');

    const toggleInbox = async (add) => {
      try {
        task.inInbox = add;
        if (!add && inDrawer) closeDrawer();
        render();
        await api(`/api/tasks/${encodeURIComponent(task.id)}/inbox`, {
          method: 'POST',
          body: JSON.stringify({ inInbox: add }),
        });
        toast(add ? '已加入待办（左侧「待办」可见）' : '已移出待办');
        await loadState(true);
      } catch (err) {
        task.inInbox = !add;
        render();
        toast(err.message, 'error');
      }
    };
    const addInboxBtn = q('#addInboxBtn');
    if (addInboxBtn) addInboxBtn.onclick = () => toggleInbox(true);
    const removeInboxBtn = q('#removeInboxBtn');
    if (removeInboxBtn) removeInboxBtn.onclick = () => toggleInbox(false);

    const correctBtn = q('#correctBtn');
    if (correctBtn) {
      correctBtn.onclick = () => {
        if (inDrawer && state.drawerMode === 'inbox') {
          state.drawerTabByTask[task.id] = 'chat';
          onReRender?.();
          const inpNow = document.getElementById('convInlineInput');
          if (inpNow && !inpNow.disabled) inpNow.focus();
          return;
        }
        const chosenEngine = q('#engineSelect')?.value || task.engine || 'agy';
        const chosenFam = q('#modelFamilySelect')?.value ?? state.modelFamilyDrafts[task.id] ?? '';
        const chosenLv = q('#modelLevelSelect')?.value ?? state.modelLevelDrafts[task.id] ?? '';
        const { model, reasoningEffort } = resolveSelectedModelPayload(chosenEngine, chosenFam, chosenLv);
        openCorrectModal(task, {
          engine: chosenEngine,
          model,
          reasoningEffort,
          repoId: q('#repoSelect')?.value || resolveTaskRepo(task)?.id || task.repoId,
        });
      };
    }

    const doFinish = async (reason) => {
      try {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/finish`, {
          method: 'POST',
          body: JSON.stringify({ reason }),
        });
        toast('待办已归档，原平台状态未修改');
        state.fromBoard = false;
        if (inDrawer) closeDrawer();
        await loadState(false);
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    const finishBtn = q('#finishBtn');
    if (finishBtn) finishBtn.onclick = () => doFinish(task.status === 'pending_review' ? '确认完成' : '已结束');
    const endBtn = q('#endBtn');
    if (endBtn) endBtn.onclick = () => doFinish('已结束');

    const unarchiveBtn = q('#unarchiveBtn');
    if (unarchiveBtn) {
      unarchiveBtn.onclick = async () => {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/unarchive`, { method: 'POST' });
        toast('已还原');
        await loadState(true);
      };
    }

    const stopBtn = q('#stopBtn');
    if (stopBtn) {
      stopBtn.onclick = async () => {
        try {
          const r = await api(`/api/tasks/${encodeURIComponent(task.id)}/stop`, { method: 'POST' });
          toast(r.canceledQueue ? '已取消排队' : '已停止任务，已有改动已保留');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const toggleDiffBtn = q('#toggleDiffBtn');
    if (toggleDiffBtn) {
      toggleDiffBtn.onclick = () => {
        if (state.expandedDiffIds.has(task.id)) state.expandedDiffIds.delete(task.id);
        else state.expandedDiffIds.add(task.id);
        onReRender?.();
      };
    }

    const copyBranchBtn = q('#copyBranchBtn');
    if (copyBranchBtn) {
      copyBranchBtn.onclick = async () => {
        const ok = await copyText(task.pr.branch);
        toast(ok ? `已复制分支：${task.pr.branch}` : '复制失败，请手动选中后按 ⌘C', ok ? 'info' : 'error');
      };
    }
  }

  function openCorrectModal(task, overrides = {}) {
    const isPr = task.status === 'pending_review' && task.pr;
    openModal({
      title: '纠正 AI',
      desc: isPr
        ? '填写需要修改的地方，提交后切回方案区，再次点「确认开发」即可在原分支追加改动。'
        : '指出 AI 找错的位置或遗漏的逻辑，AI 会带着你的纠正立即重新只读查代码、重新给方案。',
      withInput: true,
      placeholder: '例如：看错项目了，实际逻辑在订单服务里 / 漏了旧状态兼容判断...',
      confirmText: isPr ? '生成修订方案' : '纠正并重查',
      onConfirm: async (feedback) => {
        try {
          const chosenEngine = overrides.engine || task.engine || 'agy';
          const chosenModel = overrides.model || '';
          const chosenEffort = overrides.reasoningEffort || '';
          const chosenRepo = overrides.repoId || task.repoId;
          const r = await api(`/api/tasks/${encodeURIComponent(task.id)}/correct`, {
            method: 'POST',
            body: JSON.stringify({ feedback, planning: planModes.has(task.id), engine: chosenEngine, model: chosenModel, automatic: !chosenModel, reasoningEffort: chosenEffort, repoId: chosenRepo }),
          });
          toast(
            r.mode === 'revise_pr'
              ? '已生成修订方案，请确认开发'
              : (r.queued ? `已加入排队（第 ${r.queuePosition || 1} 位），前序完成后重查` : '已按纠正意见让 AI 重新查代码')
          );
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    });
  }

  // ============ 待办全宽 3 列任务看板（方案 A） ============
  function renderInboxBoard() {
    const allInbox = getInboxTasks();
    const dtCount = allInbox.filter((t) => t.source !== 'azure').length;
    const azCount = allInbox.filter((t) => t.source === 'azure').length;
    const repos = state.config?.repos || [];

    let filtered = allInbox;
    if (state.inboxSource === 'dingtalk') filtered = filtered.filter((t) => t.source !== 'azure');
    else if (state.inboxSource === 'azure') filtered = filtered.filter((t) => t.source === 'azure');

    if (state.inboxRepo !== 'all') {
      filtered = filtered.filter((t) => t.repoId === state.inboxRepo);
    }

    const q = state.inboxSearch.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q) ||
          (t.submitter || '').toLowerCase().includes(q) ||
          (t.assignee || '').toLowerCase().includes(q)
      );
    }

    const colTodo = filtered.filter((t) => !['queued', 'running', 'failed', 'plan_ready', 'pending_review'].includes(t.status));
    const colRunning = filtered.filter((t) => t.status === 'queued' || t.status === 'running' || t.status === 'failed');
    const colDone = filtered.filter((t) => t.status === 'plan_ready' || t.status === 'pending_review');

    const dtConnected = Boolean(state.dingtalkStatus?.connected);
    const syncText = state.dingtalkStatus?.loggedIn && state.config?.dingtalk?.syncMode === 'manual' ? '已登录 · 手动同步' : dtConnected ? (state.config?.dingtalk?.syncMode === 'polling' ? '已同步 · 轮询中' : '已同步') : '未连接钉钉';
    const syncDot = dtConnected ? 'dot-green' : 'dot-gray';

    const cardHtml = (t, colKey) => {
      const isAz = t.source === 'azure';
      const laneClass = colKey === 'running' ? 'is-lane-running' : (colKey === 'done' ? 'is-lane-done' : 'is-lane-todo');
      const srcClass = isAz ? 'is-azure' : 'is-dingtalk';
      const selectedClass = state.drawerTaskId === t.id && state.drawerMode === 'inbox' ? 'is-selected' : '';
      const azSubType = t.shortType || 'Task';
      const srcBadge = isAz
        ? `<span class="src-badge ${azSubType === 'Bug' ? 'azure-bug' : 'azure'}">迭代 · ${esc(azSubType)}</span>`
        : `<span class="src-badge dingtalk">${ICON_DING_PLANE}<span>钉钉</span></span>`;
      const person = t.assignee || t.submitter || '未知';
      const repoName = getRepoName(t.repoId, t);

      let rightChip = '';
      let extraBodyHtml = '';
      let footRightHtml = `<time class="kanban-card-time">${esc(formatShortClock(t.updatedAt) || relTime(t.updatedAt))}</time>`;

      if (colKey === 'todo') {
        if (t.highRisk) {
          rightChip = `<span class="kanban-state-chip is-danger">高风险拦截</span>`;
          footRightHtml = `<button class="kanban-btn" data-card-finish="${esc(t.id)}" type="button">结束</button>`;
        } else {
          rightChip = `<span class="kanban-state-chip is-todo">待分析</span>`;
          footRightHtml = `
            <time class="kanban-card-time">${esc(formatShortClock(t.updatedAt) || relTime(t.updatedAt))}</time>
            <button class="kanban-btn primary is-compact-btn" data-card-analyze="${esc(t.id)}" type="button">启动 AI</button>
          `;
        }
      } else if (colKey === 'running') {
        if (t.status === 'queued') {
          rightChip = `<span class="kanban-state-chip is-running" data-stage-id="${esc(t.id)}">${esc(t.runStage || '排队中')}</span>`;
          footRightHtml = `<button class="kanban-btn is-compact-btn" data-card-stop="${esc(t.id)}" type="button">取消排队</button>`;
        } else if (t.status === 'running') {
          const startedIso = getRunningStartIso(t);
          const shortStage = String(t.runStage || '正在分析代码').replace(/…|\.\.\.$/g, '');
          rightChip = `<span class="kanban-state-chip is-running" data-stage-id="${esc(t.id)}">${esc(shortStage)}</span>`;
          footRightHtml = `
            <span class="kanban-card-time" data-elapsed-since="${esc(startedIso || '')}">${formatElapsed(startedIso)}</span>
            <button class="kanban-btn danger is-compact-btn" data-card-stop="${esc(t.id)}" type="button">中止</button>
          `;
        } else {
          rightChip = `<span class="kanban-state-chip is-danger">执行失败</span>`;
          if (t.lastError) {
            extraBodyHtml = `<div class="kanban-error-line">${esc(t.lastError)}</div>`;
          }
          footRightHtml = `<button class="kanban-btn primary is-compact-btn" data-card-analyze="${esc(t.id)}" type="button">重试</button>`;
        }
      } else if (t.status === 'pending_review' && t.pr) {
        rightChip = `<span class="kanban-state-chip is-done">${esc(t.pr.testSummary?.includes('通过') ? '单测通过' : '待审')} · PR #${esc(t.pr.number)}</span>`;
        footRightHtml = `
          <time class="kanban-card-time">${esc(formatShortClock(t.updatedAt) || relTime(t.updatedAt))}</time>
          <button class="kanban-btn primary is-compact-btn" data-card-finish="${esc(t.id)}" data-finish-reason="确认完成" type="button">验收</button>
        `;
      } else {
        rightChip = `<span class="kanban-state-chip is-plan">待确认方案${t.planVersion > 1 ? ` v${t.planVersion}` : ''}</span>`;
        footRightHtml = `
          <time class="kanban-card-time">${esc(formatShortClock(t.updatedAt) || relTime(t.updatedAt))}</time>
          ${!t.highRisk ? `<button class="kanban-btn is-compact-btn" data-card-correct="${esc(t.id)}" type="button">纠正</button>` : ''}
          <button class="kanban-btn primary is-compact-btn" data-card-open="${esc(t.id)}" type="button">查看方案</button>
        `;
      }

      if (t.externalNotice) {
        extraBodyHtml += `<div class="correction-note" style="margin-top:4px;padding:6px 9px;font-size:11.5px;line-height:1.4">${esc(t.externalNotice)}</div>`;
      }

      return `
        <div class="kanban-card ${srcClass} ${laneClass} ${selectedClass}" data-inbox-card="${esc(t.id)}" role="button" tabindex="0">
          <div class="kanban-card-top">
            <div class="kanban-card-top-left">${srcBadge}</div>
            ${rightChip}
          </div>
          <div class="kanban-card-title">${esc(t.title)}</div>
          <div class="kanban-card-repo-row">
            <span class="kanban-repo-inline">${ICON_FOLDER_MINI}<span>${esc(repoName || '未选项目')}</span></span>
            <span class="kanban-card-id">${esc(t.id)}</span>
          </div>
          ${extraBodyHtml}
          <div class="kanban-card-foot">
            <div class="kanban-foot-left">${renderPersonBadge(person, { compact: true })}</div>
            <div class="kanban-foot-actions">${footRightHtml}</div>
          </div>
        </div>
      `;
    };

    const colHtml = (title, dotColor, items, colKey, emptyText) => `
      <section class="kanban-col" data-kanban-col="${colKey}">
        <div class="kanban-col-head">
          <span class="kanban-col-title"><span class="col-color-dot" style="background:${dotColor}"></span>${title}</span>
          <span class="kanban-col-count">${items.length}</span>
        </div>
        <div class="kanban-col-body">
          ${items.length ? items.map((t) => cardHtml(t, colKey)).join('') : `<div class="kanban-empty">${emptyText}</div>`}
        </div>
      </section>
    `;

    els.detailPane.innerHTML = `
      <div class="inbox-board-page">
        <header class="unified-top-header">
          <div class="unified-header-left">
            <h1 class="unified-page-title">待办</h1>
            <div class="inbox-source-seg" id="inboxSourceSeg">
              <button type="button" data-isrc="all" class="${state.inboxSource === 'all' ? 'active' : ''}">全部 ${allInbox.length}</button>
              <button type="button" data-isrc="dingtalk" class="${state.inboxSource === 'dingtalk' ? 'active' : ''}">钉钉 ${dtCount}</button>
              <button type="button" data-isrc="azure" class="${state.inboxSource === 'azure' ? 'active' : ''}">迭代 ${azCount}</button>
            </div>
          </div>
          <div class="unified-header-right">
            <div class="inbox-search-box">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="8"></circle>
                <path d="m21 21-4.3-4.3"></path>
              </svg>
              <input id="inboxSearchInput" type="text" value="${esc(state.inboxSearch)}" placeholder="搜索任务标题或编号..." autocomplete="off" />
            </div>
            <select class="board-select" id="inboxRepoSelect" aria-label="按项目筛选">
              <option value="all">全部项目</option>
              ${repos.map((r) => `<option value="${esc(r.id)}" ${state.inboxRepo === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
            </select>
            <span class="sync-pill"><span class="status-dot ${syncDot}"></span>${esc(syncText)}</span>
            <button class="archive-jump-btn" id="jumpArchiveBtn" type="button" title="查看归档记录">归档</button>
          </div>
        </header>

        <div class="inbox-kanban">
          ${colHtml('待处理', '#5962ee', colTodo, 'todo', '没有待启动的任务')}
          ${colHtml('执行中', '#359ef5', colRunning, 'running', '当前没有执行中或失败的任务')}
          ${colHtml('已完成', '#16bb90', colDone, 'done', '还没有已出方案或待审 PR 的任务')}
        </div>
      </div>
    `;

    document.getElementById('jumpArchiveBtn').onclick = () => {
      state.nav = 'settings';
      state.settingsTab = 'archived';
      closeDrawer();
      render();
    };

    els.detailPane.querySelectorAll('#inboxSourceSeg button').forEach((btn) => {
      btn.onclick = () => {
        state.inboxSource = btn.dataset.isrc;
        renderInboxBoard();
      };
    });

    const repoSel = document.getElementById('inboxRepoSelect');
    repoSel.onchange = () => {
      state.inboxRepo = repoSel.value;
      renderInboxBoard();
    };

    bindComposingSearchInput('inboxSearchInput', 'inboxSearch', renderInboxBoard);

    // 点击卡片打开右侧抽屉
    els.detailPane.querySelectorAll('[data-inbox-card]').forEach((card) => {
      const id = card.dataset.inboxCard;
      card.addEventListener('click', () => openDrawer(id, 'inbox'));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDrawer(id, 'inbox');
        }
      });
    });

    // 卡片内快捷按钮（阻止冒泡避免重复打开抽屉）
    els.detailPane.querySelectorAll('[data-card-open]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDrawer(btn.dataset.cardOpen, 'inbox');
      });
    });

    els.detailPane.querySelectorAll('[data-card-analyze]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.cardAnalyze;
        const tk = state.tasks.find((x) => x.id === id);
        if (!tk) return;
        if ((state.config?.repos || []).length === 0) {
          toast('请先在「设置 → 本地仓库映射」添加至少一个项目仓库', 'error');
          return;
        }
        const targetRepoId = resolveTaskRepo(tk)?.id || tk.repoId;
        const effSel = getTaskEffectiveSelection(tk);
        try {
          const r = await api(`/api/tasks/${encodeURIComponent(id)}/authorize`, {
            method: 'POST',
            body: JSON.stringify({
              mode: 'analyze',
              engine: effSel.engine,
              model: effSel.model || '',
              automatic: !effSel.model && (state.modelFamilyDrafts[id] === '' || Boolean(tk.model)),
              reasoningEffort: effSel.reasoningEffort || '',
              repoId: targetRepoId,
            }),
          });
          delete state.engineDrafts[id];
          toast(r.queued ? `当前并发已满，已加入排队（第 ${r.queuePosition || 1} 位）` : '已启动 AI 只读查代码并拟定方案');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    els.detailPane.querySelectorAll('[data-card-stop]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const r = await api(`/api/tasks/${encodeURIComponent(btn.dataset.cardStop)}/stop`, { method: 'POST' });
          toast(r.canceledQueue ? '已取消排队' : '已停止任务，已有改动已保留');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    els.detailPane.querySelectorAll('[data-card-correct]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.cardCorrect;
        const tk = state.tasks.find((x) => x.id === id);
        if (tk) {
          state.drawerTabByTask[id] = 'chat';
          openDrawer(id, 'inbox');
          const inpNow = document.getElementById('convInlineInput');
          if (inpNow && !inpNow.disabled) inpNow.focus();
        }
      });
    });

    els.detailPane.querySelectorAll('[data-card-finish]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.cardFinish;
        const reason = btn.dataset.finishReason || '已结束';
        try {
          await api(`/api/tasks/${encodeURIComponent(id)}/finish`, {
            method: 'POST',
            body: JSON.stringify({ reason }),
          });
          toast('待办已归档，原平台状态未修改');
          if (state.drawerTaskId === id) closeDrawer();
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  // ============ 右侧滑出抽屉（待办任务完整三层抽屉 & 迭代卡片抽屉） ============
  function closeDrawer() {
    closeImageLightbox({ restoreFocus: false });
    state.drawerTaskId = null;
    state.drawerMode = null;
    state.editingPlanKey = null;
    state._lastDrawerStatus = null;
    state._drawerScrollKey = '';
    els.drawerBackdrop.hidden = true;
    els.drawerPanel.classList.remove('drawer-wide');
    els.drawerPanel.innerHTML = '';
    els.detailPane
      .querySelectorAll('.kanban-card.is-selected, .dt-row.is-selected, .az-card.is-selected, .swim-pbi-cell.is-selected')
      .forEach((c) => c.classList.remove('is-selected'));
  }

  function openDrawer(taskId, mode = 'sprint') {
    state.sprintTab = 'detail';
    state.drawerTaskId = taskId;
    state.drawerMode = mode;
    state.editingPlanKey = null;
    const task = state.tasks.find((t) => t.id === taskId);
    state._lastDrawerStatus = task?.status || null;
    renderDrawer();
    if (state.nav === 'inbox') {
      els.detailPane.querySelectorAll('.kanban-card').forEach((c) => {
        c.classList.toggle('is-selected', c.dataset.inboxCard === taskId && mode === 'inbox');
      });
    } else if (state.nav === 'dingtalk') {
      els.detailPane.querySelectorAll('.dt-row').forEach((r) => {
        r.classList.toggle('is-selected', r.dataset.dtRow === taskId && mode === 'dingtalk');
      });
    } else if (state.nav === 'sprint') {
      els.detailPane.querySelectorAll('[data-drawer-id]').forEach((el) => {
        el.classList.toggle('is-selected', el.dataset.drawerId === taskId);
      });
    }
  }

  const planModes = new Set();
  const quotaCache = new Map();
  let quotaRequest = 0;
  async function showQuota() {
    const el = document.getElementById('modelQuota');
    const engine = document.getElementById('engineSelect')?.value;
    if (!el || !engine) return;
    const model = document.getElementById('modelFamilySelect')?.value;
    const request = ++quotaRequest;
    let data = quotaCache.get(engine);
    if (!data || Date.now() - data.at > 60000) {
      const result = await api('/api/engines/quota?engine=' + engine).catch(() => ({ windows: [] }));
      if (request !== quotaRequest || !el.isConnected) return;
      data = { windows: result.windows || [], at: Date.now() };
      quotaCache.set(engine, data);
    }
    const group = engine === 'codex' ? 'Codex' : !model ? '' : /^gemini/i.test(model) ? 'Gemini' : 'Claude/GPT';
    const rows = data.windows.filter(w => !group || w.group === group);
    el.replaceChildren();
    if (!rows.length) el.textContent = '额度暂不可用';
    for (const w of rows) {
      const tag = document.createElement('span');
      tag.textContent = (group ? '' : w.group + ' ') + w.label + ' ' + w.remaining + '%';
      tag.className = w.remaining < 10 ? 'quota-red' : w.remaining < 30 ? 'quota-amber' : '';
      tag.title = w.group + ' 剩余 ' + w.remaining + '%' + (w.reset ? ' · 恢复于 ' + new Date(w.reset).toLocaleString() : '') +
        ' · 更新于 ' + new Date(data.at).toLocaleTimeString();
      el.append(tag);
    }
  }

  function streamEvent(type, packet) {
    const task = state.tasks.find(t => t.id === packet.taskId);
    if (!task || task.activeRunId !== packet.runId) return;
    const visible = state.drawerTaskId === task.id;
    if (type === 'input') {
      task.canSteer = packet.enabled;
      if (visible) {
        const button = document.getElementById('followupBtn');
        if (button) button.disabled = !packet.enabled;
      }
    } else if (type === 'delta') {
      if (packet.sequence <= task.streamSequence) return;
      task.streamSequence = packet.sequence;
      task.streamText = ((task.streamText || '') + packet.delta).slice(-32000);
      const box = visible && document.getElementById('streamReply');
      if (box && !box.dataset.pending) {
        box.dataset.pending = '1';
        requestAnimationFrame(() => {
          delete box.dataset.pending;
          if (!box.isConnected) return;
          const area = box.closest('.chat-stream');
          const follow = area && area.scrollHeight - area.scrollTop - area.clientHeight < 100;
          box.textContent = task.streamText;
          if (follow) area.scrollTop = area.scrollHeight;
        });
      }
    } else {
      delete state.convCacheByTask[task.id];
      if (visible) void ensureTaskConversationLoaded(task);
    }
  }

  function renderInboxDrawer(task) {
    els.drawerPanel.classList.add('drawer-wide');
    const st = statusInfo(task);
    const isAz = task.source === 'azure';
    const person = task.assignee || task.submitter || '未知';
    const effSel = getTaskEffectiveSelection(task);
    const engineVal = effSel.engine;
    const isBusy = task.status === 'running' || task.status === 'queued';
    const hasExistingResult = Boolean(task.analysisReady || (task.status === 'pending_review' && task.pr));
    const isStarterStage = !hasExistingResult && !(task.conversationCount > 0) && !isBusy;

    void ensureTaskConversationLoaded(task);

    const stageBucket = isStarterStage ? 'start' : 'active';
    const originStateKey = `${task.id}:${stageBucket}`;
    const originOpen = state.originOpenByTask[originStateKey] !== undefined
      ? Boolean(state.originOpenByTask[originStateKey])
      : isStarterStage;
    const { allImages: originImages } = collectTaskImages(task);
    const originImgBadge = originImages.length > 0
      ? `<span class="chat-origin-pic-badge"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/></svg>${originImages.length} 张截图</span>`
      : '';

    const azSubType = task.shortType || 'Task';
    const srcChipHtml = isAz
      ? `<span class="src-badge ${azSubType === 'Bug' ? 'azure-bug' : 'azure'}">迭代 · ${esc(azSubType)}</span>`
      : `<span class="src-badge dingtalk">${ICON_DING_PLANE}<span>钉钉</span></span>`;

    const headChipCls = task.status === 'pending_review'
      ? 'is-done'
      : (task.status === 'failed' || task.highRisk ? 'is-danger' : (task.status === 'plan_ready' ? 'is-plan' : (isBusy ? 'is-running' : 'is-todo')));
    const issueIconHtml = isAz && azSubType === 'Bug'
      ? `<svg class="chat-issue-ico is-bug" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="9" width="10" height="10" rx="5"/><path d="M9 9V7a3 3 0 0 1 6 0v2M4 13h3m10 0h3M5 7l2.5 2.5M19 7l-2.5 2.5M5 19l2.5-2.5M19 19l-2.5-2.5"/></svg>`
      : (isAz
        ? `<svg class="chat-issue-ico is-task" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12.2 2.5 2.6 4.8-5.2"/></svg>`
        : ICON_DING_PLANE);

    let statusAlertHtml = '';
    if (task.highRisk) {
      statusAlertHtml += `<div class="risk-banner" style="margin-bottom:12px">安全红线拦截：命中敏感操作（${esc((task.riskReasons || []).join('、'))}）。系统禁止 AI 自动执行或改库，请人工处理后点「结束」归档。</div>`;
    }
    if (task.externalNotice && task.status !== 'archived') {
      statusAlertHtml += `<div class="risk-banner" style="margin-bottom:12px">${esc(task.externalNotice)}</div>`;
    }
    if (task.status === 'running') {
      const startedIso = getRunningStartIso(task);
      statusAlertHtml += `
        <div class="live-stage-bar" id="liveStageBar">
          <span class="status-dot dot-indigo"></span>
          <span>${esc(task.runStage || `${engineVal.toUpperCase()} 执行中…`)}</span>
          <span style="margin-left:auto;font-size:12px;font-weight:500" data-elapsed-since="${esc(startedIso || '')}">${formatElapsed(startedIso)}</span>
        </div>
      `;
    } else if (task.status === 'queued') {
      statusAlertHtml += `
        <div class="live-stage-bar" id="liveStageBar">
          <span class="status-dot dot-indigo"></span>
          <span>${esc(task.runStage || '排队等待中…')}</span>
          <span style="margin-left:auto;font-size:12px;font-weight:500">${esc(engineVal.toUpperCase())}${task.model ? ` · ${esc(task.model)}` : ''}</span>
        </div>
      `;
    } else if (task.lastError || (task.stopReason && !(task.externalNotice && task.externalState === 'terminated')) || (task.status === 'failed' && task.failedWorktreePath)) {
      const mainMsg = task.lastError ? `执行失败：${task.lastError}` : (task.stopReason || '');
      const showRetainedHint = Boolean(
        task.failedWorktreePath && !(task.lastError || '').includes(task.failedWorktreePath)
      );
      statusAlertHtml += `
        <div class="risk-banner" style="margin-bottom:12px">
          ${mainMsg ? `<div>${esc(mainMsg)}</div>` : ''}
          ${task.engineIssue ? `<details><summary>查看详情</summary>${esc(task.engineIssue.engine)} · ${esc(task.engineIssue.code)} · ${esc(task.model || '自动')} ${task.engineIssue.exitCode != null ? ' · 退出码 ' + Number(task.engineIssue.exitCode) : ''}</details>
          ${['model','effort'].includes(task.engineIssue.code) && task.engineIssue.mode !== 'develop' && task.model && !task.analysisReady ? '<button class="mac-btn" id="retryAutomatic">使用自动模式重新排查</button>' : ''}` : ''}
          ${showRetainedHint ? `<div style="${mainMsg ? 'margin-top:6px;' : ''}font-size:12px;opacity:0.9">开发现场已保留在隔离目录：${esc(task.failedWorktreePath)}（重试、中止和归档均保留）</div>` : ''}
        </div>
      `;
    }

    if (!isBusy && task.diagnostic) {
      const d = task.diagnostic;
      const labels = { ready:'模型已连接', pending:'模型检测中', passed:'测试通过', failed:'失败', skipped:'未配置测试',
        no_changes:'没有文件改动', pr_created:'PR 待审核', preview:'本地预览', plan_ready:'待确认', stopped:'已中止', cancelled:'已取消' };
      statusAlertHtml += '<details class="workspace-tools diagnostic"' + (d.outcome === 'no_changes' ? ' open' : '') +
        '><summary>执行详情 · ' + esc(d.engine) + ' · ' + esc(d.stage || d.mode) + '</summary>' +
        (d.reply ? '<p style="white-space:pre-wrap">' + esc(d.reply) + '</p>' : '') +
        '<div>' + esc([d.cli, d.version, labels[d.catalog] || d.catalog, d.elapsedMs != null ? d.elapsedMs + ' ms' : '', d.branch,
          d.files != null ? d.files + ' 个文件' : '', labels[d.tests] || d.tests, labels[d.outcome] || d.outcome].filter(Boolean).join(' · ')) +
        '</div><button id="exportDiagnostic">导出脱敏诊断</button></details>';
    }
    if (!isBusy && (task.failedWorktreePath || task.savedWorkspaces?.length)) {
      statusAlertHtml += `<section class="workspace-tools">
        ${task.failedWorktreePath ? `<strong>已保留开发现场</strong>
          <span>${esc(task.recoveryBranch || task.failedWorktreePath)}</span>
          <div><button data-workspace="inspect">查看改动</button><button data-workspace="open">打开目录</button>
          <button data-workspace="backup">导出备份</button><button data-workspace="park">重新开发（保留现场）</button>
          <button data-workspace="discard">放弃改动</button></div>` :
          task.savedWorkspaces.map(w => `<button data-workspace="restore" data-dir="${esc(w.dir)}">恢复 ${esc(w.branch)}</button>`).join('')}
      </section>`;
    }

    if (!isBusy && task.model && !effSel.familyId && state.modelFamilyDrafts[task.id] === undefined &&
        state.engineModels[engineVal]?.status && engineVal === task.engine) {
      statusAlertHtml += '<div class="risk-banner">上次的模型已不在当前目录中，请确认自动模式或重新选择模型。</div>';
    }
    const draftFamily = effSel.familyId;
    const draftLevel = effSel.level;
    const levelOptsHtml = renderModelLevelOptions(engineVal, draftFamily, draftLevel);
    const levelDisabled = !draftFamily || (levelOptsHtml.match(/<option/g) || []).length <= 1;
    const enginePicker = `
      <div class="engine-picker-pills is-connected-capsule chat-model-capsule">
        <div class="picker-pill">
          <select class="picker-pill-select" id="engineSelect" aria-label="选择执行引擎" ${isBusy ? 'disabled' : ''}>
            <option value="agy" ${engineVal === 'agy' ? 'selected' : ''}>AGY</option>
            <option value="codex" ${engineVal === 'codex' ? 'selected' : ''}>Codex</option>
          </select>
          <svg class="picker-pill-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </div>
        <span class="picker-capsule-sep"></span>
        <div class="picker-pill">
          <select class="picker-pill-select picker-pill-family" id="modelFamilySelect" aria-label="选择模型" ${isBusy ? 'disabled' : ''}>
            ${renderModelFamilyOptions(engineVal, draftFamily)}
          </select>
          <svg class="picker-pill-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </div>
        <span class="picker-capsule-sep"></span>
        <div class="picker-pill ${levelDisabled || isBusy ? 'is-disabled' : ''}">
          <select class="picker-pill-select picker-pill-level" id="modelLevelSelect" aria-label="选择思考强度" ${levelDisabled || isBusy ? 'disabled' : ''}>
            ${levelOptsHtml}
          </select>
          <svg class="picker-pill-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </div>
      </div>
    `;

    let decisionHtml = '';
    if (task.status === 'queued') {
      decisionHtml = `
        <div class="chat-decision">
          <span class="chat-decision-tip"><span class="status-dot dot-indigo"></span>排队等待中，关闭抽屉不影响队列</span>
          <div class="chat-decision-actions"><button class="btn btn-secondary btn-sm" id="stopBtn" type="button">取消排队</button></div>
        </div>
      `;
    } else if (task.status === 'running') {
      decisionHtml = `
        <div class="chat-decision">
          <span class="chat-decision-tip"><span class="status-dot dot-indigo"></span>后台执行中，关闭抽屉不影响运行</span>
          <div class="chat-decision-actions"><button class="btn btn-danger btn-sm" id="stopBtn" type="button">中止任务</button></div>
        </div>
      `;
    } else if (task.highRisk) {
      decisionHtml = `
        <div class="chat-decision">
          <span class="chat-decision-tip">高风险红线拦截，仅支持人工处理后归档</span>
          <div class="chat-decision-actions">
            <button class="btn btn-secondary btn-sm" id="removeInboxBtn" type="button">移出待办</button>
            <button class="btn btn-secondary btn-sm" id="finishBtn" type="button">结束</button>
          </div>
        </div>
      `;
    } else if (task.status === 'plan_ready' || (task.status === 'failed' && task.analysisReady && (task.failedWorktreePath || task.engineIssue || task.startFresh))) {
      const verSuffix = task.planVersion > 0 ? ` v${task.planVersion}` : '';
      decisionHtml = `
        <div class="chat-decision">
          <span class="chat-decision-tip">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="18" r="2.5"/><path d="M6 15.5V4"/><circle cx="18" cy="6" r="2.5"/><path d="M18 8.5c0 5.5-4.5 8-9.5 8"/></svg>
            <span>${esc(task.recoveryBranch || resolveTaskRepo(task)?.baseBranch || "main")} → ${task.failedWorktreePath ? "" : "独立分支 → "}test · 人工合并</span>
          </span>
          <div class="chat-decision-actions">
            <button class="chat-ghost-btn" id="finishBtn" type="button">结束</button>
            <button class="btn btn-primary btn-sm" id="developBtn" type="button">${task.failedWorktreePath ? '继续修复' : '✓ 确认开发'}${esc(verSuffix)}</button>
          </div>
        </div>
      `;
    } else if (task.status === 'pending_review') {
      decisionHtml = `
        <div class="chat-decision">
          <span class="chat-decision-tip">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/></svg>
            <span>仅归档待办，PR 保持开放</span>
          </span>
          <div class="chat-decision-actions">
            <button class="btn btn-secondary btn-sm" id="finishBtn" type="button">✓ 确认完成</button>
          </div>
        </div>
      `;
    }

    const convDraft = state.convInputDrafts[task.id] ?? (!isBusy && !hasExistingResult ? (state.constraintDrafts[task.id] ?? task.constraintNote ?? '') : '');
    const hasDraftText = Boolean(String(convDraft || '').trim());
    const composerPlaceholder = isBusy
      ? '可先输入补充要求，AI 会话就绪后发送…'
      : (task.status === 'pending_review'
        ? `还需要改哪里？给 PR${task.pr?.number ? ` #${task.pr.number}` : ''} 追加修订要求…`
        : (hasExistingResult
          ? '继续补充要求，或告诉我哪里需要调整…'
          : '想重点查什么？留空可直接按卡片需求排查…'));
    const dockCaption = task.status === 'pending_review'
      ? '发送后先生成修订方案'
      : (hasExistingResult ? '发送后将更新方案' : '只读排查');

    const scrollSnap = snapshotDrawerScroll(`inbox:${task.id}`);
    els.drawerPanel.innerHTML = `
      <header class="chat-identity">
        <div class="chat-toolbar">
          <button class="chat-issue-id" id="copyTaskIdBtn" type="button" title="点击复制卡片编号">
            ${issueIconHtml}
            <strong>${esc(task.id)}</strong>
          </button>
          <span class="kanban-state-chip ${headChipCls}">${esc(st.text)}</span>
          <div class="chat-toolbar-right">
            ${task.webUrl ? `<a class="chat-icon-btn" href="${esc(task.webUrl)}" target="_blank" rel="noreferrer" title="在原平台打开">↗</a>` : ''}
            ${!isBusy && !task.highRisk ? `
              <details class="chat-more-menu" id="chatMoreMenu">
                <summary class="chat-icon-btn" title="更多操作" aria-label="更多操作">···</summary>
                <div class="chat-more-popover">
                  <button type="button" id="removeInboxBtn">移出待办</button>
                  <button type="button" class="is-danger" id="endBtn">结束本次待办</button>
                </div>
              </details>
            ` : ''}
            <span class="meta-v-sep"></span>
            <button class="drawer-close" id="drawerCloseBtn" type="button" title="关闭（Esc）">×</button>
          </div>
        </div>
        <h2 class="drawer-hero-title">${esc(task.title)}</h2>
        <div class="inbox-meta-strip">
          ${renderPersonBadge(person)}
          <span class="meta-v-sep"></span>
          ${srcChipHtml}
          <span class="meta-v-sep"></span>
          <span class="inbox-repo-pick-wrap">${renderRepoPicker(task) || '<strong>未配置仓库</strong>'}</span>
          ${task.sprintName ? `<span class="meta-v-sep"></span><span class="inbox-sprint-label">${esc(task.sprintName)}</span>` : (task.parentTitle ? `<span class="meta-v-sep"></span><span class="inbox-sprint-label" title="${esc(task.parentTitle)}">${esc(task.parentTitle)}</span>` : '')}
        </div>
      </header>

      <div class="drawer-body chat-stream">
        <details class="chat-origin drawer-origin-inline" id="drawerOriginDetails" ${originOpen ? 'open' : ''}>
          <summary>
            <span class="drawer-origin-toggle-label">
              <span class="origin-caret">▸</span>
              <strong>原始需求</strong>
              ${originImgBadge}
            </span>
            <button class="diff-toggle copy-inline-btn" id="copySummaryBtn" type="button">${ICON_COPY_MINI}<span>复制</span></button>
          </summary>
          <div class="drawer-origin-body">${renderInboxOriginRichBody(task)}</div>
        </details>

        ${statusAlertHtml}

        <div class="chat-stream-content" id="convTimelineList">
          ${renderConversationStreamHtml(task)}
        </div>
        ${isBusy ? `<div id="streamReply" aria-live="polite">${esc(task.streamText || '')}</div>` : ''}
      </div>

      <footer class="chat-dock drawer-footer ${!hasExistingResult ? 'is-starter-dock' : ''}">
        <div class="chat-composer">
          ${decisionHtml}
          ${!task.highRisk ? `
            <div class="chat-compose-area">
              <textarea
                id="convInlineInput"
                class="chat-compose-textarea ${!hasExistingResult ? 'is-starter-ta' : ''}"
                rows="1"
                placeholder="${esc(composerPlaceholder)}"
              >${esc(convDraft)}</textarea>
              <small id="engineHint" class="engine-hint">${esc(engineHint(engineVal))}</small>
              <div class="chat-compose-tools">
                ${enginePicker}
                ${isBusy ? `<button type="button" class="btn btn-primary btn-sm chat-send-pill" id="followupBtn" ${task.canSteer ? '' : 'disabled'}>补充 ↑</button>` : !hasExistingResult
                  ? `<button class="btn btn-primary btn-sm chat-send-pill" id="analyzeBtn" type="button" ${isBusy ? 'disabled' : ''}><span>${task.status === 'failed' ? '重新排查' : '开始排查'}</span><span aria-hidden="true">↑</span></button>`
                  : `<button class="chat-send-round ${hasDraftText ? 'is-ready' : ''}" id="convInlineSendBtn" type="button" ${isBusy || !hasDraftText ? 'disabled' : ''} title="${esc(dockCaption)}" aria-label="发送">↑</button>`}
              </div>
            </div>
          ` : ''}
        </div>
        ${!task.highRisk ? `
          <div class="chat-dock-hints">
            <button id="planMode" type="button" title="Shift + Tab 切换排查与计划" ${isBusy || task.status === 'pending_review' ? 'disabled' : ''}>${(isBusy ? task.planning : planModes.has(task.id)) ? '计划模式' : esc(dockCaption)} ${isBusy ? '' : '⇧Tab'}</button>
            <span id="modelQuota">查询额度…</span>
            <span class="chat-kbd-hint"><kbd>↵ 发送</kbd><kbd>⇧↵ 换行</kbd></span>
          </div>
        ` : ''}
      </footer>
    `;

    els.drawerBackdrop.hidden = false;
    restoreDrawerScroll(scrollSnap);
    els.drawerPanel.querySelector('#drawerCloseBtn').onclick = closeDrawer;

    const exportBtn = els.drawerPanel.querySelector('#exportDiagnostic');
    if (exportBtn) exportBtn.onclick = () => {
      const report = {};
      for (const key of ['started','engine','version','mode','outcome','catalog','elapsedMs','attempts','steps',
        'resumed','exitCode','files','tests','committed','pushed','target']) report[key] = task.diagnostic[key];
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], {type:'application/json'}));
      link.download = 'devdesk-diagnostic.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    els.drawerPanel.querySelectorAll('[data-workspace]').forEach(btn => {
      btn.onclick = () => {
        const operation = btn.dataset.workspace;
        const directory = btn.dataset.dir || task.failedWorktreePath;
        const apply = async (confirm = '') => {
          btn.disabled = true;
          try {
            const result = await api(`/api/tasks/${encodeURIComponent(task.id)}/workspace`, {
              method: 'POST', body: JSON.stringify({ operation, directory, confirm }),
            });
            if (result.text) openModal({ title: btn.textContent, desc: '仅保存在本机', withInput: true,
              initialValue: result.text, readOnly: true, confirmText: '关闭' });
            if (['park','discard','restore'].includes(operation)) await loadState(true);
          } catch (err) { toast(err.message, 'error'); } finally { btn.disabled = false; }
        };
        if (operation === 'discard') {
          openModal({ title: '放弃这份开发现场？', desc: '将删除隔离目录及未提交内容，保留 Git 分支。请先备份，确认后输入“放弃改动”。',
            withInput: true, confirmText: '确认放弃', onConfirm: apply });
        } else if (operation === 'park') {
          openModal({ title: '保留当前目录并另开分支？', desc: '原目录可恢复。下次确认开发将从 ' + (resolveTaskRepo(task)?.baseBranch || 'main') + ' 新建分支，PR 目标为 test。', onConfirm: apply });
        } else apply();
      };
    });

    const copyIdBtn = els.drawerPanel.querySelector('#copyTaskIdBtn');
    if (copyIdBtn) {
      copyIdBtn.onclick = async () => {
        const ok = await copyText(task.id);
        toast(ok ? `已复制编号 ${task.id}` : '复制失败', ok ? 'info' : 'error');
      };
    }

    const originDetails = els.drawerPanel.querySelector('#drawerOriginDetails');
    if (originDetails) {
      originDetails.addEventListener('toggle', () => {
        state.originOpenByTask[originStateKey] = originDetails.open;
      });
    }

    bindRawTurnToggles(els.drawerPanel);

    const convInput = els.drawerPanel.querySelector('#convInlineInput');
    const convSendBtn = els.drawerPanel.querySelector('#convInlineSendBtn');
    const syncComposerAppearance = () => {
      if (!convInput) return;
      convInput.style.height = 'auto';
      convInput.style.height = `${Math.min(132, convInput.scrollHeight)}px`;
      state.convInputDrafts[task.id] = convInput.value;
      if (!isBusy && !hasExistingResult) {
        state.constraintDrafts[task.id] = convInput.value;
      }
      if (convSendBtn && !isBusy) {
        const ready = Boolean(convInput.value.trim());
        convSendBtn.disabled = !ready;
        convSendBtn.classList.toggle('is-ready', ready);
      }
    };
    if (convInput) {
      syncComposerAppearance();
      convInput.addEventListener('input', syncComposerAppearance);
    }

    const submitInlineConversation = async () => {
      if (!convInput || convInput.disabled || state.pendingAction) return;
      const text = convInput.value.trim();
      if (isBusy) {
        const btn = document.getElementById('followupBtn');
        if (!text || !btn || btn.disabled) return;
        btn.disabled = true;
        try {
          const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/followup', {
            method: 'POST', body: JSON.stringify({ runId: task.activeRunId, text }),
          });
          if (convInput.value.trim() === text) {
            convInput.value = '';
            state.convInputDrafts[task.id] = '';
            syncComposerAppearance();
          }
          toast(r.status === 'queued' ? '已排队，本轮结束后处理' : '已追加到当前任务');
        } catch (e) { toast(e.message, 'error'); }
        finally { btn.disabled = !state.tasks.find(t => t.id === task.id)?.canSteer; }
        return;
      }
      if (hasExistingResult && !text) {
        toast('请先输入补充要求或调整意见', 'error');
        convInput.focus();
        return;
      }
      if (!hasExistingResult) {
        const analyzeTrigger = els.drawerPanel.querySelector('#analyzeBtn');
        if (analyzeTrigger) {
          analyzeTrigger.click();
          return;
        }
      }
      const curSel = getTaskEffectiveSelection(task);
      const chosenEngine = els.drawerPanel.querySelector('#engineSelect')?.value || curSel.engine;
      const chosenFam = els.drawerPanel.querySelector('#modelFamilySelect')?.value ?? curSel.familyId;
      const chosenLv = els.drawerPanel.querySelector('#modelLevelSelect')?.value ?? curSel.level;
      const resolved = resolveSelectedModelPayload(chosenEngine, chosenFam, chosenLv);
      const model = resolved.model || (chosenEngine === curSel.engine ? curSel.model : '');
      const reasoningEffort = resolved.reasoningEffort || (chosenEngine === curSel.engine && !chosenFam ? curSel.reasoningEffort : '');
      const chosenRepo = els.drawerPanel.querySelector('#repoSelect')?.value || resolveTaskRepo(task)?.id || task.repoId;

      state.pendingAction = true;
      if (convSendBtn) convSendBtn.disabled = true;
      try {
        const r = await api(`/api/tasks/${encodeURIComponent(task.id)}/correct`, {
          method: 'POST',
          body: JSON.stringify({
            feedback: text,
            engine: chosenEngine,
            model,
            planning: planModes.has(task.id),
            automatic: !model,
            reasoningEffort,
            repoId: chosenRepo,
          }),
        });
        delete state.convInputDrafts[task.id];
        delete state.convCacheByTask[task.id];
        delete state.planDrafts[task.id];
        delete state.planDraftVersions[task.id];
        delete state.engineDrafts[task.id];
        toast(
          r.mode === 'revise_pr'
            ? '已生成 PR 修订方案，核对步骤后点「确认开发」即可更新 PR'
            : (r.queued ? `已加入队列（第 ${r.queuePosition || 1} 位）等待重算` : '已发送调整要求，AI 正在重新查代码更新方案')
        );
        await loadState(true);
      } catch (err) {
        toast(err.message, 'error');
        if (convSendBtn) convSendBtn.disabled = false;
      } finally {
        state.pendingAction = false;
      }
    };
    void showQuota();
    const planBtn = document.getElementById('planMode');
    if (planBtn) planBtn.onclick = () => {
      if (planModes.has(task.id)) planModes.delete(task.id); else planModes.add(task.id);
      planBtn.textContent = (planModes.has(task.id) ? '计划模式' : dockCaption) + ' ⇧Tab';
      planBtn.classList.toggle('in-plan', planModes.has(task.id));
      convInput?.focus();
    };
    const followBtn = document.getElementById('followupBtn');
    if (followBtn) followBtn.onclick = submitInlineConversation;
    if (convSendBtn) convSendBtn.onclick = submitInlineConversation;
    if (convInput) {
      convInput.addEventListener('keydown', (e) => {
        if (e.key === 'Tab' && e.shiftKey && !e.isComposing && planBtn && !planBtn.disabled) {
          e.preventDefault(); planBtn.click(); return;
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !state.imeComposing) {
          e.preventDefault();
          submitInlineConversation();
        }
      });
    }

    bindRichTaskActions(els.drawerPanel, task, {
      inDrawer: true,
      onReRender: () => renderDrawer(),
    });
  }

  // ============ 钉钉全宽收件箱列表 & 轻量原文抽屉 ============
  function dingTalkTag(task) {
    if (task.highRisk) return '<span class="dt-tag-risk">高风险</span>';
    if (task.inInbox) return '<span class="in-inbox-tag">已在待办</span>';
    return `<span class="dt-tag-new">${task.inboxArchive ? '待办已结束' : '新单'}</span>`;
  }

  function usageText(usage, full = false) {
    if (!usage || usage.error) return usage?.error || '读取本机用量中';
    const {used, limit, remaining, counts, month} = usage;
    const label = '今日 API ' + used + '/' + limit + (remaining ? ' · 余 ' + remaining : ' · 零点恢复');
    if (!full) return label;
    return label + ' · 本月 ' + month + ' 次 · 今日列表 ' + (counts.list || 0) + '，详情 ' + (counts.detail || 0)
      + '，登录 ' + (counts.auth || 0) + '，通讯录 ' + (counts.contact || 0) + '，连接 ' + (counts.stream || 0);
  }

  function showUsage(usage) {
    state.dingtalkStatus.usage = usage;
    document.querySelectorAll('[data-dt-usage]').forEach(el => {
      el.textContent = usageText(usage, el.dataset.dtUsage === 'full');
      el.classList.toggle('low', usage.remaining <= 5);
    });
  }

  function renderDingTalkPage() {
    const verifying = state.tasks.filter(t => t.source === 'dingtalk' && t.verifyOA).length;
    const allDt = state.tasks.filter(t => t.source === 'dingtalk' && !t.verifyOA &&
      !['completed','reassigned','terminated'].includes(t.externalState) && t.status !== 'archived');
    const pendingCnt = allDt.filter((t) => !t.inInbox).length;
    const inInboxCnt = allDt.filter((t) => t.inInbox).length;

    let filtered = allDt;
    if (state.dtTab === 'pending') filtered = filtered.filter((t) => !t.inInbox);
    else if (state.dtTab === 'in_inbox') filtered = filtered.filter((t) => t.inInbox);

    const q = state.dtSearch.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q) ||
          (t.submitter || '').toLowerCase().includes(q) ||
          (t.sourceLabel || '').toLowerCase().includes(q)
      );
    }

    const rowsHtml = filtered.map((t) => {
      const { preview } = splitDingTalkSummary(t.summary);
      const isSelected = state.drawerTaskId === t.id && state.drawerMode === 'dingtalk';
      const statusTag = dingTalkTag(t);
      return `
        <div class="dt-row ${isSelected ? 'is-selected' : ''} ${t.highRisk ? 'is-high-risk' : ''}" data-dt-row="${esc(t.id)}" role="button" tabindex="0">
          <div class="dt-row-main">
            <div class="dt-row-top">
              <span class="src-badge dingtalk">${esc(t.sourceLabel || '钉钉 OA')}</span>
              <span class="board-card-id">${esc(t.id)}</span>
              ${statusTag}
              <span class="dt-row-title">${esc(t.title)}</span>
            </div>
            <div class="dt-row-preview">${esc(preview)}</div>
            <div class="dt-row-meta">
              <span>提交人：${esc(t.submitter || '未知')}</span>
              <span>${relTime(t.updatedAt)}</span>
            </div>
          </div>
          <div class="dt-row-actions">
            ${t.externalId && state.dingtalkStatus.loggedIn ? '<button class="kanban-btn" data-dt-refresh="' + esc(t.id) + '" type="button">刷新</button>' : ''}
            ${t.inInbox
              ? `<button class="kanban-btn" data-dt-go="${esc(t.id)}" type="button">去待办 →</button>`
              : `<button class="kanban-btn primary" data-dt-add="${esc(t.id)}" type="button">+ 加入待办</button>`}
          </div>
        </div>
      `;
    }).join('');

    const dtCfg = state.config?.dingtalk || {};
    const dtSt = state.dingtalkStatus || {};
    const hasTeamCreds = Boolean(
      dtSt.hasTeamCredentials ||
      (dtCfg.clientId && dtCfg.hasSecret && Array.isArray(dtCfg.processCodes) && dtCfg.processCodes.length > 0)
    );
    const isDtLoggedIn = Boolean(
      dtSt.loggedIn ||
      (hasTeamCreds && dtCfg.approverUserId && dtCfg.verifiedAt)
    );
    const dtUserDisplay = dtCfg.approverUserName
      ? `${dtCfg.approverUserName}（${dtCfg.approverUserId}）`
      : (dtCfg.approverUserId || '');

    const onboardingCardHtml = `
      <div class="dt-onboard-card">
        <div class="dt-onboard-head">
          ${macLogo('ding', 28)}
          <div>
            <h2 class="dt-onboard-title">两步登录钉钉，同步流转到你的售后工单</h2>
            <p class="dt-onboard-sub">只读拉取本部门指定售后工单，绝不自动回写或误抢其他部门审批。</p>
          </div>
        </div>
        <div class="dt-onboard-steps">
          <div class="dt-step-box ${hasTeamCreds ? 'is-done' : ''}">
            <div class="dt-step-title">
              <span class="dt-step-num">${hasTeamCreds ? '✓' : '1'}</span>
              <span>第一步：载入团队接入码</span>
              ${hasTeamCreds ? `<span class="dt-step-tag">已就绪（${esc((dtCfg.processCodes || []).join(', '))}）</span>` : ''}
            </div>
            ${!hasTeamCreds ? `
              <div class="field-inline" style="margin-top:8px">
                <input class="dt-inline-input" id="dtPageBundleInput" placeholder="粘贴管理员发在群里的 DEVDESK-DT1:... 接入码" />
                <button class="btn btn-primary btn-sm" id="dtPageImportBtn" type="button">导入接入码</button>
              </div>
            ` : ''}
          </div>
          <div class="dt-step-box ${!hasTeamCreds ? 'is-locked' : ''}">
            <div class="dt-step-title">
              <span class="dt-step-num">2</span>
              <span>第二步：登录绑定你本人的钉钉账号</span>
            </div>
            <div style="margin-top:10px;display:flex;flex-direction:column;gap:10px">
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                <button class="btn btn-primary btn-sm" id="dtPageQrBtn" type="button" ${!hasTeamCreds ? 'disabled' : ''}>${dtSt.oauthInProgress ? '等待浏览器扫码…' : '钉钉扫码登录'}</button>
                <span style="font-size:12px;color:var(--text-subtle)">或直接用手机号 / UserID 验证登录：</span>
              </div>
              <div class="field-inline">
                <input class="dt-inline-input" id="dtPageIdentityInput" value="${esc(dtCfg.approverUserId || '')}" placeholder="输入你的 11 位手机号或钉钉 UserID" ${!hasTeamCreds ? 'disabled' : ''} />
                <button class="btn btn-secondary btn-sm" id="dtPageVerifyBtn" type="button" ${!hasTeamCreds ? 'disabled' : ''}>验证并登录</button>
              </div>
              ${dtCfg.verifyError ? `<div class="dt-verify-error">${esc(dtCfg.verifyError)}</div>` : ''}
            </div>
          </div>
        </div>
        <div class="dt-onboard-foot">
          <button class="mac-plain-btn is-action" id="dtPageAdminBtn" type="button">我是管理员：手动配置企业应用凭证 / 生成团队接入码 →</button>
        </div>
      </div>
    `;

    els.detailPane.innerHTML = `
      <div class="dt-page">
        <header class="dt-header">
          <div class="inbox-header-left">
            <h1 class="inbox-header-title">钉钉收件箱</h1>
            <span class="inbox-header-sep">|</span>
            <span class="inbox-header-sub">${allDt.length} 条未归档工单${dtSt.lastSyncAt ? ' · 上次同步 ' + esc(relTime(dtSt.lastSyncAt)) : ''}</span>
          </div>
          <div class="inbox-header-right" style="display:inline-flex;align-items:center;gap:10px">
            <button class="dt-login-status-chip ${isDtLoggedIn ? 'is-ok' : 'is-off'}" id="dtHeaderAccountBtn" type="button" title="点击打开钉钉账号与接入设置">
              <span class="status-dot ${isDtLoggedIn ? 'dot-green' : 'dot-gray'}"></span>
              <span>${isDtLoggedIn ? `已登录：${esc(dtCfg.approverUserName || dtCfg.approverUserId)}` : (hasTeamCreds ? '待登录个人账号' : '未登录钉钉')}</span>
            </button>
            <span class="dt-usage ${dtSt.usage?.remaining <= 5 ? 'low' : ''}" data-dt-usage title="本机发出的钉钉 API 请求，按北京时间重置">${esc(usageText(dtSt.usage))}</span>
            <button class="mini-action" id="syncDtPageBtn" type="button" ${!isDtLoggedIn ? 'disabled title="请先完成钉钉登录验证"' : ''}>同步 OA</button>
          </div>
        </header>
        <div class="dt-toolbar">
          <div class="inbox-source-seg" id="dtTabSeg">
            <button type="button" data-dttab="all" class="${state.dtTab === 'all' ? 'active' : ''}">全部 ${allDt.length}</button>
            <button type="button" data-dttab="pending" class="${state.dtTab === 'pending' ? 'active' : ''}">未入待办 ${pendingCnt}</button>
            <button type="button" data-dttab="in_inbox" class="${state.dtTab === 'in_inbox' ? 'active' : ''}">已在待办 ${inInboxCnt}</button>
          </div>
          <div class="inbox-search-box">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <path d="m21 21-4.3-4.3"></path>
            </svg>
            <input id="dtSearchInput" type="text" value="${esc(state.dtSearch)}" placeholder="搜索标题、编号或提交人..." autocomplete="off" />
          </div>
        </div>
        <div class="dt-list-wrap">
          ${verifying ? `<div class="sprint-readonly">${verifying} 条旧工单待核实，请同步 OA。仍需处理的原单会自动恢复。</div>` : ''}
          ${rowsHtml
            ? `<div class="dt-list-card">${rowsHtml}</div>`
            : (!isDtLoggedIn && allDt.length === 0
              ? onboardingCardHtml
              : `<div class="kanban-empty" style="padding:64px">${isDtLoggedIn ? `当前暂无流转到你（${esc(dtUserDisplay)}）名下的售后工单` : '当前筛选下没有钉钉工单'}</div>`)}
        </div>
      </div>
    `;

    const dtHeaderAccountBtn = document.getElementById('dtHeaderAccountBtn');
    if (dtHeaderAccountBtn) {
      dtHeaderAccountBtn.onclick = () => {
        state.nav = 'settings';
        state.settingsTab = 'general';
        state.settingsSheet = 'dingtalk';
        render();
      };
    }
    const dtPageAdminBtn = document.getElementById('dtPageAdminBtn');
    if (dtPageAdminBtn) {
      dtPageAdminBtn.onclick = () => {
        state.nav = 'settings';
        state.settingsTab = 'general';
        state.dtAdminOpen = true;
        state.settingsSheet = 'dingtalk';
        render();
      };
    }
    const dtPageImportBtn = document.getElementById('dtPageImportBtn');
    if (dtPageImportBtn) {
      dtPageImportBtn.onclick = async () => {
        const bundle = document.getElementById('dtPageBundleInput')?.value.trim() || '';
        if (!bundle) return toast('请先粘贴管理员发给你的 DEVDESK-DT1:... 团队接入码', 'error');
        dtPageImportBtn.disabled = true;
        try {
          await api('/api/dingtalk/import-bundle', { method: 'POST', body: JSON.stringify({ bundle }) });
          toast('团队接入码已载入！继续完成第二步登录你的钉钉账号即可');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
          dtPageImportBtn.disabled = false;
        }
      };
    }
    const dtPageQrBtn = document.getElementById('dtPageQrBtn');
    if (dtPageQrBtn) {
      dtPageQrBtn.onclick = async () => {
        dtPageQrBtn.disabled = true;
        dtPageQrBtn.textContent = '拉起扫码页…';
        try {
          await api('/api/dingtalk/oauth/start', { method: 'POST', body: '{}' });
          toast('已在浏览器打开钉钉扫码登录页，手机扫码确认后将自动完成绑定');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
          dtPageQrBtn.disabled = false;
          dtPageQrBtn.textContent = '钉钉扫码登录';
        }
      };
    }
    const dtPageVerifyBtn = document.getElementById('dtPageVerifyBtn');
    if (dtPageVerifyBtn) {
      dtPageVerifyBtn.onclick = async () => {
        const identity = document.getElementById('dtPageIdentityInput')?.value.trim() || '';
        if (!identity) return toast('请输入你的 11 位手机号或钉钉 UserID', 'error');
        dtPageVerifyBtn.disabled = true;
        dtPageVerifyBtn.textContent = '验证中…';
        try {
          const r = await api('/api/dingtalk/verify', { method: 'POST', body: JSON.stringify({ identity }) });
          toast(`钉钉登录成功：${r.userName ? `${r.userName}（${r.userId}）` : r.userId} · 已开启售后工单同步`);
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
          await loadState(true);
        }
      };
    }

    const syncBtn = document.getElementById('syncDtPageBtn');
    syncBtn.onclick = async () => {
      syncBtn.disabled = true;
      syncBtn.textContent = '同步中';
      try {
        const r = await api('/api/dingtalk/sync', { method: 'POST' });
        toast(r.message || `OA 同步完成：新增 ${r.synced}，更新 ${r.updated}，归档 ${r.archived || 0}，撤销 ${r.canceled}`);
        await loadState(true);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        syncBtn.disabled = false;
        syncBtn.textContent = '同步 OA';
      }
    };

    els.detailPane.querySelectorAll('#dtTabSeg button').forEach((btn) => {
      btn.onclick = () => {
        state.dtTab = btn.dataset.dttab;
        renderDingTalkPage();
      };
    });

    bindComposingSearchInput('dtSearchInput', 'dtSearch', renderDingTalkPage);

    els.detailPane.querySelectorAll('[data-dt-row]').forEach((row) => {
      const id = row.dataset.dtRow;
      row.addEventListener('click', () => openDrawer(id, 'dingtalk'));
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDrawer(id, 'dingtalk');
        }
      });
    });

    els.detailPane.querySelectorAll('[data-dt-refresh]').forEach(btn => {
      btn.onclick = async e => {
        e.stopPropagation();
        btn.disabled = true;
        try {
          await api('/api/dingtalk/sync', {method:'POST', body:JSON.stringify({taskId:btn.dataset.dtRefresh})});
          await loadState(true);
          toast('已复查此工单');
        } catch (err) { toast(err.message, 'error'); }
        finally { btn.disabled = false; }
      };
    });
    els.detailPane.querySelectorAll('[data-dt-add]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.dtAdd;
        try {
          await api(`/api/tasks/${encodeURIComponent(id)}/inbox`, { method: 'POST', body: JSON.stringify({ inInbox: true }) });
          toast('已加入待办（左侧「待办」可见）');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    els.detailPane.querySelectorAll('[data-dt-go]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.dtGo;
        state.nav = 'inbox';
        state.inboxSource = 'all';
        render();
        openDrawer(id, 'inbox');
      });
    });
  }

  function renderDingTalkDrawer(task) {
    els.drawerPanel.classList.remove('drawer-wide');
    const { mainText, comments } = splitDingTalkSummary(task.summary);
    const statusTag = dingTalkTag(task);

    const dtScrollSnap = snapshotDrawerScroll(`dingtalk:${task.id}`);
    els.drawerPanel.innerHTML = `
      <div class="drawer-head">
        <div class="drawer-head-left">
          <span class="src-badge dingtalk">${esc(task.sourceLabel || '钉钉 OA')}</span>
          <span class="board-card-id">${esc(task.id)}</span>
          ${statusTag}
        </div>
        <button class="drawer-close" id="drawerCloseBtn" type="button" title="关闭（Esc）">×</button>
      </div>
      <div class="drawer-body">
        <h2 class="drawer-title">${esc(task.title)}</h2>
        <div class="drawer-meta-bar">
          <span>提交人：<strong>${esc(task.submitter || '未知')}</strong></span>
          <span>更新：<strong>${relTime(task.updatedAt)}</strong></span>
        </div>
        ${task.highRisk ? `<div class="risk-banner" style="margin-bottom:16px">命中敏感词（${esc((task.riskReasons || []).join('、'))}），请在钉钉处理原单。</div>` : ''}
        <div class="section-block">
          <div class="section-head">
            <span class="section-label">工单正文</span>
            <button class="diff-toggle" id="dtCopyBtn" type="button">复制全文</button>
          </div>
          <p class="section-body-text" style="font-size:14px">${esc(mainText)}</p>
        </div>
        ${comments.length > 0 ? `
          <div class="section-block">
            <div class="section-head"><span class="section-label">补充评论（${comments.length}）</span></div>
            <div class="dt-comment-list">
              ${comments.map((c) => `<div class="dt-comment-item">${esc(c)}</div>`).join('')}
            </div>
          </div>
        ` : ''}
      </div>
      <div class="drawer-footer">
        <div class="drawer-footer-wrap">
          <div class="footer-left">
            ${task.inInbox
              ? ((task.status === 'running' || task.status === 'queued')
                ? `<span class="footer-hint">AI 执行或排队中，如需移出请先去待办中止</span>`
                : `<button class="btn btn-secondary" id="dtRmInboxBtn" type="button">移出待办</button>`)
              : `<span class="footer-hint">需 AI 处理请先加入待办</span>`}
          </div>
          <div class="footer-actions">
            ${task.inInbox
              ? `<button class="btn btn-primary" id="dtGoInboxBtn" type="button">去待办处理</button>`
              : `<button class="btn btn-primary" id="dtAddInboxBtn" type="button">加入待办</button>`}
          </div>
        </div>
      </div>
    `;

    els.drawerBackdrop.hidden = false;
    restoreDrawerScroll(dtScrollSnap);
    els.drawerPanel.querySelector('#drawerCloseBtn').onclick = closeDrawer;
    els.drawerPanel.querySelector('#dtCopyBtn').onclick = async () => {
      const ok = await copyText(`${task.title}\n\n${task.summary}`);
      toast(ok ? '已复制工单全文' : '复制失败，请手动选中后按 ⌘C', ok ? 'info' : 'error');
    };
    const addBtn = els.drawerPanel.querySelector('#dtAddInboxBtn');
    if (addBtn) {
      addBtn.onclick = async () => {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/inbox`, { method: 'POST', body: JSON.stringify({ inInbox: true }) });
        toast('已加入待办（左侧「待办」可见）');
        await loadState(true);
      };
    }
    const rmBtn = els.drawerPanel.querySelector('#dtRmInboxBtn');
    if (rmBtn) {
      rmBtn.onclick = async () => {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/inbox`, { method: 'POST', body: JSON.stringify({ inInbox: false }) });
        toast('已移出待办');
        await loadState(true);
      };
    }
    const goBtn = els.drawerPanel.querySelector('#dtGoInboxBtn');
    if (goBtn) {
      goBtn.onclick = () => {
        const id = task.id;
        state.nav = 'inbox';
        state.inboxSource = 'all';
        render();
        openDrawer(id, 'inbox');
      };
    }

  }

  function renderDrawer() {
    if (!state.drawerTaskId) {
      els.drawerBackdrop.hidden = true;
      return;
    }
    const task = (state.drawerMode === 'sprint' ? boardTasks() : state.tasks).find((t) => t.id === state.drawerTaskId);
    if (!task) {
      return closeDrawer();
    }
    if (state.drawerMode === 'inbox') {
      return renderInboxDrawer(task);
    }
    if (state.drawerMode === 'dingtalk') {
      return renderDingTalkDrawer(task);
    }
    els.drawerPanel.classList.remove('drawer-wide');
    const isPbi = task.shortType === 'PBI';
    const related = boardTasks().filter(t => t.source === 'azure' && t.inCurrentSprint !== false &&
      ['sprintId', 'sprintTeam', 'organization', 'project'].every(key => t[key] === task[key]));
    const parent = !isPbi && related.find(t => t.id === task.parentId && t.shortType === 'PBI');
    const parentId = isPbi ? task.id : task.parentId;
    const childTasks = parentId ? related.filter(t => t.parentId === parentId && t.id !== task.id) : [];
    const images = collectTaskImages(task).allImages;
    if (parent) {
      const seen = new Set(images.map(i => i.guid || i.url));
      images.push(...collectTaskImages(parent).allImages.filter(i => !seen.has(i.guid || i.url)));
    }
    const description = renderSprintTaskRichContent(task);
    const inherited = parent && renderSprintTaskRichContent(parent);
    const tabs = [['detail', '详情']];
    if (childTasks.length) tabs.push(['related', `关联任务 · ${childTasks.length}`]);
    if (images.length) tabs.push(['images', `图片 · ${images.length}`]);
    if (!tabs.some(([id]) => id === state.sprintTab)) state.sprintTab = 'detail';
    const curCol = resolveAzureColumn(task);
    const allowedPbiStates = /user story/i.test(task.workItemType || '')
      ? ['New', 'Active', 'Resolved', 'Closed']
      : ['New', 'Approved', 'Committed', 'Done'];
    if (isPbi && task.azureState && !allowedPbiStates.includes(task.azureState)) {
      allowedPbiStates.unshift(task.azureState);
    }

    const aiStatusHtml = task.status === 'running'
      ? `<div class="live-stage-bar"><span class="status-dot dot-indigo"></span><span>${esc(task.runStage || 'AI 执行中…')}</span></div>`
      : (task.analysisReady
        ? `<div class="diagnosis-headline" style="font-size:13.5px;padding:10px 14px">${formatRichInline(task.analysis?.headline || 'AI 已出具方案')}</div>`
        : '');

    const stateSelectHtml = isPbi
      ? `<select class="sprint-inline-select" id="drawerStateSelect">
          ${allowedPbiStates.map((s) => `<option value="${esc(s)}" ${task.azureState === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>`
      : `<select class="sprint-inline-select ${azStateClass(curCol)}" id="drawerColumnSelect">
          ${getAzureColumns().map((c) => `<option value="${esc(c.name)}" ${curCol === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select>`;

    const shortTypeLabel = task.shortType || 'Task';
    const sprintScrollSnap = snapshotDrawerScroll(`sprint:${task.id}`);
    els.drawerPanel.innerHTML = `
      <div class="drawer-head">
        <div class="drawer-head-left sprint-head-crumb">
          <span>迭代</span>
          ${sprintIcon(isPbi ? 0 : shortTypeLabel === 'Bug' ? 2 : 1)}
          <span class="crumb-type ${shortTypeLabel === 'Bug' ? 'is-bug' : ''}">${esc(shortTypeLabel)}</span>
          <span class="crumb-dot">·</span>
          <span class="board-card-id">${esc(task.id)}</span>
          ${task.inInbox ? '<span class="in-inbox-tag">已在待办</span>' : ''}
        </div>
        <button class="drawer-close" id="drawerCloseBtn" type="button" title="关闭（Esc）">×</button>
      </div>
      <div class="drawer-body">
        <h2 class="drawer-title">${esc(task.title)}</h2>
        ${aiStatusHtml}
        <div class="sprint-meta-strip">
          ${renderPersonBadge(task.assignee || task.submitter || '未指派')}
          <span class="meta-v-sep"></span>
          <span class="sprint-progress-label">${isPbi ? 'PBI 状态' : '看板进度'}</span>
          ${stateSelectHtml}
        </div>
        ${parent || task.parentTitle ? `
          <div class="sprint-parent-line">
            <span class="sprint-parent-label">所属 PBI</span>
            <button type="button" class="sprint-parent-val" ${parent ? `data-drawer-child="${esc(parent.id)}"` : 'disabled'}>${esc(task.parentId)} · ${esc(parent?.title || task.parentTitle)}</button>
          </div>` : ''}
        <div class="sprint-tabs">
          ${tabs.map(([id, label]) => `<button type="button" data-sprint-tab="${id}" aria-pressed="${state.sprintTab === id}">${label}</button>`).join('')}
        </div>
        <div data-sprint-section="detail" ${state.sprintTab === 'detail' ? '' : 'hidden'}>
          <div class="section-head">
            <strong class="sprint-section-title">${isPbi ? '需求描述' : description ? '任务描述' : inherited ? '所属需求说明' : '任务描述'}</strong>
            <button class="diff-toggle copy-inline-btn" id="drawerCopyBtn" type="button">${ICON_COPY_MINI}<span>复制</span></button>
            ${(description ? task : parent)?.richSections?.length ? '<button class="diff-toggle" id="copySprintSource" type="button">复制原文</button>' : ''}
          </div>
          ${description || (inherited ? '' : '<p class="section-body-text">暂无描述</p>')}
          ${inherited ? `<div class="sprint-parent-quote">${description ? '<strong>所属需求说明</strong>' : ''}${inherited}</div>` : ''}
        </div>
        ${images.length ? `<div data-sprint-section="images" ${state.sprintTab === 'images' ? '' : 'hidden'}>
          <div class="task-pic-gallery">${images.map(img => renderTaskPicButton(img, { showCaption: true })).join('')}</div>
        </div>` : ''}
        ${childTasks.length ? `
        <div data-sprint-section="related" ${state.sprintTab === 'related' ? '' : 'hidden'}>
          ${childTasks.map((c) => {
            const cCol = resolveAzureColumn(c);
            return `
            <button class="drawer-child-row" data-drawer-child="${esc(c.id)}" type="button">
              <div style="min-width:0;flex:1">
                <div style="font-size:13px;font-weight:600;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.title)}</div>
                <div style="font-size:11.5px;color:var(--text-subtle)">${esc(c.id)} · ${esc(cleanPersonDisplayName(c.assignee || '未指派'))}</div>
              </div>
              <span class="az-state-chip ${azStateClass(cCol)}">${esc(cCol)}</span>
            </button>`;
          }).join('')}
        </div>` : ''}

        ${task.webUrl ? `<div style="margin-top:12px"><a class="sprint-ext-link" href="${esc(task.webUrl)}" target="_blank" rel="noreferrer">在 Azure DevOps 中打开 ↗</a></div>` : ''}
      </div>
      <div class="drawer-footer sprint-drawer-footer">
        ${task.inInbox
          ? `${(task.status === 'running' || task.status === 'queued')
               ? ''
               : '<button class="btn btn-secondary" id="drawerRemoveInboxBtn" type="button">移出待办</button>'}
             <button class="btn btn-primary sprint-primary-grow" id="drawerGoInboxBtn" type="button">${ICON_AI_SPARKLE}<span>去待办处理</span></button>`
          : `<button class="btn btn-secondary" id="drawerAddInboxBtn" type="button">＋ 加入待办</button>
             <button class="btn btn-primary sprint-primary-grow" id="drawerAnalyzeBtn" type="button">${ICON_AI_SPARKLE}<span>让 AI 查代码给方案</span></button>`}
      </div>
    `;

    els.drawerBackdrop.hidden = false;
    if (boardPreview || task.inCurrentSprint === false || (state.sprint?.id && task.sprintId && state.sprint.id !== task.sprintId)) {
      els.drawerPanel.querySelectorAll('select, .drawer-footer button').forEach(el => { el.disabled = true; });
    }
    restoreDrawerScroll(sprintScrollSnap);

    document.getElementById('drawerCloseBtn').onclick = closeDrawer;
    els.drawerPanel.querySelectorAll('[data-sprint-tab]').forEach(btn => {
      btn.onclick = () => {
        state.sprintTab = btn.dataset.sprintTab;
        els.drawerPanel.querySelectorAll('[data-sprint-section]').forEach(section => {
          section.hidden = section.dataset.sprintSection !== state.sprintTab;
        });
        els.drawerPanel.querySelectorAll('[data-sprint-tab]').forEach(tab => {
          tab.setAttribute('aria-pressed', String(tab === btn));
        });
      };
    });
    document.getElementById('drawerCopyBtn').onclick = async () => {
      const content = els.drawerPanel.querySelector('[data-sprint-section="detail"]');
      const ok = await copyText([`${task.id} ${task.title}`, ...Array.from(content.children).slice(1).map(el => el.innerText)].join('\n\n'));
      toast(ok ? '已复制卡片内容' : '复制失败，请手动选中按 ⌘C', ok ? 'info' : 'error');
    };

    const copySource = document.getElementById('copySprintSource');
    if (copySource) copySource.onclick = async () => {
      const raw = (description ? task : parent).richSections.map(s => s.source).join('\n\n');
      toast(await copyText(raw) ? '已复制原文' : '复制失败');
    };
    const stSel = document.getElementById('drawerStateSelect');
    if (stSel) {
      stSel.onchange = async (e) => {
        await changeAzureState(task.id, { state: e.target.value });
      };
    }
    const colSel = document.getElementById('drawerColumnSelect');
    if (colSel) {
      colSel.onchange = async (e) => {
        await changeAzureState(task.id, { column: e.target.value });
      };
    }

    els.drawerPanel.querySelectorAll('[data-drawer-child]').forEach((btn) => {
      btn.onclick = () => openDrawer(btn.dataset.drawerChild);
    });

    if (task.azureCompleted) {
      els.drawerPanel.querySelectorAll('.sprint-drawer-footer button').forEach(el => { el.disabled = true; });
    }
    const addBtn = document.getElementById('drawerAddInboxBtn');
    if (addBtn) {
      addBtn.onclick = async () => {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/inbox`, { method: 'POST', body: JSON.stringify({ inInbox: true }) });
        toast('已加入待办（带「迭代」标识）');
        await loadState(true);
      };
    }

    const analyzeBtn = document.getElementById('drawerAnalyzeBtn');
    if (analyzeBtn) {
      analyzeBtn.onclick = async () => {
        try {
          await api(`/api/tasks/${encodeURIComponent(task.id)}/authorize`, {
            method: 'POST',
            body: JSON.stringify({
              mode: 'analyze',
              engine: state.config?.defaultEngine || 'agy',
              repoId: resolveTaskRepo(task)?.id || task.repoId,
            }),
          });
          toast('已加入待办并启动 AI 只读查代码');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const goBtn = document.getElementById('drawerGoInboxBtn');
    if (goBtn) {
      goBtn.onclick = () => {
        const id = task.id;
        state.nav = 'inbox';
        state.inboxSource = 'all';
        render();
        openDrawer(id, 'inbox');
      };
    }

    const rmBtn = document.getElementById('drawerRemoveInboxBtn');
    if (rmBtn) {
      rmBtn.onclick = async () => {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/inbox`, { method: 'POST', body: JSON.stringify({ inInbox: false }) });
        toast('已从待办移出');
        await loadState(true);
      };
    }
  }

  const pendingMoves = new Set();
  async function changeAzureState(taskId, opts = {}) {
    if (boardPreview || state.sprintSwitching || pendingMoves.has(taskId)) return;
    pendingMoves.add(taskId);
    try {
      await applyAzureState(taskId, opts);
    } finally {
      pendingMoves.delete(taskId);
      if (state.nav === 'sprint') renderSprintBoard();
    }
  }

  async function applyAzureState(taskId, opts) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const targetColumn = typeof opts === 'object' ? (opts.column || '') : '';
    const targetState = typeof opts === 'object' ? (opts.state || '') : String(opts || '');
    const prevState = task.azureState;
    const prevCol = task.boardColumn;
    const prevTaskboardCol = task.taskboardColumn;
    const prevStatus = task.status;

    // 乐观更新
    if (targetColumn) {
      task.taskboardColumn = targetColumn;
      task.boardColumn = colKeyFromName(targetColumn);
    } else if (targetState) {
      task.azureState = targetState;
      task.boardColumn = targetState === 'Done'
        ? 'done'
        : targetState === 'Test'
          ? 'to_test'
          : (targetState === 'In Progress' || targetState === 'Committed')
            ? 'in_progress'
            : 'planned';
    }
    if (state.nav === 'sprint') renderSprintBoard();

    const activeSprint = getActiveSprint();
    const isDone = (targetColumn && colKeyFromName(targetColumn) === 'done') || targetState === 'Done';
    const isPastSprint = String(activeSprint?.timeFrame || '').toLowerCase() === 'past';
    const label = targetColumn || targetState;
    try {
      await api(`/api/azure/work-items/${encodeURIComponent(taskId)}/state`, {
        method: 'POST',
        body: JSON.stringify({ ...(targetColumn ? { column: targetColumn } : { state: targetState }), fromSprint: state.nav === 'sprint' ? getActiveSprint()?.id : undefined }),
      });
      toast(isDone ? (isPastSprint ? `已同步 Azure 为「${label}」` : `已同步 Azure 为「${label}」并归档`) : `已同步 Azure 进度：${label}`);
      if (isDone && !isPastSprint && state.drawerTaskId === taskId) closeDrawer();
      await loadState(true).catch(() => toast('已写入 Azure，请刷新看板', 'error'));
    } catch (err) {
      // 回滚乐观状态，并主动从 Azure 拉回真实状态（绝不假装成功）
      task.azureState = prevState;
      task.boardColumn = prevCol;
      task.taskboardColumn = prevTaskboardCol;
      task.status = prevStatus;
      if (state.nav === 'sprint') renderSprintBoard();
      if (state.drawerTaskId === taskId) renderDrawer();
      toast(`同步 Azure 失败：${err.message}`, 'error');
      const curSp = getActiveSprint();
      if (state.nav !== 'sprint' || curSp?.id !== activeSprint?.id) return;
      const syncUrl = curSp?.id
        ? `/api/azure/sprint?iterationId=${encodeURIComponent(curSp.id)}`
        : '/api/azure/sprint';
      await api(syncUrl).catch(() => api('/api/azure/sprint').catch(() => {}));
      await loadState(true).catch(() => {});
    }
  }

  async function syncSprintIteration(targetIterationId = '', { silent = false, refresh = false } = {}) {
    if (pendingMoves.size) return toast('请等待本次进度同步完成');
    const generation = ++boardGeneration;
    const current = getActiveSprint();
    const id = targetIterationId || current?.id;
    const cached = boardCache.get(id);
    const target = current?.iterations?.find(it => it.id === id);
    if (target && current.id !== id) closeDrawer();
    boardPreview = cached || (target ? { sprint: { ...current, ...target }, tasks: [], loading: true } : null);
    state.sprintSwitching = true;
    if (state.nav === 'sprint') renderSprintBoard();
    try {
      const qs = targetIterationId ? `?iterationId=${encodeURIComponent(targetIterationId)}` : '';
      let r;
      let fellBackToCurrent = false;
      try {
        r = await api('/api/azure/sprint' + qs + (refresh ? (qs ? '&' : '?') + 'refresh=1' : ''));
      } catch (err) {
        // 所选迭代已被远端移除或项目上下文刚切换导致 404 时，自动回退拉取默认当前迭代自愈，防 404 死锁
        if (generation !== boardGeneration) return;
        if (targetIterationId && err?.status === 404) {
          r = await api('/api/azure/sprint');
          fellBackToCurrent = true;
        } else {
          throw err;
        }
      }
      if (generation !== boardGeneration) return;
      if (r.ok) {
        if (!silent && (refresh || fellBackToCurrent)) {
          const isPast = String(r.sprint?.timeFrame || '').toLowerCase() === 'past';
          if (fellBackToCurrent) {
            toast(`原选迭代已不存在，已自动切换至 ${r.sprint?.name || '当前迭代'}`);
          } else {
            toast(
              isPast
                ? `已切换至 ${r.sprint?.name || '历史迭代'}：共 ${r.total} 张（含已完成卡片）`
                : `已同步 ${r.sprint?.name || '迭代'}：共 ${r.total} 张${r.archivedCount ? `，已归档 ${r.archivedCount} 张` : ''}`
            );
          }
        }
        await loadState(true);
        if (generation !== boardGeneration) return;
        boardPreview = null;
        warmNeighbors(state.sprint);
      } else if (!silent) {
        toast(`同步失败：${r.error}`, 'error');
      }
    } catch (err) {
      if (generation === boardGeneration && !silent) toast(err.message, 'error');
    } finally {
      if (generation !== boardGeneration) return;
      if (boardPreview?.loading) boardPreview = null;
      state.sprintSwitching = false;
      if (state.nav === 'sprint') renderSprintBoard();
    }
  }

  const sprintIcon = i => '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">'+[
    '<rect x="2" y="2" width="16" height="16" rx="3" fill="#3970dd"/><path d="M5 6h2m2 0h6M5 10h2m2 0h6M5 14h2m2 0h6" stroke="white" stroke-width="1.4"/>',
    '<rect x="3" y="3" width="14" height="16" rx="2" fill="#e2a017"/><rect x="7" y="1" width="6" height="4" rx="1.5" fill="#ffe295" stroke="#bc8015"/><path d="m6 11 3 3 5-6" fill="none" stroke="white" stroke-width="2"/>',
    '<g fill="#da465c" stroke="#da465c" stroke-width="1.6" stroke-linecap="round"><rect x="6" y="6" width="8" height="11" rx="4"/><path d="M7 3l2 3m4-3-2 3M4 6l2 2m10-2-2 2M3 11h14M4 16l2-2m10 2-2-2"/></g><path d="M10 10v6" stroke="white"/>'][i]+'</svg>';

  function sprintPerson(task) {
    const name = cleanPersonDisplayName(task.assignee).replace(/\s+\S+\.\w+$/, '');
    return renderPersonBadge(name, { compact: true });
  }

  function sprintPaint(color) {
    if (!/^#[a-f0-9]{6}$/i.test(color)) return '';
    const [r,g,b] = color.slice(1).match(/../g).map(hex => {
      const n = parseInt(hex,16) / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    });
    const dark = r * .2126 + g * .7152 + b * .0722 < .18;
    return '--sprint-card-bg:' + color + ';--card-ink:' + (dark ? '#fff' : '#101526');
  }

  function sprintState(value) {
    if (!value) return '';
    const dot = ({ committed:'#007acc', 'in progress':'#007acc', done:'#339933', removed:'#ffffff' })[String(value).toLowerCase()];
    return `<span class="sprint-state"><i style="background:${typeof dot === 'string' ? dot : '#b2b2b2'}"></i>${esc(value)}</span>`;
  }

  function bindIterationMenu(trigger, current) {
    const menu = document.getElementById('iterationOptions');
    const options = Array.from(menu.children);
    const focus = i => {
      const el = options[Math.max(0, Math.min(i, options.length - 1))];
      el.focus({preventScroll:true});
      el.scrollIntoView({block:'nearest'});
    };
    trigger.setAttribute('popovertarget', menu.id);
    trigger.onclick = e => {
      e.preventDefault();
      if (menu.matches(':popover-open')) return menu.hidePopover();
      const rect = trigger.getBoundingClientRect();
      menu.style.left = rect.left + 'px';
      menu.style.top = rect.bottom + 4 + 'px';
      menu.showPopover();
      focus(options.findIndex(o => o.value === current));
    };
    menu.ontoggle = () => trigger.setAttribute('aria-expanded', String(menu.matches(':popover-open')));
    menu.onclick = e => {
      const id = e.target.closest('button')?.value;
      if (!id) return;
      menu.hidePopover();
      trigger.focus();
      if (id !== current) syncSprintIteration(id);
    };
    menu.onkeydown = e => {
      const idx = options.indexOf(document.activeElement);
      const next = {ArrowDown:idx+1,ArrowUp:idx-1,Home:0,End:options.length-1}[e.key];
      if (typeof next === 'number') { e.preventDefault(); focus(next); }
      if (e.key === 'Escape' || e.key === 'Tab') { menu.hidePopover(); trigger.focus(); }
    };
  }

  function renderSprintBoard() {
    const previous = els.detailPane.querySelector('.swimlane-wrap');
    const scrollXBefore = previous?.scrollLeft;
    const scrollYBefore = previous?.scrollTop;

    const activeSprint = getActiveSprint();
    const curSprintOrg = String(activeSprint?.organization || state.config?.azure?.organization || '')
      .trim()
      .replace(/\/+$/, '')
      .toLowerCase();
    const curSprintProj = String(activeSprint?.project || state.config?.azure?.project || '')
      .trim()
      .toLowerCase();
    const curSprintId = String(activeSprint?.id || '').trim();
    const isPastSprint = String(activeSprint?.timeFrame || '').toLowerCase() === 'past';
    const sprintItems = boardTasks().filter((t) => {
      if (t.source !== 'azure') return false;
      // 当前/未来迭代保持「已完成即归档隐藏」；历史迭代（上一迭代）保留已完成卡片在「完成」列供复盘查看
      if (t.sprintTeam && activeSprint?.team && activeSprint.team !== t.sprintTeam) return false;
      if (!activeSprint && t.sprintId) return false;
      if (t.inCurrentSprint === false) return false;
      if (curSprintId && t.sprintId) {
        if (String(t.sprintId).trim() !== curSprintId) return false;
      }
      const tOrg = String(t.organization || '').trim().replace(/\/+$/, '').toLowerCase();
      if (curSprintOrg && tOrg && tOrg !== curSprintOrg) return false;
      const tProj = String(t.project || '').trim().toLowerCase();
      if (curSprintProj && tProj && tProj !== curSprintProj) return false;
      return true;
    });
    const liveItems = sprintItems.filter(t => isPastSprint || !t.azureCompleted);
    const progress = new Map();
    for (const item of sprintItems) {
      if (!item.parentId || item.shortType === 'PBI') continue;
      const count = progress.get(item.parentId) || { done: 0, total: 0 };
      count.total++;
      if (Number.isFinite(item.remainingWork)) count.remaining = (count.remaining || 0) + item.remainingWork;
      if (item.azureCompleted || item.boardColumn === 'done') count.done++;
      progress.set(item.parentId, count);
    }
    const assignees = [...new Set(liveItems.map((t) => t.assignee || t.submitter || '未指派'))].sort();

    let filtered = liveItems;
    if (state.sprintAssignee !== 'all') {
      filtered = filtered.filter((t) => (t.assignee || t.submitter || '未指派') === state.sprintAssignee);
    }
    const q = state.sprintSearch.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q) ||
          (t.assignee || '').toLowerCase().includes(q) ||
          (t.parentTitle || '').toLowerCase().includes(q)
      );
    }

    const pbiList = filtered.filter((t) => t.shortType === 'PBI');
    const taskList = filtered.filter((t) => t.shortType !== 'PBI');

    // 当按负责人/搜索过滤后命中了 Task 但没命中其父 PBI，仍把对应父 PBI 泳道拉出来保持上下文
    const pbiMap = new Map();
    for (const p of pbiList) pbiMap.set(p.id, { pbi: p, tasks: [] });
    const orphanTasks = [];
    for (const tk of taskList) {
      if (tk.parentId && pbiMap.has(tk.parentId)) {
        pbiMap.get(tk.parentId).tasks.push(tk);
      } else if (tk.parentId) {
        const parentRef = liveItems.find((x) => x.id === tk.parentId);
        if (parentRef) {
          pbiMap.set(parentRef.id, { pbi: parentRef, tasks: [tk] });
        } else {
          orphanTasks.push(tk);
        }
      } else {
        orphanTasks.push(tk);
      }
    }

    const lanes = [...pbiMap.values()].sort((a,b) =>
      (a.pbi.sprintOrder ?? Infinity) - (b.pbi.sprintOrder ?? Infinity));
    if (orphanTasks.length > 0) {
      lanes.push({ pbi: null, tasks: orphanTasks });
    }

    const boardCols = getAzureColumns();
    const colKeyOf = (colName) => (boardCols.find((c) => c.name === colName)?.key || colKeyFromName(colName));

    const countByCol = (colName) =>
      taskList.filter((t) => resolveAzureColumn(t) === colName).length;

    const taskCardHtml = (t) => {
      const colName = resolveAzureColumn(t);
      const colKey = colKeyOf(colName);
      const isSelected = state.drawerTaskId === t.id && state.drawerMode !== 'inbox';
      const shortType = t.shortType || 'Task';
      const numId = t.azureWorkItemId || String(t.id || '').replace(/^AZ-/i, '');
      const rightTag = t.status === 'running'
        ? `<span class="board-ai-hint">AI 运行中</span>`
        : (t.inInbox ? `<span class="in-inbox-tag">待办</span>` : '');
      return `
        <button class="az-card ${shortType === 'Bug' ? 'is-bug-card' : ''} ${isSelected ? 'is-selected' : ''}" style="${sprintPaint(t.assigneeColor)}" data-col="${esc(colKey)}" data-drag-id="${esc(t.id)}" data-drawer-id="${esc(t.id)}" type="button">
          <div class="az-card-top">
            <span class="az-card-id-group" title="${esc(shortType)}">${sprintIcon(shortType === 'Bug' ? 2 : 1)} #${esc(numId)}</span>
            ${rightTag}
          </div>
          <div class="az-card-title" title="${esc(t.title)}">${esc(t.title)}</div>
          <div class="az-card-meta">
            ${sprintState(t.azureState)} ${sprintPerson(t)}
            ${Number.isFinite(t.remainingWork) ? `<span title="剩余工作量">余 ${t.remainingWork}</span>` : ''}
          </div>
        </button>
      `;
    };

    const laneHtml = ({ pbi, tasks }) => {
      const byCol = (name) => tasks.filter((t) => resolveAzureColumn(t) === name);
      const pbiSelected = pbi && state.drawerTaskId === pbi.id && state.drawerMode !== 'inbox';
      const pbiNum = pbi ? (pbi.azureWorkItemId || String(pbi.id || '').replace(/^AZ-/i, '')) : '';
      const count = progress.get(pbi?.id);
      const path = String(pbi?.title || '').split(/[｜|]/).map(x => x.trim()).filter(Boolean);
      const title = path.pop() || pbi?.title;
      const pbiCell = pbi
        ? `<button style="${sprintPaint(activeSprint?.stateColors?.[String(pbi.azureState).toLowerCase()])}" class="swim-pbi-cell ${pbiSelected ? 'is-selected' : ''}" data-drawer-id="${esc(pbi.id)}" type="button">
            <div class="az-card-top">
              <span class="az-card-id-group">${sprintIcon(0)} PBI #${esc(pbiNum)}</span>
              ${count ? `<span title="已完成 / 全部子任务">✓ ${count.done}/${count.total}</span>` : ''}
            </div>
            ${path.length ? `<div class="sprint-path">${esc(path.join(' / '))}</div>` : ''}
            <div class="az-card-title" title="${esc(pbi.title)}">${esc(title)}</div>
            <div class="az-card-meta">
              ${sprintState(pbi.azureState)} ${sprintPerson(pbi)}
              ${pbi.inInbox ? '<span class="in-inbox-tag">待办</span>' : ''}
              ${pbi.effort != null ? `<span>Effort ${esc(pbi.effort)}</span>` :
                count?.remaining != null ? `<span title="子任务剩余工作量">余 ${Number(count.remaining.toFixed(2))}</span>` : ''}
            </div>
          </button>`
        : `<div class="swim-pbi-cell orphan-lane">
            <div class="az-card-title" style="color:var(--text-muted)">未关联 PBI 的任务</div>
            <div class="az-card-meta"><span>共 ${tasks.length} 项</span></div>
          </div>`;
      const zonesHtml = boardCols.map((c) => {
        if (c.key === 'done' && !isPastSprint) {
          const unarchivedDone = byCol(c.name);
          return `<div class="swim-dropzone done-zone" data-drop-col="${esc(c.name)}">${unarchivedDone.map(taskCardHtml).join('')}<span class="swim-done-hint">拖入即完成归档</span></div>`;
        }
        return `<div class="swim-dropzone${c.key === 'done' ? ' done-zone' : ''}" data-drop-col="${esc(c.name)}">${byCol(c.name).map(taskCardHtml).join('')}</div>`;
      }).join('');
      return `<div class="swimlane-row">${pbiCell}${zonesHtml}</div>`;
    };

    const sprintName = activeSprint?.name || '当前迭代';
    const iterations = Array.isArray(activeSprint?.iterations) ? activeSprint.iterations : [];

    const switcherHtml = iterations.length > 0
      ? `
        <div class="sprint-iter-select-wrap">
          <button type="button" class="sprint-iter-select" id="sprintIterSelect" aria-label="选择迭代" aria-haspopup="listbox" aria-expanded="false" aria-controls="iterationOptions" value="${esc(curSprintId)}">${esc(sprintName)}</button>
          <div id="iterationOptions" popover="auto" role="listbox" aria-label="迭代列表">${iterations.map(it =>
            `<button type="button" class="sprint-option" role="option" aria-selected="${it.id === curSprintId}" value="${esc(it.id)}">${esc(it.name)}${it.timeFrame === 'current' ? '（当前）' : ''}</button>`).join('')}</div>
          <span class="sprint-iter-chevron" aria-hidden="true">▾</span>
        </div>
      `
      : `<span class="sprint-fallback-name">${esc(sprintName)}</span>`;

    const sprintColDot = (key) => (
      key === 'done'
        ? '#19b887'
        : key === 'to_test'
          ? '#f1a333'
          : key === 'in_progress'
            ? '#4799f6'
            : key === 'bug_confirm'
              ? '#ee6473'
              : '#94a1ba'
    );

    const html = `
      <div class="board-page">
        <header class="unified-top-header">
          <div class="unified-header-left">
            <h1 class="unified-page-title">迭代</h1>
            ${switcherHtml}
            <span class="board-count">${isPastSprint ? `${liveItems.length} 张（历史迭代）` : `${liveItems.length} 张活跃`}</span>
            <button class="sync-outline-btn" id="syncBoardBtn" type="button" ${state.sprintSwitching ? 'disabled' : ''}>${ICON_SYNC_MINI}<span>${state.sprintSwitching ? '同步中' : '同步'}</span></button>
          </div>
          <div class="unified-header-right">
            <div class="inbox-search-box">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="8"></circle>
                <path d="m21 21-4.3-4.3"></path>
              </svg>
              <input id="boardSearch" type="text" value="${esc(state.sprintSearch)}" placeholder="搜索卡片或需求..." autocomplete="off" />
            </div>
            <select class="board-select" id="assigneeFilter" aria-label="按负责人筛选">
              <option value="all">全部负责人</option>
              ${assignees.map((name) => `<option value="${esc(name)}" ${state.sprintAssignee === name ? 'selected' : ''}>${esc(name)}</option>`).join('')}
            </select>
          </div>
        </header>
        ${boardPreview && !boardPreview.loading ? `<div class="sprint-readonly">${state.sprintSwitching ? '正在刷新 · 暂时只读' : '同步未完成 · 当前为只读缓存，点击同步重试'}</div>` : ''}
        <div class="swimlane-wrap">
          <div class="swimlane-grid" style="--sprint-cols:${boardCols.length}">
            <div class="swimlane-head">
              <div class="swim-col-label"><span class="swim-col-title-wrap"><span class="col-color-dot" style="background:#5962ee"></span>需求 PBI</span><span class="board-col-count-pill">${pbiMap.size}</span></div>
              ${boardCols.map((c) => {
                const cnt = (c.key === 'done' && !isPastSprint) ? '归档' : countByCol(c.name);
                return `<div class="swim-col-label"><span class="swim-col-title-wrap"><span class="col-color-dot" style="background:${sprintColDot(c.key)}"></span>${esc(c.name)}</span><span class="board-col-count-pill">${cnt}</span></div>`;
              }).join('')}
            </div>
            ${boardPreview?.loading ? '<div class="sprint-loading" role="status">正在加载迭代…</div>' : lanes.length ? '' : `<div class="board-empty" style="padding:48px">${isPastSprint ? '该历史迭代下没有匹配的卡片' : '当前筛选下没有活跃卡片'}</div>`}
          </div>
        </div>
      </div>
    `;

    const reuse = previous?.dataset.sprint === curSprintId;
    const template = document.createElement('template');
    template.innerHTML = html;
    const grid = template.content.querySelector('.swimlane-grid');
    const oldRows = reuse ? previous.querySelectorAll('.swimlane-row') : [];
    const rows = document.createElement('template');
    for (const [idx,lane] of lanes.entries()) {
      const markup = laneHtml(lane);
      let row = oldRows[idx];
      if (row?.markup !== markup) {
        rows.innerHTML = markup;
        row = rows.content.firstElementChild;
        row.markup = markup;
      }
      grid.append(row);
    }
    if (reuse) {
      previous.replaceChildren(grid);
      template.content.querySelector('.swimlane-wrap').replaceWith(previous);
    }
    els.detailPane.replaceChildren(template.content);
    const wrap = els.detailPane.querySelector('.swimlane-wrap');
    wrap.dataset.sprint = curSprintId;
    if (previous?.dataset.sprint === curSprintId) wrap.scrollTo(scrollXBefore, scrollYBefore);
    document.getElementById('syncBoardBtn').onclick = () => {
      syncSprintIteration(curSprintId || '', { refresh:true });
    };
    const sprintIterSelect = document.getElementById('sprintIterSelect');
    if (sprintIterSelect) bindIterationMenu(sprintIterSelect, curSprintId);

    document.getElementById('assigneeFilter').onchange = (e) => {
      state.sprintAssignee = e.target.value;
      renderSprintBoard();
    };
    bindComposingSearchInput('boardSearch', 'sprintSearch', renderSprintBoard);

    // 点击卡片打开右侧抽屉
    els.detailPane.querySelectorAll('[data-drawer-id]').forEach((el) => {
      el.onclick = () => openDrawer(el.dataset.drawerId);
    });

    // HTML5 拖拽改状态并真实写回 Azure DevOps
    let draggedId = null;
    let sourceRow = null;
    els.detailPane.querySelectorAll('[data-drag-id]').forEach((card) => {
      card.draggable = !boardPreview && !state.sprintSwitching && !pendingMoves.has(card.dataset.dragId);
      card.ondragstart = (e) => {
        sourceRow = card.closest('.swimlane-row');
        draggedId = card.dataset.dragId;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggedId);
      };
      card.ondragend = () => {
        sourceRow = draggedId = null;
        card.classList.remove('dragging');
        els.detailPane.querySelectorAll('.drag-over').forEach((z) => z.classList.remove('drag-over'));
      };
    });

    els.detailPane.querySelectorAll('.swim-dropzone').forEach((zone) => {
      zone.ondragover = (e) => {
        if (!sourceRow?.contains(zone)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        zone.classList.add('drag-over');
      };
      zone.ondragleave = () => zone.classList.remove('drag-over');
      zone.ondrop = async (e) => {
        e.preventDefault();
        zone.classList.remove('drag-over');
        if (!sourceRow?.contains(zone)) return;
        const id = draggedId;
        sourceRow = null;
        const targetCol = zone.dataset.dropCol;
        draggedId = null;
        if (!id || !targetCol) return;
        const tk = state.tasks.find((t) => t.id === id);
        if (!tk || resolveAzureColumn(tk) === targetCol) return;
        await changeAzureState(id, { column: targetCol });
      };
    });

    if (state.drawerTaskId) renderDrawer();
  }

  const MAC_GLYPHS = {
    right: 'm9 6 6 6-6 6',
    select: 'm7 9 5-5 5 5m-10 6 5 5 5-5',
    plus: 'M5 12h14m-7-7v14',
    sync: 'M20 4v5h-5M4 20v-5h5M20 9A8.4 8.4 0 0 0 4 10m0 5a8.4 8.4 0 0 0 16-1',
    download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
    upload: 'M12 15V3m-5 5 5-5 5 5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
    more: 'M5 12h.1M12 12h.1M19 12h.1',
    close: 'M6 6l12 12M6 18 18 6',
    layers: 'm12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
    cpu: 'M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9 9h6v6H9zm0-7v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
    team: 'M14 20v-1a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v1M11.5 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0M16 4a3.5 3.5 0 0 1 0 7m1 3a5 5 0 0 1 5 5v1',
    archive: 'M3 4h18v4H3zM5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8m-9 4h4',
  };

  function macIcon(name, size = 16, strokeWidth = 1.8) {
    const w = name === 'more' ? 4 : strokeWidth;
    return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"><path d="${MAC_GLYPHS[name] || ''}"/></svg>`;
  }

  let _macSvgSeq = 0;
  function macLogo(name, size = 24) {
    const uid = ++_macSvgSeq;
    const shapes = {
      azure: '<path fill="#0078D4" d="M1 9.2 4 5.5l10.8-4.4v3L23 6.5v12.6L14.8 23v-3l-7.3-2.6v2.4L1 15.4z"/><path fill="#0098f7" d="M1 9.2 4 5.5l10.8-4.4v3L7.5 7v10.4L1 15.4z"/><path fill="white" d="m4 11 3.5-1.5V7l7.3-1.8v12.1l-7.3-1V14L4 13.3z"/>',
      ding: '<rect width="24" height="24" rx="5.5" fill="#1286ff"/><path fill="white" d="M4.3 4.2c3.1.75 10.2 2.5 14.6 3.99.9.3.88.88.41 1.73l-2.81 5.17h1.94L11.5 21l1.61-4.07h-1.94l1.05-2.54c-1.18.21-3.62.51-4.55-.47-.39-.4-.87-1.38-.72-1.57l5.8-.64c-2.41-.31-5.41-.54-6.47-1.58-.68-.67-.97-1.73-.89-1.88l8.13 1.05C10.08 8.2 6.45 7.79 5.1 5.91c-.44-.6-.72-1.11-.8-1.71Z"/>',
      agy: `<defs><linearGradient id="macAgySpectrum_${uid}" x1="0" y1=".5" x2="1" y2=".5"><stop stop-color="#3986ff"/><stop offset=".32" stop-color="#4b5aff"/><stop offset=".55" stop-color="#8b54ff"/><stop offset=".8" stop-color="#eb545e"/><stop offset="1" stop-color="#fa9b30"/></linearGradient></defs><path fill="none" stroke="url(#macAgySpectrum_${uid})" stroke-width="3.6" stroke-linecap="round" d="M2.8 18.8C7 18.3 8.2 5 12 5s5 13.3 9.2 13.8"/>`,
      codex: '<path d="M12 2.2c3-1.1 6.4.5 7.3 3.6a5.8 5.8 0 0 1 2.9 8 5.8 5.8 0 0 1-5.6 6.5A5.8 5.8 0 0 1 8 21a5.8 5.8 0 0 1-6.1-6.5 5.8 5.8 0 0 1 .9-7.2A5.8 5.8 0 0 1 9 3a6 6 0 0 1 3-.8Z" fill="#20232a"/><path d="m6.7 8.5 3.9 3.6-3.9 3.5m6-.4h4.4" stroke="white" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>',
      folder: `<defs><linearGradient id="macFolderBlue_${uid}" x2="0" y2="1"><stop stop-color="#8fdafe"/><stop offset="1" stop-color="#49a9ef"/></linearGradient></defs><path d="M1 6a2 2 0 0 1 2-2h6l2 2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2z" fill="#439de9"/><rect x="2.5" y="7" width="19" height="10" rx="1" fill="white"/><rect x="1" y="8" width="22" height="12.5" rx="2" fill="url(#macFolderBlue_${uid})"/>`,
    };
    return `<svg class="mac-logo" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${shapes[name] || ''}</svg>`;
  }

  function macTile(iconName, color) {
    return `<span class="mac-tile ${color}">${macIcon(iconName, 16, 1.9)}</span>`;
  }

  function getModelDisplayLabel(engine, selectedModel = '') {
    const bucket = state.engineModels?.[engine] || { defaultModel: '', models: [] };
    const models = Array.isArray(bucket.models) ? bucket.models : [];
    const effectiveId = selectedModel;
    if (!effectiveId) return '自动（跟随本机）';
    const found = models.find((m) => m.id === effectiveId);
    return found?.label || '原模型不可用，请重选';
  }

  function getAzRowSummary() {
    const az = state.azureStatus;
    const cfg = state.config || { azure: {} };
    const proj = az?.project || cfg.azure?.project || '';
    if (az?.loggedIn) {
      const who = az.user || '已登录';
      return {
        sub: proj ? `${esc(who)}<span class="mac-sep">·</span>${esc(proj)}` : esc(who),
        statusText: '已连接',
        statusOff: false,
      };
    }
    if (az?.loginInProgress) {
      return { sub: '正在等待浏览器完成授权…', statusText: '登录中', statusOff: true };
    }
    if (az?.tokenExpired) {
      return { sub: '登录凭证已过期，请重新登录', statusText: '未连接', statusOff: true };
    }
    return { sub: az?.cliInstalled === false ? '未检测到本机 az CLI' : '尚未登录', statusText: '未登录', statusOff: true };
  }

  function getDtRowSummary() {
    const cfg = state.config || { dingtalk: {} };
    const dt = cfg.dingtalk || {};
    const st = state.dingtalkStatus || {};
    const connected = Boolean(st.connected);
    const isPolling = dt.syncMode === 'polling';
    const hasTeamCreds = Boolean(
      st.hasTeamCredentials ||
      (dt.clientId && dt.hasSecret && Array.isArray(dt.processCodes) && dt.processCodes.length > 0)
    );
    const loggedIn = Boolean(st.loggedIn || (hasTeamCreds && dt.approverUserId && dt.verifiedAt));
    if (loggedIn) {
      const who = dt.approverUserName ? `${dt.approverUserName}（${dt.approverUserId}）` : dt.approverUserId;
      const syncPart = dt.lastSyncAt ? `<span class="mac-sep">·</span>上次同步 ${esc(relTime(dt.lastSyncAt))}` : '';
      return {
        sub: `${esc(who)}${syncPart}`,
        statusText: dt.syncMode === 'manual' ? '节省模式 · 手动同步' : connected ? (isPolling ? '已登录 · 轮询中' : '已登录') : '已登录',
        statusOff: false,
      };
    }
    if (st.oauthInProgress) {
      return { sub: '正在等待浏览器扫码确认…', statusText: '扫码中', statusOff: true };
    }
    if (dt.verifyError) {
      return { sub: esc(dt.verifyError), statusText: '验证未通过', statusOff: true };
    }
    if (hasTeamCreds && !dt.approverUserId) {
      return { sub: '团队接入码已就绪，请扫码或验证绑定个人账号', statusText: '待登录', statusOff: true };
    }
    return { sub: '粘贴团队接入码后扫码即可登录', statusText: '未登录', statusOff: true };
  }

  // 局部刷新设置页主列表行状态与归档计数（不关闭当前打开的 Sheet、不冲刷未保存草稿）
  function updateMacSettingsRowsInPlace() {
    const azInfo = getAzRowSummary();
    const azSubEl = document.getElementById('macAzRowSub');
    const azStEl = document.getElementById('macAzRowStatus');
    if (azSubEl) azSubEl.innerHTML = azInfo.sub;
    if (azStEl) {
      azStEl.textContent = azInfo.statusText;
      azStEl.classList.toggle('off', azInfo.statusOff);
    }

    const dtInfo = getDtRowSummary();
    const dtSubEl = document.getElementById('macDtRowSub');
    const dtStEl = document.getElementById('macDtRowStatus');
    if (dtSubEl) dtSubEl.innerHTML = dtInfo.sub;
    if (dtStEl) {
      dtStEl.textContent = dtInfo.statusText;
      dtStEl.classList.toggle('off', dtInfo.statusOff);
    }

    const archSubEl = document.getElementById('macArchivedSub');
    if (archSubEl) {
      const n = state.tasks.filter(hasArchive).length;
      archSubEl.textContent = n > 0 ? `查看已归档的 ${n} 条任务记录` : '查看已归档的任务记录';
    }
  }

  // 版本由本地服务读取应用包，避免写死旧版本号。
  function renderTopUpdaterInner() {
    const u = state.updateInfo;
    const currentVer = u?.currentVersion || state.appVersion;
    const versionLabel = currentVer ? `当前 v${esc(currentVer)}` : '正在读取版本…';
    if (u?.hasUpdate) {
      const notesBtn = u.notes
        ? '<button class="mac-btn" id="viewReleaseNotesBtn" type="button">更新说明</button>'
        : '';
      const dlBtn = u.hasDmg === false
        ? '<button class="mac-btn" id="downloadUpdateBtn" type="button" disabled>安装包准备中</button>'
        : `<button class="mac-update-primary-btn" id="downloadUpdateBtn" type="button" ${state.updateDownloading ? 'disabled' : ''}>${macIcon('download', 14, 2)}${state.updateDownloading ? '下载中…' : `立即更新 v${esc(u.latestVersion)}`}</button>`;
      return `<span class="mac-ver-tag">${versionLabel}</span>${notesBtn}${dlBtn}`;
    }
    const label = ({ latest: '已是最新版本', ready: '重启并更新', waiting: '等待空闲', error: '重新检查' })[state.updatePhase] || '检查更新';
    return `
      <span class="mac-ver-tag">${versionLabel}</span>
      ${state.updateHint ? `<small class="update-hint">${esc(state.updateHint)}</small>` : ''}
      <button class="mac-check-update-btn ${state.updateChecking ? 'is-checking' : ''}" id="checkUpdateBtn" type="button" ${state.updateChecking || state.updatePhase === 'waiting' ? 'disabled' : ''}>${macIcon('sync', 13, 2.1)}${state.updateChecking ? '检查中…' : label}</button>
    `;
  }

  function updateAboutCardInPlace() {
    renderNav();
    const topBar = document.getElementById('settingsTopUpdater');
    if (topBar) {
      topBar.innerHTML = renderTopUpdaterInner();
      bindAboutSettingsCardActions();
    }
  }

  async function downloadAppUpdate() {
    if (state.updateDownloading || state.updateInfo?.hasDmg === false) return;
    state.updateDownloading = true;
    updateAboutCardInPlace();
    try {
      const expectedVersion = state.updateInfo?.latestVersion || '';
      const r = await api('/api/system/update/download', {
        method: 'POST',
        body: JSON.stringify({ expectedVersion }),
      });
      if (r.downloaded) {
        toast(`已下载 ${r.fileName} 至「下载」目录并打开 Finder，退出应用（⌘Q）后拖入应用程序覆盖即可`);
      } else if (r.upToDate) {
        if (state.updateInfo) state.updateInfo.hasUpdate = false;
        const version = r.currentVersion || state.updateInfo?.currentVersion || state.appVersion;
        toast(version ? `当前已是最新版本 v${version}` : '当前已是最新版本');
      }
    } catch (err) {
      toast(err.message || '下载安装包失败', 'error');
      checkAppUpdate(false);
    } finally {
      state.updateDownloading = false;
      updateAboutCardInPlace();
    }
  }

  window.__devdeskHasEdits = () => Boolean(
    state.settingsDirty || state.settingsSheet ||
    Object.values(state.convInputDrafts).some(Boolean) ||
    Object.keys(state.constraintDrafts).length || Object.keys(state.planDrafts).length ||
    document.querySelector('dialog[open], [contenteditable="true"]:focus')
  );

  // Native checks may finish before the web view loads. Swift replays the last state on navigation.
  let updateTimer;
  window.__devdeskUpdate = ({ phase, message }) => {
    clearTimeout(updateTimer);
    state.updateChecking = ['check', 'download', 'verify'].includes(phase);
    state.updatePhase = phase;
    state.updateHint = phase === 'error' ? message : '';
    updateAboutCardInPlace();
    if (phase === 'latest') updateTimer = setTimeout(() => {
      state.updatePhase = 'idle';
      updateAboutCardInPlace();
    }, 3000);
  };

  async function checkAppUpdate(manual = false) {
    const native = window.webkit?.messageHandlers?.checkForUpdates;
    if (native) {
      if (manual) {
        window.__devdeskUpdate({ phase: 'check', message: '正在检查更新…' });
        native.postMessage(null);
      }
      return;
    }
    if (state.updateChecking) {
      if (manual) state.pendingManualUpdateToast = true;
      return;
    }
    state.updateChecking = true;
    if (manual) state.pendingManualUpdateToast = true;
    updateAboutCardInPlace();
    try {
      const info = await api(`/api/system/update?force=${manual ? '1' : '0'}`);
      state.updateInfo = info;
      if (state.pendingManualUpdateToast) {
        window.__devdeskUpdate({ phase: !info.ok ? 'error' : info.hasUpdate ? 'ready' : 'latest',
          message: info.error || '检查更新失败，请稍后重试' });
      }
    } catch (err) {
      if (state.pendingManualUpdateToast) window.__devdeskUpdate({ phase: 'error', message: err.message });
    } finally {
      state.updateChecking = false;
      state.pendingManualUpdateToast = false;
      updateAboutCardInPlace();
    }
  }

  function bindAboutSettingsCardActions() {
    const checkBtn = document.getElementById('checkUpdateBtn');
    if (checkBtn) {
      checkBtn.onclick = () => checkAppUpdate(true);
    }
    const dlBtn = document.getElementById('downloadUpdateBtn');
    if (dlBtn && !dlBtn.disabled) {
      dlBtn.onclick = () => downloadAppUpdate();
    }
    const notesBtn = document.getElementById('viewReleaseNotesBtn');
    if (notesBtn) {
      notesBtn.onclick = () => {
        const u = state.updateInfo;
        if (!u?.notes) return;
        const canDownloadDmg = u.hasDmg !== false;
        openModal({
          title: `DevDesk AI v${u.latestVersion} 更新说明`,
          desc: '下载新版 .dmg 后先退出当前应用（⌘Q），再拖入「应用程序」覆盖即可，本地配置与历史数据全部自动保留。',
          withInput: true,
          readOnly: true,
          initialValue: u.notes,
          confirmText: canDownloadDmg ? `立即更新 v${u.latestVersion}` : '知道了',
          cancelText: '关闭',
          onConfirm: canDownloadDmg
            ? async () => {
                await downloadAppUpdate();
              }
            : null,
        });
      };
    }
  }

  // 供 macOS 顶部应用菜单与右上角状态栏「检查更新…」直接唤起
  window.__devdeskTriggerUpdateCheck = () => {
    closeDrawer();
    if (state.nav !== 'settings' || state.settingsTab !== 'general') {
      state.nav = 'settings';
      state.settingsTab = 'general';
      loadAzureStatus();
      render();
    }
    checkAppUpdate(true);
  };

  function renderAzureSettingsCardInner() {
    const az = state.azureStatus;
    const cfg = state.config || { azure: {} };
    const statusLabel = az?.loggedIn
      ? `已连接${az?.user ? `（${az.user}）` : ''}`
      : (az?.loginInProgress
        ? '等待浏览器完成授权…'
        : (az?.tokenExpired ? '登录已过期，请重新登录' : (az?.cliInstalled === false ? '未检测到 az CLI' : '尚未登录')));
    return `
      <div class="mac-sheet-head">
        <h2>Azure DevOps</h2>
        <button class="mac-plain-btn" data-close-mac-sheet="1" type="button" aria-label="关闭">${macIcon('close', 18)}</button>
      </div>
      <p class="mac-sheet-desc">通过系统浏览器登录企业微软账号，自动探测并关联迭代看板项目。</p>
      <div class="mac-auth-bar">
        <span class="status-pill-plain is-truncatable" title="${esc(statusLabel)}">
          <span class="status-dot ${az?.loggedIn ? 'dot-green' : (az?.loginInProgress ? 'dot-indigo' : 'dot-gray')}"></span>
          <span class="status-pill-text">${esc(statusLabel)}</span>
        </span>
        <div class="mac-auth-actions">
          ${az?.loggedIn
            ? `<button class="btn btn-danger btn-sm" id="azLogoutBtn" type="button">退出</button>`
            : `<button class="btn btn-primary btn-sm" id="azLoginBtn" type="button" ${az?.loginInProgress ? 'disabled' : ''}>${az?.loginInProgress ? '等待授权…' : '浏览器登录 Azure'}</button>`}
        </div>
      </div>
      ${(az?.organization || cfg.azure?.organization)
        ? `<div style="margin-top:10px;font-size:12.5px;color:var(--text-muted)">当前关联：${esc(az?.organization || cfg.azure?.organization)}${(az?.project || cfg.azure?.project) ? ` / ${esc(az?.project || cfg.azure?.project)}` : ''}</div>`
        : ''}
      ${az?.loggedIn && ((az.organizations || []).length > 1 || (az.projects || []).length > 1) ? `
        <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
          ${(az.organizations || []).length > 1 ? `
            <div class="field">
              <label>选择组织</label>
              <select id="azOrgSelect">
                ${az.organizations.map((o) => `<option value="${esc(o.url)}" ${o.url === (az.organization || cfg.azure?.organization) ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}
              </select>
            </div>` : ''}
          ${(az.projects || []).length > 1 ? `
            <div class="field">
              <label>选择项目</label>
              <select id="azProjectSelect">
                ${az.projects.map((p) => `<option value="${esc(p)}" ${p === (az.project || cfg.azure?.project) ? 'selected' : ''}>${esc(p)}</option>`).join('')}
              </select>
            </div>` : ''}
          <div style="display:flex;justify-content:flex-end">
            <button class="btn btn-primary btn-sm" id="saveAzPickBtn" type="button">应用所选项目</button>
          </div>
        </div>
      ` : ''}
      ${az?.error ? `<div style="margin-top:10px;font-size:12px;color:var(--red)">${esc(az.error)}</div>` : ''}
    `;
  }

  function bindAzureSettingsCardActions() {
    const az = state.azureStatus;
    const cfg = state.config || { azure: {} };
    document.querySelectorAll('#azSettingsCard [data-close-mac-sheet]').forEach((b) => {
      b.onclick = closeMacSettingsSheet;
    });
    const azLogoutBtn = document.getElementById('azLogoutBtn');
    if (azLogoutBtn) {
      azLogoutBtn.onclick = async () => {
        azLogoutBtn.disabled = true;
        azLogoutBtn.textContent = '退出中';
        try {
          const r = await api('/api/azure/logout', { method: 'POST' });
          state.azureStatus = r.status;
          toast('已退出 Azure 登录并清除本地关联');
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          if (azLogoutBtn) {
            azLogoutBtn.disabled = false;
            azLogoutBtn.textContent = '退出';
          }
        }
      };
    }

    const azOrgSel = document.getElementById('azOrgSelect');
    if (azOrgSel) {
      azOrgSel.onchange = () => {
        const projSel = document.getElementById('azProjectSelect');
        const curOrg = (az?.organization || cfg.azure?.organization || '').replace(/\/+$/, '').toLowerCase();
        const nextOrg = azOrgSel.value.replace(/\/+$/, '').toLowerCase();
        if (projSel && nextOrg !== curOrg) {
          projSel.innerHTML = '<option value="">切换组织后请先点「应用所选项目」</option>';
          projSel.disabled = true;
        } else if (projSel && (az?.projects || []).length > 0) {
          projSel.innerHTML = az.projects.map((p) => `<option value="${esc(p)}" ${p === (az.project || cfg.azure?.project) ? 'selected' : ''}>${esc(p)}</option>`).join('');
          projSel.disabled = false;
        }
      };
    }

    const saveAzPickBtn = document.getElementById('saveAzPickBtn');
    if (saveAzPickBtn) {
      saveAzPickBtn.onclick = async () => {
        const organization = document.getElementById('azOrgSelect')?.value || az?.organization || cfg.azure?.organization || '';
        const projSel = document.getElementById('azProjectSelect');
        const project = projSel && !projSel.disabled ? (projSel.value || '') : '';
        try {
          const r = await api('/api/azure/configure', {
            method: 'POST',
            body: JSON.stringify({ organization, project }),
          });
          state.azureStatus = r.status;
          toast('已切换并关联所选 Azure 组织/项目');
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const azLoginBtn = document.getElementById('azLoginBtn');
    if (azLoginBtn) {
      azLoginBtn.onclick = async () => {
        const seqBefore = state._azEventSeq;
        azLoginBtn.disabled = true;
        azLoginBtn.textContent = '拉起登录页…';
        try {
          const r = await api('/api/azure/login', { method: 'POST' });
          toast(r.message || '已在浏览器打开 Azure 登录页，完成授权后将自动同步');
          if (state._azEventSeq === seqBefore && state.azureStatus) {
            state.azureStatus.loginInProgress = Boolean(r.loginInProgress);
            const azCard = document.getElementById('azSettingsCard');
            if (azCard) {
              azCard.innerHTML = renderAzureSettingsCardInner();
              bindAzureSettingsCardActions();
            }
            updateMacSettingsRowsInPlace();
          }
        } catch (err) {
          azLoginBtn.disabled = false;
          azLoginBtn.textContent = '浏览器登录 Azure';
          toast(err.message, 'error');
        }
      };
    }
  }

  function closeMacSettingsSheet() {
    state.settingsSheet = null;
    state.settingsDirty = false;
    state.dtShowReplaceBundle = false;
    state.dtAdminOpen = false;
    const backdrop = document.getElementById('macSheetBackdrop');
    if (backdrop) backdrop.hidden = true;
  }

  function openMacSettingsSheet(sheetKey) {
    state.settingsSheet = sheetKey;
    state.settingsDirty = false;
    state.dtShowReplaceBundle = false;
    renderMacSettingsSheet();
  }

  function renderDingTalkSettingsCardInner() {
    const cfg = state.config || { dingtalk: {} };
    const dt = cfg.dingtalk || {};
    const st = state.dingtalkStatus || {};
    const isPolling = dt.syncMode === 'polling';
    const hasTeamCreds = Boolean(
      st.hasTeamCredentials ||
      (dt.clientId && dt.hasSecret && Array.isArray(dt.processCodes) && dt.processCodes.length > 0)
    );
    const isLoggedIn = Boolean(st.loggedIn || (hasTeamCreds && dt.approverUserId && dt.verifiedAt));
    const whoLabel = dt.approverUserName
      ? `${dt.approverUserName}（${dt.approverUserId}）`
      : (dt.approverUserId || '');
    const statusLabel = isLoggedIn
      ? `已登录：${whoLabel}${dt.syncMode === 'manual' ? ' · 手动同步' : st.connected ? (isPolling ? ' · 轮询中' : ' · Stream 纯推送已连接（0 轮询）') : ' · 已暂停同步'}`
      : (st.oauthInProgress
        ? '等待浏览器完成钉钉扫码授权…'
        : (hasTeamCreds ? '团队凭证已就绪，请绑定你的钉钉账号' : '尚未登录（请先粘贴团队接入码）'));
    const callbackUrl = `http://127.0.0.1:${cfg.port || 3847}/api/dingtalk/oauth/callback`;

    return `
      <div class="mac-sheet-head">
        <h2>钉钉 OA 账号与接入</h2>
        <button class="mac-plain-btn" data-close-mac-sheet="1" type="button" aria-label="关闭">${macIcon('close', 18)}</button>
      </div>

      ${isLoggedIn ? `
        <div class="mac-auth-bar" style="margin-bottom:14px">
          <span class="status-pill-plain is-truncatable" id="dtSettingsStatusPill" title="${esc(statusLabel)}">
            <span class="status-dot dot-green"></span>
            <span class="status-pill-text">${esc(statusLabel)}</span>
          </span>
          <div class="mac-auth-actions">
            ${!st.connected && dt.syncMode !== 'manual' ? `<button class="btn btn-secondary btn-sm" id="connectDtBtn" type="button">恢复同步</button>` : ''}
            <button class="btn btn-secondary btn-sm" id="syncOaSettingsBtn" type="button">立即同步</button>
            <button class="btn btn-danger btn-sm" id="dtLogoutBtn" type="button">退出</button>
          </div>
        </div>
        <div class="dt-logged-summary">
          <div>当前监听工单模板：<code>${esc((dt.processCodes || []).join(', '))}</code></div>
          ${dt.lastSyncAt ? `<div>上次同步：${esc(relTime(dt.lastSyncAt))}</div>` : ''}
        </div>
      ` : `
        <p class="mac-sheet-desc">普通成员无需填写企业 ClientId，只需粘贴管理员分享的团队接入码，再扫码或验证本人账号即可。</p>
        <div class="dt-onboard-steps" style="margin-bottom:14px">
          <div class="dt-step-box ${hasTeamCreds ? 'is-done' : ''}">
            <div class="dt-step-title">
              <span class="dt-step-num">${hasTeamCreds ? '✓' : '1'}</span>
              <span>第一步：团队接入码</span>
              ${hasTeamCreds ? `<span class="dt-step-tag">已载入（${esc((dt.processCodes || []).join(', '))}）</span>` : ''}
              ${hasTeamCreds ? `<button class="mac-plain-btn is-action" id="dtToggleReplaceBundleBtn" type="button" style="margin-left:auto;font-size:12px">${state.dtShowReplaceBundle ? '收起' : '更换接入码'}</button>` : ''}
            </div>
            ${(!hasTeamCreds || state.dtShowReplaceBundle) ? `
              <div class="field-inline" style="margin-top:8px">
                <input class="dt-inline-input" id="dtSheetBundleInput" placeholder="粘贴 DEVDESK-DT1:... 团队接入码" />
                <button class="btn btn-primary btn-sm" id="dtSheetImportBtn" type="button">导入</button>
              </div>
            ` : ''}
          </div>

          <div class="dt-step-box ${!hasTeamCreds ? 'is-locked' : ''}">
            <div class="dt-step-title">
              <span class="dt-step-num">2</span>
              <span>第二步：登录你本人的钉钉账号</span>
            </div>
            <div style="margin-top:10px;display:flex;flex-direction:column;gap:10px">
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                <button class="btn btn-primary btn-sm" id="dtQrLoginBtn" type="button" ${!hasTeamCreds ? 'disabled' : ''}>${st.oauthInProgress ? '等待浏览器扫码…' : '钉钉扫码登录'}</button>
                <span style="font-size:12px;color:var(--text-subtle)">或输手机号 / UserID 直接验证：</span>
              </div>
              <div class="field-inline">
                <input class="dt-inline-input" id="dtIdentityInput" value="${esc(dt.approverUserId || '')}" placeholder="输入你的 11 位手机号或钉钉 UserID" ${!hasTeamCreds ? 'disabled' : ''} />
                <button class="btn btn-secondary btn-sm" id="dtVerifyLoginBtn" type="button" ${!hasTeamCreds ? 'disabled' : ''}>验证并登录</button>
              </div>
              ${dt.verifyError ? `<div class="dt-verify-error">${esc(dt.verifyError)}</div>` : ''}
            </div>
          </div>
        </div>
      `}

      <section class="dt-budget">
        <strong>同步与本机用量</strong>
        <span class="dt-usage">节省模式只在手动同步时查找新单，已有工单可单独刷新。定时轮询和 Stream 保存后自动启用。</span>
        <div class="dt-usage ${st.usage?.remaining <= 5 ? 'low' : ''}" data-dt-usage="full">${esc(usageText(st.usage,true))}</div>
        <div class="form-grid">
          <label class="field">同步方式
            <select id="dtSyncMode">
              <option value="manual" ${dt.syncMode === 'manual' ? 'selected' : ''}>节省模式 · 仅手动同步</option>
              <option value="polling" ${isPolling ? 'selected' : ''}>自定义 · 定时轮询</option>
              <option value="stream" ${dt.syncMode === 'stream' ? 'selected' : ''}>Stream · 仅限专用应用</option>
            </select>
          </label>
          <label class="field">每天最多请求次数
            <input type="number" min="1" max="10000" id="dtDailyLimit" value="${Number(dt.dailyLimit || 50)}" />
          </label>
          <label class="field" id="dtIntervalField">轮询间隔（秒）
            <input type="number" min="30" max="86400" id="dtPollSeconds" value="${Number(dt.pollIntervalSec || 1800)}" />
          </label>
        </div>
        <div class="dt-budget-foot">
          <span>北京时间零点恢复。含登录和失败请求，与钉钉付费统计可能不同。</span>
          <button class="btn btn-secondary btn-sm" id="saveDtBudget" type="button">保存同步设置</button>
        </div>
      </section>
      <details class="dt-admin-details" id="dtAdminDetails"  ${state.dtAdminOpen ? 'open' : ''}>
        <summary>管理员：手动配置企业应用凭证 / 导出团队接入码</summary>
        <div class="dt-admin-body">
          <div class="form-grid">
            <div class="field"><label>Client ID (AppKey)</label><input id="dtClientId" value="${esc(dt.clientId || '')}" placeholder="企业应用 ClientId" /></div>
            <div class="field"><label>Client Secret ${dt.hasSecret ? `（已保存 ${esc(dt.secretPreview)}）` : ''}</label><input id="dtClientSecret" type="password" placeholder="留空保持原密钥不变" /></div>
            <div class="field" style="grid-column:1 / -1">
              <label>指定工单模板 ProcessCode（必填白名单，多个用逗号分隔）</label>
              <input id="dtProcessCodes" value="${esc((dt.processCodes || []).join(', '))}" placeholder="如：PROC-XXXX-XXXX" />
              <div style="margin-top:5px;font-size:11.5px;line-height:1.45;color:var(--text-subtle)">在钉钉管理后台打开目标售后工单表单页，复制地址栏中的 <code style="font-family:var(--mono)">PROC-XXXX</code> 填入；仅同步此处配置的模板。</div>
            </div>
            <div class="field" style="grid-column:1 / -1">
              <label>你的个人钉钉 UserID（管理员自用可选）</label>
              <div class="field-inline">
                <input id="dtApproverUserId" value="${esc(dt.approverUserId || '')}" placeholder="员工 UserID（也可在上方直接扫码或手机号登录）" />
                <button class="btn btn-secondary btn-sm" id="lookupUserBtn" type="button">手机号查ID</button>
              </div>
            </div>
          </div>
          <div style="margin-top:10px;padding:8px 10px;border-radius:8px;background:#f5f7fb;font-size:11.5px;line-height:1.45;color:var(--text-muted)">
            开启同事「钉钉扫码登录」：请在钉钉开放平台该应用的「登录与分享 → 回调域名」添加 <code style="font-family:var(--mono);user-select:all">${esc(callbackUrl)}</code>
          </div>
          <div class="check-row">
            <label class="check-label"><input type="checkbox" id="dtOnlyMine" ${dt.onlyMyPendingTask !== false ? 'checked' : ''} /> 仅拉取当前审批节点流转到我的工单</label>
          </div>
          <div style="margin-top:14px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <button class="btn btn-secondary btn-sm" id="dtInlineExportBtn" type="button">复制团队接入码</button>
            <button class="btn btn-primary btn-sm" id="saveDtBtn" type="button">保存应用配置</button>
          </div>
        </div>
      </details>
    `;
  }

  function bindDingTalkSettingsCardActions() {
    const card = document.getElementById('dtSettingsCard');
    if (!card) return;
    const cfg = state.config || { dingtalk: {} };

    card.querySelectorAll('[data-close-mac-sheet]').forEach((b) => (b.onclick = closeMacSettingsSheet));
    const mode = card.querySelector('#dtSyncMode');
    const limit = card.querySelector('#dtDailyLimit');
    const interval = card.querySelector('#dtPollSeconds');
    const applyMode = () => {
      limit.disabled = mode.value === 'manual';
      if (limit.disabled) limit.value = 50;
      card.querySelector('#dtIntervalField').style.display = mode.value === 'polling' ? '' : 'none';
    };
    mode.onchange = applyMode;
    applyMode();
    const saveBudget = card.querySelector('#saveDtBudget');
    saveBudget.onclick = async () => {
      if (!limit.value || !limit.reportValidity() || (mode.value === 'polling' && (!interval.value || !interval.reportValidity()))) {
        return toast('请检查每日额度和同步间隔', 'error');
      }
      saveBudget.disabled = true;
      try {
        const dingtalk = {syncMode:mode.value, dailyLimit:Number(limit.value), autoConnect:mode.value !== 'manual'};
        if (mode.value === 'polling') dingtalk.pollIntervalSec = Number(interval.value);
        await api('/api/config', {method:'PUT', body:JSON.stringify({dingtalk})});
        state.settingsDirty = false;
        await loadState(true, {forceSettingsRender:true});
        toast('已保存同步设置，今日用量保持不变');
      } catch (err) { toast(err.message,'error'); }
      finally { saveBudget.disabled = false; }
    };
    const adminDetails = document.getElementById('dtAdminDetails');
    if (adminDetails) {
      adminDetails.addEventListener('toggle', () => {
        state.dtAdminOpen = adminDetails.open;
      });
    }
    card.querySelectorAll('input, textarea, select').forEach((el) => {
      el.addEventListener('input', () => (state.settingsDirty = true));
      el.addEventListener('change', () => (state.settingsDirty = true));
    });

    const toggleRepBtn = document.getElementById('dtToggleReplaceBundleBtn');
    if (toggleRepBtn) {
      toggleRepBtn.onclick = () => {
        state.dtShowReplaceBundle = !state.dtShowReplaceBundle;
        renderMacSettingsSheet();
      };
    }

    const importBtn = document.getElementById('dtSheetImportBtn');
    if (importBtn) {
      importBtn.onclick = async () => {
        const bundle = document.getElementById('dtSheetBundleInput')?.value.trim() || '';
        if (!bundle) return toast('请先粘贴 DEVDESK-DT1:... 团队接入码', 'error');
        importBtn.disabled = true;
        try {
          await api('/api/dingtalk/import-bundle', { method: 'POST', body: JSON.stringify({ bundle }) });
          state.dtShowReplaceBundle = false;
          state.settingsDirty = false;
          toast('团队接入码已载入，请继续完成第二步登录你的钉钉账号');
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
          importBtn.disabled = false;
        }
      };
    }

    const qrBtn = document.getElementById('dtQrLoginBtn');
    if (qrBtn) {
      qrBtn.onclick = async () => {
        qrBtn.disabled = true;
        qrBtn.textContent = '拉起扫码页…';
        try {
          await api('/api/dingtalk/oauth/start', { method: 'POST', body: '{}' });
          state.settingsDirty = false;
          toast('已在系统浏览器打开钉钉扫码页，手机扫码确认后此处将自动显示已登录');
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
          qrBtn.disabled = false;
          qrBtn.textContent = '钉钉扫码登录';
        }
      };
    }

    const verifyBtn = document.getElementById('dtVerifyLoginBtn');
    if (verifyBtn) {
      verifyBtn.onclick = async () => {
        const identity = document.getElementById('dtIdentityInput')?.value.trim() || '';
        if (!identity) return toast('请输入你的 11 位手机号或钉钉 UserID', 'error');
        verifyBtn.disabled = true;
        verifyBtn.textContent = '验证中…';
        try {
          const r = await api('/api/dingtalk/verify', { method: 'POST', body: JSON.stringify({ identity }) });
          state.settingsDirty = false;
          toast(`钉钉已登录：${r.userName ? `${r.userName}（${r.userId}）` : r.userId} · 售后工单同步正常`);
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          state.settingsDirty = false;
          toast(err.message, 'error');
          await loadState(true, { forceSettingsRender: true });
        }
      };
    }

    const logoutBtn = document.getElementById('dtLogoutBtn');
    if (logoutBtn) {
      logoutBtn.onclick = async () => {
        logoutBtn.disabled = true;
        logoutBtn.textContent = '退出中';
        try {
          await api('/api/dingtalk/logout', { method: 'POST', body: '{}' });
          state.settingsDirty = false;
          toast('已退出个人钉钉账号（团队接入凭证已保留，可随时重新登录）');
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
          logoutBtn.disabled = false;
          logoutBtn.textContent = '退出';
        }
      };
    }

    const collectDtPayload = () => {
      const codesRaw = document.getElementById('dtProcessCodes')?.value || '';
      const processCodes = codesRaw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      return {
        clientId: document.getElementById('dtClientId')?.value.trim() || '',
        clientSecret: document.getElementById('dtClientSecret')?.value.trim() || '',
        approverUserId: document.getElementById('dtApproverUserId')?.value.trim() || '',
        processCodes,
        onlyMyPendingTask: document.getElementById('dtOnlyMine') ? document.getElementById('dtOnlyMine').checked : true,
      };
    };

    const saveDtBtn = document.getElementById('saveDtBtn');
    if (saveDtBtn) {
      saveDtBtn.onclick = async () => {
        const payload = collectDtPayload();
        saveDtBtn.disabled = true;
        saveDtBtn.textContent = '保存中…';
        try {
          await api('/api/config', { method: 'PUT', body: JSON.stringify({ dingtalk: payload }) });
          state.settingsDirty = false;
          // 若管理员同时填齐了个人 UserID 与模板，顺带自动跑一次三步握手自检激活已登录态
          if (payload.clientId && (payload.clientSecret || cfg.dingtalk?.hasSecret) && payload.processCodes.length > 0 && payload.approverUserId) {
            try {
              const vr = await api('/api/dingtalk/verify', { method: 'POST', body: '{}' });
              toast(`应用配置已保存并登录成功：${vr.userName ? `${vr.userName}（${vr.userId}）` : vr.userId}`);
            } catch (vErr) {
              toast(`配置已保存，但连通性自检未通过：${vErr.message}`, 'error');
            }
          } else {
            toast('企业应用凭证已保存（本机权限 0600），可导出团队接入码发给同事');
          }
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          const latestBtn = document.getElementById('saveDtBtn');
          if (latestBtn) {
            latestBtn.disabled = false;
            latestBtn.textContent = '保存应用配置';
          }
        }
      };
    }

    const inlineExpBtn = document.getElementById('dtInlineExportBtn');
    if (inlineExpBtn) {
      inlineExpBtn.onclick = async () => {
        try {
          if (state.settingsDirty) {
            await api('/api/config', { method: 'PUT', body: JSON.stringify({ dingtalk: collectDtPayload() }) });
            state.settingsDirty = false;
          }
          const r = await api('/api/dingtalk/export-bundle', { method: 'POST' });
          openModal({
            title: '复制钉钉团队接入码',
            desc: '发给本部门同事粘贴到第一步即可免填 ClientId / Secret / 模板码（已自动剔除你的个人 UserID，仅限内部私发）。',
            withInput: true,
            initialValue: r.bundle,
            readOnly: true,
            confirmText: '复制并关闭',
            onConfirm: async (val) => {
              const copied = await copyText(val);
              toast(copied ? '已复制团队接入码' : '复制失败，请手动选中后按 ⌘C', copied ? 'info' : 'error');
            },
          });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const lookupBtn = document.getElementById('lookupUserBtn');
    if (lookupBtn) {
      lookupBtn.onclick = () => {
        openModal({
          title: '用手机号查询钉钉 UserID',
          desc: '仅调用钉钉只读通讯录接口换取你的 UserID，不会保存手机号到本地。',
          withInput: true,
          placeholder: '输入你绑定钉钉的 11 位手机号',
          confirmText: '查询并回填',
          onConfirm: async (mobile) => {
            try {
              const r = await api('/api/dingtalk/lookup-user', { method: 'POST', body: JSON.stringify({ mobile }) });
              const uidEl = document.getElementById('dtApproverUserId');
              if (uidEl) uidEl.value = r.userId;
              const idEl = document.getElementById('dtIdentityInput');
              if (idEl) idEl.value = r.userId;
              state.settingsDirty = true;
              toast(`已查到 UserID：${r.userId}`);
            } catch (err) {
              toast(err.message, 'error');
            }
          },
        });
      };
    }

    const syncBtn = document.getElementById('syncOaSettingsBtn');
    if (syncBtn) {
      syncBtn.onclick = async () => {
        syncBtn.disabled = true;
        syncBtn.textContent = '同步中';
        try {
          const r = await api('/api/dingtalk/sync', { method: 'POST' });
          toast(r.message || `OA 同步完成：新增 ${r.synced}，更新 ${r.updated}，归档 ${r.archived || 0}，撤销 ${r.canceled}`);
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          const latestBtn = document.getElementById('syncOaSettingsBtn') || syncBtn;
          latestBtn.disabled = false;
          latestBtn.textContent = '立即同步';
        }
      };
    }

    const connectBtn = document.getElementById('connectDtBtn');
    if (connectBtn) {
      connectBtn.onclick = async () => {
        try {
          await api('/api/dingtalk/connect', { method: 'POST' });
          toast('已恢复同步');
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }
  }

  function renderMacSettingsSheet() {
    const backdrop = document.getElementById('macSheetBackdrop');
    const card = document.getElementById('macSheetCard');
    if (!backdrop || !card) return;
    if (!state.settingsSheet) {
      backdrop.hidden = true;
      card.innerHTML = '';
      return;
    }
    const cfg = state.config || { repos: [], dingtalk: {}, azure: {} };
    backdrop.hidden = false;

    if (state.settingsSheet === 'azure') {
      card.innerHTML = `<div id="azSettingsCard">${renderAzureSettingsCardInner()}</div>`;
      bindAzureSettingsCardActions();
      return;
    }

    if (state.settingsSheet === 'dingtalk') {
      card.innerHTML = `<div id="dtSettingsCard">${renderDingTalkSettingsCardInner()}</div>`;
      bindDingTalkSettingsCardActions();
      return;
    }

    if (state.settingsSheet === 'team') {
      card.innerHTML = `
        <div class="mac-sheet-head">
          <h2>团队配置共享</h2>
          <button class="mac-plain-btn" data-close-mac-sheet="1" type="button" aria-label="关闭">${macIcon('close', 18)}</button>
        </div>
        <p class="mac-sheet-desc">一键导出或导入企业钉钉应用配置与审批模板，导出时自动剔除你的个人 UserID，导入时不会覆盖你本机已填的个人 UserID。</p>
        <div class="mac-group" style="background:#fafbfc">
          <div class="mac-row is-plain-divider">
            <div class="mac-pair"><strong>导入团队配置</strong><small>粘贴同事发给你的 DEVDESK-DT1 配置串</small></div>
            <button class="mac-btn" id="importDtBundleBtn" type="button">${macIcon('download', 14)}导入…</button>
          </div>
          <div class="mac-row is-plain-divider">
            <div class="mac-pair"><strong>导出团队配置</strong><small>生成不含个人 UserID 的加密配置串（仅限内部私发）</small></div>
            <button class="mac-btn" id="exportDtBundleBtn" type="button">${macIcon('upload', 14)}导出…</button>
          </div>
        </div>
      `;
      card.querySelectorAll('[data-close-mac-sheet]').forEach((b) => (b.onclick = closeMacSettingsSheet));
      document.getElementById('exportDtBundleBtn').onclick = async () => {
        try {
          const r = await api('/api/dingtalk/export-bundle', { method: 'POST' });
          openModal({
            title: '导出钉钉团队配置',
            desc: '警告：该配置串包含企业应用 Secret，仅限团队内部私发，切勿公开发布！已自动剔除你的个人 UserID。点击「复制并关闭」后才会写入剪贴板。',
            withInput: true,
            initialValue: r.bundle,
            readOnly: true,
            confirmText: '复制并关闭',
            onConfirm: async (val) => {
              const copied = await copyText(val);
              toast(copied ? '已复制团队配置串' : '复制失败，请手动选中后按 ⌘C', copied ? 'info' : 'error');
            },
          });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      document.getElementById('importDtBundleBtn').onclick = () => {
        openModal({
          title: '导入钉钉团队配置',
          desc: '粘贴管理员发给你的 DEVDESK-DT1:... 配置串。导入不会覆盖你本机已填的个人 UserID。',
          withInput: true,
          placeholder: 'DEVDESK-DT1:...',
          confirmText: '导入配置',
          onConfirm: async (bundle) => {
            try {
              const r = await api('/api/dingtalk/import-bundle', {
                method: 'POST',
                body: JSON.stringify({ bundle }),
              });
              toast(
                r.hasApproverUserId
                  ? '团队配置已导入（保留了你现有的个人 UserID）'
                  : '团队配置已导入，请打开「钉钉 OA → 配置…」填入你的个人 UserID'
              );
              state.settingsSheet = null;
              await loadState(true, { forceSettingsRender: true });
            } catch (err) {
              toast(err.message, 'error');
            }
          },
        });
      };
      return;
    }

    if (state.settingsSheet === 'add-repo') {
      card.innerHTML = `
        <div class="mac-sheet-head">
          <h2>添加本地代码仓库</h2>
          <button class="mac-plain-btn" data-close-mac-sheet="1" type="button" aria-label="关闭">${macIcon('close', 18)}</button>
        </div>
        <p class="mac-sheet-desc">AI 仅在独立 git worktree 隔离分支内修改代码并执行测试门禁，不会污染你当前工作目录。</p>
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="field"><label>项目显示名</label><input id="newRepoName" placeholder="例如：管理后台" /></div>
          <div class="field">
            <label>本地绝对路径</label>
            <div class="field-inline">
              <input id="newRepoPath" placeholder="/Users/..." />
              <button class="btn btn-secondary btn-sm" id="pickFolderBtn" type="button">选择文件夹</button>
            </div>
          </div>
          <div class="form-grid">
            <div class="field"><label>开发基线分支（PR → test）</label><input id="newRepoBranch" value="main" /></div>
            <div class="field"><label>PR 平台</label><select id="newRepoPlatform"><option value="azure">Azure DevOps</option></select></div>
          </div>
          <div class="field"><label>测试命令（可选，失败或超时将阻断提交与推送）</label><input id="newRepoTestCmd" placeholder="例如：npm test 或 pnpm test" /></div>
        </div>
        <div class="mac-sheet-foot">
          <span></span>
          <div class="mac-sheet-foot-right">
            <button class="btn btn-secondary btn-sm" data-close-mac-sheet="1" type="button">取消</button>
            <button class="btn btn-primary btn-sm" id="addRepoBtn" type="button">添加仓库</button>
          </div>
        </div>
      `;
      card.querySelectorAll('[data-close-mac-sheet]').forEach((b) => (b.onclick = closeMacSettingsSheet));
      card.querySelectorAll('input, textarea, select').forEach((el) => {
        el.addEventListener('input', () => (state.settingsDirty = true));
        el.addEventListener('change', () => (state.settingsDirty = true));
      });
      document.getElementById('pickFolderBtn').onclick = async () => {
        const btn = document.getElementById('pickFolderBtn');
        btn.disabled = true;
        btn.textContent = '打开中';
        try {
          const r = await api('/api/system/pick-folder', { method: 'POST' });
          if (r.ok && r.path) {
            document.getElementById('newRepoPath').value = r.path;
            const nameInput = document.getElementById('newRepoName');
            if (!nameInput.value.trim() && r.suggestedName) {
              nameInput.value = r.suggestedName;
            }
            if (r.baseBranch) {
              document.getElementById('newRepoBranch').value = r.baseBranch;
            }
            state.settingsDirty = true;
            toast(`已选中目录：${r.suggestedName || r.path}`);
          }
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = '选择文件夹';
        }
      };
      document.getElementById('addRepoBtn').onclick = async () => {
        const name = document.getElementById('newRepoName').value.trim();
        const repoPath = document.getElementById('newRepoPath').value.trim();
        const baseBranch = document.getElementById('newRepoBranch').value.trim() || 'main';
        const prPlatform = document.getElementById('newRepoPlatform').value;
        const testCommand = document.getElementById('newRepoTestCmd')?.value.trim() || '';
        if (!name || !repoPath) return toast('请填写名称和本地绝对路径', 'error');
        try {
          const latestRepos = state.config?.repos || [];
          const repos = [
            ...latestRepos,
            { id: `repo-${Date.now()}`, name, path: repoPath, baseBranch, prPlatform, testCommand, isDefault: latestRepos.length === 0, isSandbox: false },
          ];
          await api('/api/config', { method: 'PUT', body: JSON.stringify({ repos }) });
          toast('已添加本地仓库');
          state.settingsSheet = null;
          state.settingsDirty = false;
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      return;
    }

    if (String(state.settingsSheet).startsWith('repo:')) {
      const repoId = String(state.settingsSheet).slice(5);
      const targetRepo = (cfg.repos || []).find((r) => r.id === repoId);
      if (!targetRepo) {
        closeMacSettingsSheet();
        return;
      }
      card.innerHTML = `
        <div class="mac-sheet-head">
          <h2>管理仓库 · ${esc(targetRepo.name)}</h2>
          <button class="mac-plain-btn" data-close-mac-sheet="1" type="button" aria-label="关闭">${macIcon('close', 18)}</button>
        </div>
        <p class="mac-sheet-desc" style="font-family:var(--mono);word-break:break-all">${esc(targetRepo.path)}</p>
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="field"><label>开发基线分支（PR → test）</label><input id="editRepoBranch" value="${esc(targetRepo.baseBranch || 'main')}" /></div>
          <div class="field"><label>测试命令（可选）</label><input id="editRepoTestCmd" value="${esc(targetRepo.testCommand || '')}" placeholder="留空表示跳过测试" /></div>
        </div>
        <div class="mac-sheet-foot">
          <div style="display:inline-flex;gap:12px;align-items:center">
            <button class="mac-plain-btn is-danger" data-del-repo-id="${esc(targetRepo.id)}" id="confirmDelRepoBtn" type="button">移除映射</button>
            ${!targetRepo.isDefault ? `<button class="mac-plain-btn is-action" id="setDefaultRepoBtn" type="button">设为默认仓库</button>` : '<span style="font-size:12px;color:#737986">当前默认仓库</span>'}
          </div>
          <div class="mac-sheet-foot-right">
            <button class="btn btn-secondary btn-sm" data-close-mac-sheet="1" type="button">取消</button>
            <button class="btn btn-primary btn-sm" id="saveEditRepoBtn" type="button">保存</button>
          </div>
        </div>
      `;
      card.querySelectorAll('[data-close-mac-sheet]').forEach((b) => (b.onclick = closeMacSettingsSheet));
      card.querySelectorAll('input').forEach((el) => {
        el.addEventListener('input', () => (state.settingsDirty = true));
      });
      const setDefBtn = document.getElementById('setDefaultRepoBtn');
      if (setDefBtn) {
        setDefBtn.onclick = async () => {
          try {
            const repos = (state.config?.repos || []).map((r) => ({ ...r, isDefault: r.id === targetRepo.id }));
            await api('/api/config', { method: 'PUT', body: JSON.stringify({ repos }) });
            toast(`已将「${targetRepo.name}」设为默认仓库`);
            state.settingsSheet = null;
            state.settingsDirty = false;
            await loadState(true, { forceSettingsRender: true });
          } catch (err) {
            toast(err.message, 'error');
          }
        };
      }
      document.getElementById('confirmDelRepoBtn').onclick = async () => {
        try {
          const repos = (state.config?.repos || []).filter((r) => r.id !== targetRepo.id);
          if (repos.length > 0 && !repos.some((r) => r.isDefault)) {
            repos[0].isDefault = true;
          }
          await api('/api/config', { method: 'PUT', body: JSON.stringify({ repos }) });
          toast('已移除仓库');
          state.settingsSheet = null;
          state.settingsDirty = false;
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      document.getElementById('saveEditRepoBtn').onclick = async () => {
        const baseBranch = document.getElementById('editRepoBranch').value.trim() || 'main';
        const testCommand = document.getElementById('editRepoTestCmd').value.trim();
        try {
          const repos = (state.config?.repos || []).map((r) =>
            r.id === targetRepo.id ? { ...r, baseBranch, testCommand } : r
          );
          await api('/api/config', { method: 'PUT', body: JSON.stringify({ repos }) });
          toast('仓库设置已更新');
          state.settingsSheet = null;
          state.settingsDirty = false;
          await loadState(true, { forceSettingsRender: true });
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }
  }

  function renderSettingsPage() {
    const cfg = state.config || { repos: [], dingtalk: {}, azure: {}, redlines: [] };
    const archivedTasks = state.tasks.filter(hasArchive);

    if (state.settingsTab === 'archived') {
      state.settingsDirty = false;
      state.settingsSheet = null;
      let filtered = archivedTasks;
      if (state.archiveSource !== 'all') {
        filtered = filtered.filter((t) => t.source === state.archiveSource);
      }
      const q = state.archiveSearch.trim().toLowerCase();
      if (q) {
        filtered = filtered.filter(
          (t) =>
            t.title.toLowerCase().includes(q) ||
            t.id.toLowerCase().includes(q) ||
            (t.assignee || t.submitter || '').toLowerCase().includes(q)
        );
      }

      const rowsHtml = filtered.length > 0
        ? filtered
            .map(
              (t) => `
            <div class="mac-row is-plain-divider">
              <div class="mac-left">
                <div class="mac-pair">
                  <strong>${esc(t.title)}</strong>
                  <small>${esc(t.id)} · ${esc(t.sourceLabel || (t.source === 'azure' ? 'Azure' : '钉钉'))} · ${esc(t.assignee || t.submitter || '未知')} · ${esc(t.archiveReason || (t.verifyOA ? '待办已结束 · 原单待同步' : '待办 · ' + (t.inboxArchive?.reason || '已结束')))} · ${esc(relTime(t.archivedAt || t.inboxArchive?.at || t.updatedAt))}</small>
                </div>
              </div>
              <div class="mac-right">
                ${t.verifyOA ? '<small>待核实原单</small>' : t.status === 'archived' || t.azureCompleted || !t.inboxArchive
                  ? '<small>按原平台同步</small>'
                  : `<button class="mac-btn" data-unarchive-id="${esc(t.id)}" type="button">恢复到待办</button>` }
              </div>
            </div>
          `
            )
            .join('')
        : `
          <div class="mac-row is-plain-divider">
            <div class="mac-left">
              ${macTile('archive', 'gray')}
              <div class="mac-pair"><strong>暂无已归档记录</strong><small>已完成或手动结束的任务会自动归档到这里</small></div>
            </div>
          </div>
        `;

      els.detailPane.innerHTML = `
        <div class="mac-settings-page">
          <div class="mac-version-bar" id="settingsTopUpdater">${renderTopUpdaterInner()}</div>
          <div class="mac-settings-content">
            <div class="mac-back-row">
              <button class="mac-plain-btn is-action" id="backToGeneralSettingsBtn" type="button">‹ 返回设置</button>
            </div>
            <h1 class="mac-settings-title">已归档 <span style="font-size:15px;font-weight:500;color:#737986">${archivedTasks.length}</span></h1>
            <div class="archive-toolbar" style="margin-bottom:16px">
              <div class="type-seg" id="archSourceSeg">
                <button type="button" data-src="all" class="${state.archiveSource === 'all' ? 'active' : ''}">全部</button>
                <button type="button" data-src="dingtalk" class="${state.archiveSource === 'dingtalk' ? 'active' : ''}">钉钉</button>
                <button type="button" data-src="azure" class="${state.archiveSource === 'azure' ? 'active' : ''}">迭代</button>
              </div>
              <input class="board-search" id="archSearch" value="${esc(state.archiveSearch)}" placeholder="搜索已归档记录..." style="width:240px;background:#fff" />
            </div>
            <div class="mac-group">${rowsHtml}</div>
          </div>
        </div>
      `;

      bindAboutSettingsCardActions();
      document.getElementById('backToGeneralSettingsBtn').onclick = () => {
        state.settingsTab = 'general';
        renderSettingsPage();
      };
      els.detailPane.querySelectorAll('#archSourceSeg button').forEach((b) => {
        b.onclick = () => {
          state.archiveSource = b.dataset.src;
          renderSettingsPage();
        };
      });
      bindComposingSearchInput('archSearch', 'archiveSearch', renderSettingsPage);
      els.detailPane.querySelectorAll('[data-unarchive-id]').forEach((b) => {
        b.onclick = async () => {
          try {
            await api(`/api/tasks/${encodeURIComponent(b.dataset.unarchiveId)}/unarchive`, { method: 'POST' });
            toast('已恢复到待办，原平台状态未修改');
            await loadState(true);
          } catch (err) { toast(err.message, 'error'); }
        };
      });
      return;
    }

    const prevScrollEl = els.detailPane.querySelector('.mac-settings-page');
    const savedScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;

    const azSummary = getAzRowSummary();
    const dtSummary = getDtRowSummary();
    const curEngine = (cfg.defaultEngine || 'agy') === 'codex' ? 'codex' : 'agy';
    const curMaxJobs = Math.min(5, Math.max(1, Number(cfg.maxConcurrentRuns) || 2));
    const curAgyModel = cfg.defaultModels?.agy || '';
    const curCodexModel = cfg.defaultModels?.codex || '';

    const reposRowsHtml = (cfg.repos || []).length > 0
      ? (cfg.repos || [])
          .map(
            (r) => `
          <div class="mac-row">
            <div class="mac-left">
              ${macLogo('folder', 24)}
              <div class="mac-pair">
                <strong>${esc(r.name)}${r.isDefault ? '<span class="mac-default-tag">默认</span>' : ''}</strong>
                <small>${esc(r.path)}${r.baseBranch ? ` · ${esc(r.baseBranch)}` : ''}${r.testCommand ? ` · ${esc(r.testCommand)}` : ''}</small>
              </div>
            </div>
            <div class="mac-right">
              <button class="mac-more-btn" data-manage-repo-id="${esc(r.id)}" type="button" aria-label="管理 ${esc(r.name)}">${macIcon('more', 18)}</button>
            </div>
          </div>
        `
          )
          .join('')
      : `
        <div class="mac-row">
          <div class="mac-left">
            ${macLogo('folder', 24)}
            <div class="mac-pair">
              <strong>尚未添加本地代码仓库</strong>
              <small>点击右上角「+ 添加仓库」绑定本地 Git 目录</small>
            </div>
          </div>
        </div>
      `;

    els.detailPane.innerHTML = `
      <div class="mac-settings-page">
        <div class="mac-version-bar" id="settingsTopUpdater">${renderTopUpdaterInner()}</div>
        <div class="mac-settings-content">
          <h1 class="mac-settings-title">设置</h1>

          <section class="mac-section">
            <div class="mac-section-head">
              <h2>账号与服务</h2>
            </div>
            <div class="mac-group">
              <div class="mac-row">
                <div class="mac-left">
                  ${macLogo('azure', 24)}
                  <div class="mac-pair">
                    <strong>Azure DevOps</strong>
                    <small id="macAzRowSub">${azSummary.sub}</small>
                  </div>
                </div>
                <div class="mac-right">
                  <span class="mac-status ${azSummary.statusOff ? 'off' : ''}" id="macAzRowStatus">${azSummary.statusText}</span>
                  <button class="mac-btn" id="openAzSheetBtn" type="button">配置…</button>
                </div>
              </div>

              <div class="mac-row">
                <div class="mac-left">
                  ${macLogo('ding', 24)}
                  <div class="mac-pair">
                    <strong>钉钉 OA</strong>
                    <small id="macDtRowSub">${dtSummary.sub}</small>
                  </div>
                </div>
                <div class="mac-right">
                  <span class="mac-status ${dtSummary.statusOff ? 'off' : ''}" id="macDtRowStatus">${dtSummary.statusText}</span>
                  <button class="mac-btn" id="openDtSheetBtn" type="button">配置…</button>
                </div>
              </div>

              <div class="mac-row">
                <div class="mac-left">
                  ${macTile('team', 'sky')}
                  <div class="mac-pair">
                    <strong>团队配置</strong>
                    <small>导入或导出审批模板</small>
                  </div>
                </div>
                <div class="mac-right">
                  <button class="mac-btn" id="openTeamSheetBtn" type="button">管理…</button>
                </div>
              </div>
            </div>
          </section>

          <section class="mac-section">
            <div class="mac-section-head">
              <h2>AI 引擎与模型</h2>
              <button class="mac-plain-btn" id="refreshModelsBtn" type="button" title="重新探测本机 CLI 可用模型">刷新模型</button>
            </div>
            <div class="mac-group">
              ${['codex', 'agy'].map(key => {
                const info = state.engineModels[key];
                return `<div class="mac-row"><div class="mac-left">
                  ${macLogo(key, 24)}<div class="mac-pair">
                    <strong>${key === 'agy' ? 'AGY' : 'Codex'}</strong>
                    <small>${info.version ? 'v' + esc(info.version) + ' · ' : ''}${esc(info.message || '正在检测…')}</small>
                  </div></div><div class="mac-right">
                  <button class="mac-plain-btn" data-guide="${key}">安装指引</button>
                  <button class="mac-btn" data-pick-engine="${key}">选择程序…</button>
                </div></div>`;
              }).join('')}
              <div class="mac-row">
                <div class="mac-left">
                  ${macTile('cpu', 'purple')}
                  <div class="mac-pair">
                    <strong>默认引擎</strong>
                    <small>新任务优先使用的引擎</small>
                  </div>
                </div>
                <div class="mac-right">
                  <label class="mac-select">
                    <span class="mac-select-text" id="defaultEngineText">${curEngine === 'codex' ? 'Codex' : 'AGY'}</span>
                    <span class="mac-select-chevron">${macIcon('select', 13, 2.4)}</span>
                    <select id="defaultEngineSel" aria-label="默认引擎">
                      <option value="agy" ${curEngine === 'agy' ? 'selected' : ''}>AGY</option>
                      <option value="codex" ${curEngine === 'codex' ? 'selected' : ''}>Codex</option>
                    </select>
                  </label>
                </div>
              </div>

              <div class="mac-row">
                <div class="mac-left">
                  ${macTile('layers', 'orange')}
                  <div class="mac-pair">
                    <strong>最大并发</strong>
                    <small>可同时运行 1–5 个任务</small>
                  </div>
                </div>
                <div class="mac-right">
                  <label class="mac-select">
                    <span class="mac-select-text" id="maxConcurrentText">${curMaxJobs}</span>
                    <span class="mac-select-chevron">${macIcon('select', 13, 2.4)}</span>
                    <select id="maxConcurrentSel" aria-label="最大并发">
                      ${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${n === curMaxJobs ? 'selected' : ''}>${n}</option>`).join('')}
                    </select>
                  </label>
                </div>
              </div>

              <div class="mac-row">
                <div class="mac-left">
                  ${macLogo('agy', 24)}
                  <div class="mac-pair">
                    <strong>AGY 默认模型</strong>
                  </div>
                </div>
                <div class="mac-right">
                  <label class="mac-select">
                    <span class="mac-select-text" id="defaultAgyModelText">${esc(getModelDisplayLabel('agy', curAgyModel))}</span>
                    <span class="mac-select-chevron">${macIcon('select', 13, 2.4)}</span>
                    <select id="defaultAgyModelSel" aria-label="AGY 默认模型">${renderModelOptions('agy', curAgyModel)}</select>
                  </label>
                </div>
              </div>

              <div class="mac-row">
                <div class="mac-left">
                  ${macLogo('codex', 24)}
                  <div class="mac-pair">
                    <strong>Codex 默认模型</strong>
                  </div>
                </div>
                <div class="mac-right">
                  <label class="mac-select">
                    <span class="mac-select-text" id="defaultCodexModelText">${esc(getModelDisplayLabel('codex', curCodexModel))}</span>
                    <span class="mac-select-chevron">${macIcon('select', 13, 2.4)}</span>
                    <select id="defaultCodexModelSel" aria-label="Codex 默认模型">${renderModelOptions('codex', curCodexModel)}</select>
                  </label>
                </div>
              </div>
            </div>
          </section>

          <section class="mac-section">
            <div class="mac-section-head">
              <h2>本地代码仓库</h2>
              <button class="mac-plain-btn is-action" id="openAddRepoSheetBtn" type="button">${macIcon('plus', 14, 2.2)}添加仓库</button>
            </div>
            <div class="mac-group">
              ${reposRowsHtml}
            </div>
          </section>

          <section class="mac-section">
            <div class="mac-group">
              <div class="mac-row mac-link-row" id="openArchivedRow" data-stab="archived" role="button" tabindex="0">
                <div class="mac-left">
                  ${macTile('archive', 'gray')}
                  <div class="mac-pair">
                    <strong>已归档</strong>
                    <small id="macArchivedSub">${archivedTasks.length > 0 ? `查看已归档的 ${archivedTasks.length} 条任务记录` : '查看已归档的任务记录'}</small>
                  </div>
                </div>
                <div class="mac-right">
                  <span class="mac-arrow">${macIcon('right', 16, 2.4)}</span>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>

      <div class="mac-sheet-backdrop" id="macSheetBackdrop" hidden>
        <div class="mac-sheet-card" id="macSheetCard" role="dialog" aria-modal="true"></div>
      </div>
    `;

    bindAboutSettingsCardActions();

    const macSheetBackdrop = document.getElementById('macSheetBackdrop');
    macSheetBackdrop.addEventListener('click', (e) => {
      if (e.target === macSheetBackdrop) closeMacSettingsSheet();
    });

    document.getElementById('openAzSheetBtn').onclick = () => openMacSettingsSheet('azure');
    document.getElementById('openDtSheetBtn').onclick = () => openMacSettingsSheet('dingtalk');
    document.getElementById('openTeamSheetBtn').onclick = () => openMacSettingsSheet('team');
    document.getElementById('openAddRepoSheetBtn').onclick = () => openMacSettingsSheet('add-repo');

    els.detailPane.querySelectorAll('[data-manage-repo-id]').forEach((btn) => {
      btn.onclick = () => openMacSettingsSheet(`repo:${btn.dataset.manageRepoId}`);
    });

    const openArchivedRow = document.getElementById('openArchivedRow');
    openArchivedRow.onclick = () => {
      state.settingsTab = 'archived';
      renderSettingsPage();
    };
    openArchivedRow.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        state.settingsTab = 'archived';
        renderSettingsPage();
      }
    };

    const persistEngineSettings = async () => {
      const defaultEngine = document.getElementById('defaultEngineSel').value;
      const maxConcurrentRuns = Math.min(5, Math.max(1, Number(document.getElementById('maxConcurrentSel').value) || 2));
      const defaultModels = {
        agy: document.getElementById('defaultAgyModelSel').value,
        codex: document.getElementById('defaultCodexModelSel').value,
      };
      document.getElementById('defaultEngineText').textContent = defaultEngine === 'codex' ? 'Codex' : 'AGY';
      document.getElementById('maxConcurrentText').textContent = String(maxConcurrentRuns);
      document.getElementById('defaultAgyModelText').textContent = getModelDisplayLabel('agy', defaultModels.agy);
      document.getElementById('defaultCodexModelText').textContent = getModelDisplayLabel('codex', defaultModels.codex);
      try {
        await api('/api/config', {
          method: 'PUT',
          body: JSON.stringify({ defaultEngine, maxConcurrentRuns, defaultModels }),
        });
        toast('引擎与模型设置已更新');
        await loadState(true, { forceSettingsRender: true });
      } catch (err) {
        toast(err.message, 'error');
        renderSettingsPage();
      }
    };

    ['defaultEngineSel', 'maxConcurrentSel', 'defaultAgyModelSel', 'defaultCodexModelSel'].forEach((id) => {
      const sel = document.getElementById(id);
      if (sel) sel.onchange = persistEngineSettings;
    });

    document.querySelectorAll('[data-guide]').forEach(btn => {
      btn.onclick = () => openModal({
        title: '安装与登录',
        desc: btn.dataset.guide === 'codex'
          ? '在终端执行 npm install -g @openai/codex，安装后运行 codex login。已有 CLI 可通过选择程序定位 codex 文件，然后刷新模型。'
          : '请通过 Antigravity 官方渠道安装 AGY CLI，在终端执行 agy login，完成登录后刷新模型。已有 CLI 可直接选择 agy 文件。',
        confirmText: '知道了', onConfirm: () => {},
      });
    });
    document.querySelectorAll('[data-pick-engine]').forEach(btn => {
      btn.onclick = async () => {
        try {
          const r = await api('/api/system/pick-engine?engine=' + btn.dataset.pickEngine, { method: 'POST' });
          if (r.ok) { await loadEngineModels(true); renderDetail(); }
        } catch (err) { toast(err.message, 'error'); }
      };
    });
    document.getElementById('refreshModelsBtn').onclick = async () => {
      const btn = document.getElementById('refreshModelsBtn');
      btn.disabled = true;
      btn.textContent = '刷新中…';
      try {
        const ok = await loadEngineModels(true);
        if (!ok) {
          toast('刷新本机模型失败，请检查服务端状态', 'error');
        } else {
          toast('重新检测完成，请查看各引擎状态');
        }
        renderDetail();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        const latestBtn = document.getElementById('refreshModelsBtn') || btn;
        latestBtn.disabled = false;
        latestBtn.textContent = '刷新模型';
      }
    };

    const nextScrollEl = els.detailPane.querySelector('.mac-settings-page');
    if (nextScrollEl && savedScrollTop > 0) {
      nextScrollEl.scrollTop = savedScrollTop;
    }

    if (state.settingsSheet) {
      renderMacSettingsSheet();
    }
  }

  function renderDetail({ fromBackground = false } = {}) {
    if (fromBackground && isActiveSearchComposing()) {
      state._pendingDetailRender = true;
      return;
    }
    const activeEl = document.activeElement;
    const preserveSearchFocus =
      fromBackground && activeEl && SEARCH_INPUT_IDS.has(activeEl.id)
        ? {
            id: activeEl.id,
            value: activeEl.value,
            start: activeEl.selectionStart,
            end: activeEl.selectionEnd,
          }
        : null;
    state._pendingDetailRender = false;
    if (state.nav === 'inbox') renderInboxBoard();
    else if (state.nav === 'dingtalk') renderDingTalkPage();
    else if (state.nav === 'settings') renderSettingsPage();
    else if (state.nav === 'sprint') renderSprintBoard();
    else renderInboxBoard();

    if (preserveSearchFocus) {
      const next = document.getElementById(preserveSearchFocus.id);
      if (next) {
        if (next.value !== preserveSearchFocus.value) {
          next.value = preserveSearchFocus.value;
        }
        next.focus();
        try {
          next.setSelectionRange(preserveSearchFocus.start, preserveSearchFocus.end);
        } catch {
          // ignore
        }
      }
    }
  }

  function render() {
    renderNav();
    renderDetail();
  }

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.onclick = () => {
      state.nav = btn.dataset.nav;
      state.tab = 'all';
      if (state.nav !== 'settings') {
        state.settingsDirty = false;
        state.settingsSheet = null;
      }
      closeDrawer();
      if (state.nav === 'settings') {
        loadAzureStatus();
      } else if (state.nav === 'sprint') {
        const curSp = getActiveSprint();
        if (!Array.isArray(curSp?.iterations) || curSp.iterations.length === 0 ||
            state.tasks.some(t => t.source === 'azure' && t.sprintId === curSp.id &&
              t.inCurrentSprint !== false && !Array.isArray(t.richSections))) {
          syncSprintIteration(curSp?.id || '', { silent: true });
        } else { restoreBoards(); warmNeighbors(curSp); }
      }
      render();
    };
  });

  els.drawerBackdrop.addEventListener('click', (e) => {
    if (e.target === els.drawerBackdrop) closeDrawer();
  });

  // 抽屉内任意缩略图点击弹大图 + 图片加载失败优雅降级（不依赖内联事件处理器）
  els.drawerPanel.addEventListener('click', (e) => {
    const moreMenu = els.drawerPanel.querySelector('#chatMoreMenu[open]');
    if (moreMenu && !moreMenu.contains(e.target)) {
      moreMenu.removeAttribute('open');
    }
    const picBtn = e.target.closest?.('[data-lightbox-src]');
    if (!picBtn || picBtn.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    openImageLightbox({
      src: picBtn.dataset.lightboxSrc,
      name: picBtn.dataset.lightboxName || '卡片截图',
      triggerEl: picBtn,
    });
  });
  els.drawerPanel.addEventListener('error', (e) => {
    const imgEl = e.target;
    if (!(imgEl instanceof HTMLImageElement)) return;
    const btn = imgEl.closest('.task-pic-btn');
    if (!btn) return;
    btn.classList.add('is-broken');
    btn.removeAttribute('data-lightbox-src');
    btn.disabled = true;
    const frame = btn.querySelector('.task-pic-frame');
    if (frame) {
      frame.innerHTML = `<span class="task-pic-broken-tip">图片暂无法加载（请确认 Azure 已登录后点「同步」刷新）</span>`;
    }
  }, true);

  // 大图弹窗：点击图片本体保持打开，点击图片外任意空白区域或右上角 × 即刻关闭大图（不误关底层任务抽屉）
  if (els.imgLightboxBackdrop) {
    els.imgLightboxBackdrop.addEventListener('click', (e) => {
      if (e.target === els.imgLightboxImg) return;
      closeImageLightbox();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (els.imgLightboxBackdrop && !els.imgLightboxBackdrop.hidden) {
      e.preventDefault();
      closeImageLightbox();
      return;
    }
    if (!els.modalBackdrop.hidden) {
      els.modalCancel?.click();
      return;
    }
    if (state.settingsSheet) {
      closeMacSettingsSheet();
      return;
    }
    if (!els.drawerBackdrop.hidden) {
      closeDrawer();
    }
  });

  function connectEvents() {
    const es = new EventSource('/api/events');
    let connected = false;
    es.addEventListener('open', () => {
      if (connected) loadState(true, {fromEvent:true});
      connected = true;
    });
    es.addEventListener('state:changed', e => {
      if (state.sprintSwitching && JSON.parse(e.data).reason === 'azure-sync') return;
      loadState(true, { fromEvent: true });
    });
    for (const type of ['delta','input','followup']) {
      es.addEventListener('task:' + type, e => streamEvent(type, JSON.parse(e.data)));
    }
    es.addEventListener('task:stage', (e) => {
      try {
        const payload = JSON.parse(e.data);
        const task = state.tasks.find((t) => t.id === payload.taskId);
        if (task) {
          task.runStage = payload.runStage;
          const shortStage = String(payload.runStage || 'AI 执行中').replace(/[。.…]+$/g, '');
          document.querySelectorAll(`[data-stage-id="${CSS.escape(task.id)}"]`).forEach((pill) => {
            pill.textContent = shortStage;
            pill.title = payload.runStage || '';
          });
          const bar = document.getElementById('liveStageBar');
          const activeTaskId = state.drawerTaskId || state.selectedId;
          if (bar && activeTaskId === task.id) {
            const labelSpan = bar.querySelector('span:nth-child(2)');
            if (labelSpan) labelSpan.textContent = payload.runStage;
            else bar.innerHTML = `<span class="status-dot dot-indigo"></span><span>${esc(payload.runStage)}</span>`;
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('azure:status', (e) => {
      try {
        state._azEventSeq += 1;
        const nextAz = JSON.parse(e.data);
        const wasLoggedIn = Boolean(state.azureStatus?.loggedIn);
        const wasPending = Boolean(state.azureStatus?.loginInProgress);
        state.azureStatus = nextAz;
        if (state.config?.azure && nextAz.configured) {
          state.config.azure.organization = nextAz.organization || state.config.azure.organization;
          state.config.azure.project = nextAz.project || state.config.azure.project;
        }
        if (!wasLoggedIn && nextAz.loggedIn && wasPending) {
          toast(`Azure 已自动登录${nextAz.user ? `（${nextAz.user}）` : ''}`);
        }
        if (state.nav === 'settings') {
          const hasSettingsFocus =
            state.settingsTab === 'general' &&
            els.detailPane.contains(document.activeElement) &&
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
          if (state.settingsTab === 'general' && !state.settingsDirty && !hasSettingsFocus && !state.settingsSheet) {
            renderDetail();
          } else {
            const azCard = document.getElementById('azSettingsCard');
            const hasAzInputFocus = Boolean(
              azCard &&
              azCard.contains(document.activeElement) &&
              ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
            );
            if (azCard && (!hasAzInputFocus || (!wasLoggedIn && nextAz.loggedIn))) {
              azCard.innerHTML = renderAzureSettingsCardInner();
              bindAzureSettingsCardActions();
            }
            updateMacSettingsRowsInPlace();
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('dingtalk:usage', e => showUsage(JSON.parse(e.data)));
    es.addEventListener('dingtalk:status', (e) => {
      try {
        const nextDt = JSON.parse(e.data);
        const wasLoggedIn = Boolean(state.dingtalkStatus?.loggedIn);
        const wasOauthPending = Boolean(state.dingtalkStatus?.oauthInProgress);
        state.dingtalkStatus = nextDt;
        if (nextDt.usage) showUsage(nextDt.usage);
        if (state.config?.dingtalk) state.config.dingtalk.lastSyncAt = nextDt.lastSyncAt;
        if (state.config?.dingtalk) {
          if (nextDt.approverUserId !== undefined) state.config.dingtalk.approverUserId = nextDt.approverUserId;
          if (nextDt.approverUserName !== undefined) state.config.dingtalk.approverUserName = nextDt.approverUserName;
          if (nextDt.verifiedAt !== undefined) state.config.dingtalk.verifiedAt = nextDt.verifiedAt;
          if (nextDt.verifyError !== undefined) state.config.dingtalk.verifyError = nextDt.verifyError;
        }
        if (!wasLoggedIn && nextDt.loggedIn && wasOauthPending) {
          const who = nextDt.approverUserName ? `${nextDt.approverUserName}（${nextDt.approverUserId}）` : nextDt.approverUserId;
          toast(`钉钉已扫码登录（${who}），售后工单同步已开启`);
        }
        if (state.nav === 'settings') {
          const hasSettingsFocus =
            state.settingsTab === 'general' &&
            els.detailPane.contains(document.activeElement) &&
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
          if (state.settingsTab === 'general' && !state.settingsDirty && !hasSettingsFocus && !state.settingsSheet) {
            renderDetail();
          } else {
            const dtCard = document.getElementById('dtSettingsCard');
            const hasDtInputFocus = Boolean(
              dtCard &&
              dtCard.contains(document.activeElement) &&
              ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
            );
            if (dtCard && !state.settingsDirty && !hasDtInputFocus) {
              dtCard.innerHTML = renderDingTalkSettingsCardInner();
              bindDingTalkSettingsCardActions();
            } else if (dtCard) {
              const qrBtnEl = document.getElementById('dtQrLoginBtn');
              if (qrBtnEl) {
                qrBtnEl.disabled = !nextDt.hasTeamCredentials;
                qrBtnEl.textContent = nextDt.oauthInProgress ? '等待浏览器扫码…' : '钉钉扫码登录';
              }
            }
            updateMacSettingsRowsInPlace();
          }
        } else if (state.nav === 'dingtalk') {
          const hasDtFocus =
            els.detailPane.contains(document.activeElement) &&
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
          if (!hasDtFocus) {
            renderDingTalkPage();
          }
        }
        if (state.nav === 'inbox') {
          const pill = els.detailPane.querySelector('.sync-pill');
          if (pill) {
            const dtConnected = Boolean(state.dingtalkStatus?.connected);
            const syncText = state.dingtalkStatus?.loggedIn && state.config?.dingtalk?.syncMode === 'manual' ? '已登录 · 手动同步' : dtConnected ? (state.config?.dingtalk?.syncMode === 'polling' ? '已同步 · 轮询中' : '已同步') : '未连接钉钉';
            pill.innerHTML = `<span class="status-dot ${dtConnected ? 'dot-green' : 'dot-gray'}"></span>${esc(syncText)}`;
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('task:log', (e) => {
      try {
        const payload = JSON.parse(e.data);
        const task = state.tasks.find((t) => t.id === payload.taskId);
        if (task) {
          task.liveLogs = [...(task.liveLogs || []), ...(payload.lines || [])].slice(-240);
          const consoleEl = document.getElementById('liveConsole');
          const activeTaskId = state.drawerTaskId || state.selectedId;
          if (consoleEl && activeTaskId === task.id) {
            consoleEl.textContent = task.liveLogs.join('\n');
            consoleEl.scrollTop = consoleEl.scrollHeight;
          }
        }
      } catch {
        // ignore
      }
    });
  }

  window.addEventListener('focus', () => {
    if (state.nav === 'settings' || state.azureStatus?.loginInProgress) {
      loadAzureStatus();
    }
  });

  loadState(false).then(() => {
    loadAzureStatus();
    loadEngineModels();
    checkAppUpdate(false);
    setInterval(() => checkAppUpdate(false), 12 * 3600 * 1000);
    connectEvents();
  });
})();
