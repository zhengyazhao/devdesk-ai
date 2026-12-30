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
    sprintType: 'all', // all | PBI | Task
    sprintSearch: '',
    settingsTab: 'general', // general | archived
    settingsDirty: false,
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
      agy: { defaultModel: '', source: 'fallback', models: [], families: [] },
      codex: { defaultModel: '', defaultReasoningEffort: 'medium', source: 'fallback', models: [], families: [] },
    },
    oaTemplates: [],
    expandedDiffIds: new Set(),
    constraintDrafts: {},
    planDrafts: {},
    modelDrafts: {},
    modelFamilyDrafts: {},
    modelLevelDrafts: {},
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
  };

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

  function getAzureColumns() {
    const cols = state.sprint?.columns;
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
      throw new Error(data.error || `请求失败（${res.status}）`);
    }
    return data;
  }

  async function loadState(preserveSelection = true, { fromEvent = false, forceSettingsRender = false } = {}) {
    const data = await api('/api/state');
    if (data.version) {
      state.appVersion = data.version;
    }
    state.tasks = data.tasks || [];
    state.logs = data.logs || [];
    state.sprint = data.sprint || null;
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
      (state.settingsDirty || hasSettingsFocus);
    renderNav();
    if (protectSettingsDraft) {
      const archTab = els.detailPane.querySelector('[data-stab="archived"]');
      if (archTab) {
        archTab.textContent = `已归档 ${state.tasks.filter((t) => t.status === 'archived').length}`;
      }
      updateSettingsStatusStripInPlace();
    } else if (!inDrawerEdit || state.nav !== 'inbox') {
      renderDetail();
    } else {
      renderInboxBoard();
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
        if (state.settingsTab === 'general' && !isEditingSettings) {
          renderDetail();
        } else {
          const azCard = document.getElementById('azSettingsCard');
          if (azCard && !azCard.contains(document.activeElement)) {
            azCard.innerHTML = renderAzureSettingsCardInner();
            bindAzureSettingsCardActions();
          }
          updateSettingsStatusStripInPlace();
        }
      }
    } catch {
      // ignore
    }
  }

  async function loadEngineModels(force = false) {
    try {
      const r = await api(`/api/engines/models${force ? '?refresh=1' : ''}`);
      if (r.agy && r.codex) {
        state.engineModels = { agy: r.agy, codex: r.codex };
        const activeTag = document.activeElement?.tagName;
        const isEditing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag);
        const isEditingSettings = state.nav === 'settings' && (state.settingsDirty || isEditing);
        if (state.nav === 'settings' && state.settingsTab === 'general' && !isEditingSettings) {
          renderDetail();
        }
        if (state.drawerTaskId && !isEditing) {
          renderDrawer();
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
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
    const items = [`<option value="" ${!selectedFamilyId ? 'selected' : ''}>默认</option>`];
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

  function resolveSelectedModelPayload(engine, familyId = '', level = '') {
    if (!familyId) return { model: '', reasoningEffort: '' };
    const fam = getEngineFamilies(engine).find((f) => f.id === familyId);
    if (!fam) return { model: familyId, reasoningEffort: '' };
    const levels = Array.isArray(fam.levels) ? fam.levels : [];
    const chosen = levels.find((l) => l.level === level)
      || levels.find((l) => l.level === fam.defaultLevel)
      || levels[0];
    return {
      model: chosen?.modelId || fam.id,
      reasoningEffort: chosen?.reasoningEffort || '',
    };
  }

  function renderModelOptions(engine, selectedModel = '', { includeDefaultLabel = true } = {}) {
    const bucket = state.engineModels?.[engine] || { defaultModel: '', models: [] };
    const cfgDefault = state.config?.defaultModels?.[engine] || bucket.defaultModel || '';
    const models = Array.isArray(bucket.models) ? bucket.models : [];
    const defaultText = includeDefaultLabel
      ? (cfgDefault ? `默认（${cfgDefault}）` : '默认（沿用本机 CLI）')
      : (cfgDefault ? `沿用自动默认（${cfgDefault}）` : '沿用本机 CLI 默认');
    const items = [`<option value="" ${!selectedModel ? 'selected' : ''}>${esc(defaultText)}</option>`];
    const hasSelected = !selectedModel || models.some((m) => m.id === selectedModel);
    if (!hasSelected) {
      items.push(`<option value="${esc(selectedModel)}" selected>${esc(selectedModel)}</option>`);
    }
    for (const m of models) {
      items.push(`<option value="${esc(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>${esc(m.label || m.id)}</option>`);
    }
    return items.join('');
  }

  // 待办只聚合已加入待办（inInbox === true）且未归档的任务，并包含 running 实时执行态！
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
        task.engine = nextEng;
        delete state.modelFamilyDrafts[task.id];
        delete state.modelLevelDrafts[task.id];
        delete state.modelDrafts[task.id];
        if (familySelect) {
          familySelect.innerHTML = renderModelFamilyOptions(nextEng, '');
        }
        syncLevelControl(nextEng, '', '');
      };
    }
    if (familySelect) {
      familySelect.onchange = () => {
        const curEng = engineSelect?.value === 'codex' ? 'codex' : (task.engine === 'codex' ? 'codex' : 'agy');
        const famId = familySelect.value;
        state.modelFamilyDrafts[task.id] = famId;
        delete state.modelLevelDrafts[task.id];
        syncLevelControl(curEng, famId, '');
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
        task.repoId = repoSelect.value;
        try {
          await api(`/api/tasks/${encodeURIComponent(task.id)}/repo`, {
            method: 'POST',
            body: JSON.stringify({ repoId: repoSelect.value }),
          });
          if (state.nav === 'inbox') renderInboxBoard();
        } catch (err) {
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

      // 阅读态点击某一步切入编辑态
      planEditor.querySelectorAll('[data-plan-edit]').forEach((viewEl) => {
        viewEl.onclick = () => {
          const idx = Number(viewEl.dataset.planEdit);
          state.editingPlanKey = `${task.id}:${idx}`;
          if (!Array.isArray(state.planDrafts[task.id])) {
            state.planDrafts[task.id] = getCurrentPlan();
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

      // 编辑态输入、失焦自动保存并切回阅读态
      planEditor.querySelectorAll('.plan-edit-input').forEach((ta) => {
        autoSizeTextarea(ta);
        const idx = Number(ta.dataset.planIdx);
        ta.addEventListener('input', () => {
          autoSizeTextarea(ta);
          const steps = getCurrentPlan();
          steps[idx] = ta.value;
          state.planDrafts[task.id] = steps;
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
          if (state.editingPlanKey === `${task.id}:${idx}`) {
            state.editingPlanKey = null;
          }
          await persistPlanDraft(steps);
          if (!nextEl || !nextEl.closest('[data-plan-del]')) {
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
        const chosenEngine = q('#engineSelect')?.value || task.engine || 'agy';
        const chosenFam = q('#modelFamilySelect')?.value ?? state.modelFamilyDrafts[task.id] ?? '';
        const chosenLv = q('#modelLevelSelect')?.value ?? state.modelLevelDrafts[task.id] ?? '';
        const { model: chosenModel, reasoningEffort } = resolveSelectedModelPayload(chosenEngine, chosenFam, chosenLv);
        const chosenRepo = q('#repoSelect')?.value || resolveTaskRepo(task)?.id || task.repoId;
        const note = state.constraintDrafts[task.id] ?? task.constraintNote ?? '';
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
          reasoningEffort,
          repoId: chosenRepo,
          constraintNote: note,
        };
        if (mode === 'develop') {
          payload.plan = latestPlan;
        }
        const r = await api(`/api/tasks/${encodeURIComponent(task.id)}/authorize`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        delete state.planDrafts[task.id];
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
        toast(reason === '确认完成' ? '已完成并自动归档（可在设置 → 已归档查看）' : '已结束并自动归档（可在设置 → 已归档查看）');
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
          toast(r.canceledQueue ? '已取消排队' : '已中止任务并清理隔离工作区');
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
            body: JSON.stringify({ feedback, engine: chosenEngine, model: chosenModel, reasoningEffort: chosenEffort, repoId: chosenRepo }),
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
    const syncText = dtConnected ? (state.config?.dingtalk?.syncMode === 'polling' ? '已同步 · 轮询中' : '已同步') : '未连接钉钉';
    const syncDot = dtConnected ? 'dot-green' : 'dot-gray';

    const cardHtml = (t, colKey) => {
      const isAz = t.source === 'azure';
      const srcClass = isAz ? 'is-azure' : 'is-dingtalk';
      const selectedClass = state.drawerTaskId === t.id && state.drawerMode === 'inbox' ? 'is-selected' : '';
      const srcBadge = `<span class="src-badge ${isAz ? 'azure' : 'dingtalk'}">${isAz ? `迭代 · ${esc(t.shortType || 'Task')}` : '钉钉'}</span>`;
      const person = t.assignee || t.submitter || '未知';
      const repoName = getRepoName(t.repoId, t);
      const analysis = t.analysis || t.investigation;

      let midHtml = '';
      let footLeft = '';
      let footActions = '';

      if (colKey === 'todo') {
        if (t.highRisk) {
          midHtml = `<span class="kanban-status-pill is-failed"><span class="status-dot dot-red"></span>高风险拦截</span>`;
          footLeft = '仅支持人工处理';
          footActions = `<button class="kanban-btn" data-card-finish="${esc(t.id)}" type="button">结束</button>`;
        } else {
          footLeft = relTime(t.updatedAt);
          footActions = `<button class="kanban-btn primary" data-card-analyze="${esc(t.id)}" type="button">▷ 启动 AI</button>`;
        }
      } else if (colKey === 'running') {
        if (t.status === 'queued') {
          midHtml = `<span class="kanban-status-pill is-running" data-stage-id="${esc(t.id)}"><span class="status-dot dot-indigo"></span>${esc(t.runStage || '排队等待中…')}</span>`;
          footLeft = `${esc((t.engine || 'agy').toUpperCase())}${t.model ? ` · ${esc(t.model)}` : ''}`;
          footActions = `<button class="kanban-btn" data-card-stop="${esc(t.id)}" type="button">取消排队</button>`;
        } else if (t.status === 'running') {
          const startedIso = getRunningStartIso(t);
          midHtml = `<span class="kanban-status-pill is-running" data-stage-id="${esc(t.id)}"><span class="status-dot dot-indigo"></span>${esc(t.runStage || 'AI 执行中…')}</span>`;
          footLeft = `<span data-elapsed-since="${esc(startedIso || '')}">${formatElapsed(startedIso)}</span>`;
          footActions = `<button class="kanban-btn danger" data-card-stop="${esc(t.id)}" type="button">中止</button>`;
        } else {
          // failed：极简错误展示，不渲染多步伪进度，也不放查看日志
          midHtml = `<span class="kanban-status-pill is-failed"><span class="status-dot dot-red"></span>执行失败</span>
            ${t.lastError ? `<div class="kanban-error-line">${esc(t.lastError)}</div>` : ''}`;
          footLeft = relTime(t.updatedAt);
          footActions = `
            <button class="kanban-btn" data-card-open="${esc(t.id)}" type="button">查看详情</button>
            <button class="kanban-btn primary" data-card-analyze="${esc(t.id)}" type="button">↻ 重新执行</button>
          `;
        }
      } else {
        // 已完成（plan_ready / pending_review）
        if (t.status === 'pending_review' && t.pr) {
          midHtml = `<span class="kanban-status-pill is-done"><span class="status-dot dot-green"></span>${esc(t.pr.testSummary || '单测通过')} · PR #${esc(t.pr.number)}</span>`;
          footLeft = esc(t.pr.branch || '');
          footActions = `
            <button class="kanban-btn" data-card-correct="${esc(t.id)}" type="button">纠正 AI</button>
            <button class="kanban-btn primary" data-card-finish="${esc(t.id)}" data-finish-reason="确认完成" type="button">验收并归档</button>
          `;
        } else {
          midHtml = `<span class="kanban-status-pill is-done"><span class="status-dot dot-green"></span>分析方案已生成</span>
            ${analysis?.headline ? `<div class="kanban-headline-preview"><div class="kanban-headline-preview-text">${esc(analysis.headline)}</div></div>` : ''}`;
          footLeft = t.planVersion > 0 ? `方案 v${t.planVersion}` : relTime(t.updatedAt);
          footActions = `
            <button class="kanban-btn" data-card-open="${esc(t.id)}" type="button">查看方案</button>
            <button class="kanban-btn" data-card-finish="${esc(t.id)}" data-finish-reason="已结束" type="button">归档</button>
          `;
        }
      }

      if (t.externalNotice) {
        midHtml += `<div class="correction-note" style="margin-top:8px;font-size:12px;line-height:1.45">${esc(t.externalNotice)}</div>`;
      }

      return `
        <div class="kanban-card ${srcClass} ${selectedClass}" data-inbox-card="${esc(t.id)}" role="button" tabindex="0">
          <div class="kanban-card-top">
            <div class="kanban-card-top-left">
              ${srcBadge}
              <span class="kanban-card-id">${esc(t.id)}</span>
            </div>
            ${t.status === 'running' || t.status === 'queued' ? `<span class="status-dot dot-indigo" title="${t.status === 'queued' ? '排队中' : '后台执行中'}"></span>` : ''}
          </div>
          <div class="kanban-card-title">${esc(t.title)}</div>
          <div class="kanban-card-meta">
            <span>${isAz ? '负责人' : '提交人'}：${esc(person)}</span>
            ${repoName ? `<span class="kanban-repo-tag">${esc(repoName)}</span>` : '<span class="kanban-repo-tag" style="color:var(--text-subtle)">未选项目</span>'}
          </div>
          ${midHtml}
          <div class="kanban-card-foot">
            <div class="kanban-foot-left">${footLeft}</div>
            <div class="kanban-foot-actions">${footActions}</div>
          </div>
        </div>
      `;
    };

    const colHtml = (title, dotCls, items, colKey, emptyText) => `
      <section class="kanban-col" data-kanban-col="${colKey}">
        <div class="kanban-col-head">
          <span class="kanban-col-title"><span class="status-dot ${dotCls}"></span>${title}</span>
          <span class="kanban-col-count">${items.length}</span>
        </div>
        <div class="kanban-col-body">
          ${items.length ? items.map((t) => cardHtml(t, colKey)).join('') : `<div class="kanban-empty">${emptyText}</div>`}
        </div>
      </section>
    `;

    els.detailPane.innerHTML = `
      <div class="inbox-board-page">
        <header class="inbox-board-header">
          <div class="inbox-header-left">
            <h1 class="inbox-header-title">任务看板</h1>
            <span class="inbox-header-sep">|</span>
            <span class="inbox-header-sub">DevDesk AI</span>
          </div>
          <div class="inbox-header-right">
            <span class="sync-pill"><span class="status-dot ${syncDot}"></span>${esc(syncText)}</span>
            <button class="archive-jump-btn" id="jumpArchiveBtn" type="button">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="4" width="20" height="5" rx="1"></rect>
                <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"></path>
                <line x1="10" y1="13" x2="14" y2="13"></line>
              </svg>
              归档记录
            </button>
          </div>
        </header>

        <div class="inbox-toolbar">
          <div class="inbox-source-seg" id="inboxSourceSeg">
            <button type="button" data-isrc="all" class="${state.inboxSource === 'all' ? 'active' : ''}">全部 ${allInbox.length}</button>
            <button type="button" data-isrc="dingtalk" class="${state.inboxSource === 'dingtalk' ? 'active' : ''}"><span class="seg-dot dingtalk"></span>钉钉 ${dtCount}</button>
            <button type="button" data-isrc="azure" class="${state.inboxSource === 'azure' ? 'active' : ''}"><span class="seg-dot azure"></span>迭代 ${azCount}</button>
          </div>
          <div class="inbox-filter-right">
            <div class="inbox-search-box">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="8"></circle>
                <path d="m21 21-4.3-4.3"></path>
              </svg>
              <input id="inboxSearchInput" type="text" value="${esc(state.inboxSearch)}" placeholder="搜索任务标题、编号或负责人..." autocomplete="off" />
            </div>
            <select class="board-select" id="inboxRepoSelect" aria-label="按项目筛选">
              <option value="all">全部项目</option>
              ${repos.map((r) => `<option value="${esc(r.id)}" ${state.inboxRepo === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="inbox-kanban">
          ${colHtml('待开始', 'dot-gray', colTodo, 'todo', '没有待启动的任务')}
          ${colHtml('执行中', 'dot-indigo', colRunning, 'running', '当前没有执行中或失败的任务')}
          ${colHtml('已完成', 'dot-green', colDone, 'done', '还没有已出方案或待审 PR 的任务')}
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

    const searchEl = document.getElementById('inboxSearchInput');
    searchEl.addEventListener('input', () => {
      state.inboxSearch = searchEl.value;
      const pos = searchEl.selectionStart;
      renderInboxBoard();
      const next = document.getElementById('inboxSearchInput');
      if (next) {
        next.focus();
        try {
          next.setSelectionRange(pos, pos);
        } catch {
          // ignore
        }
      }
    });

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
        try {
          const r = await api(`/api/tasks/${encodeURIComponent(id)}/authorize`, {
            method: 'POST',
            body: JSON.stringify({
              mode: 'analyze',
              engine: tk.engine || state.config?.defaultEngine || 'agy',
              model: tk.model || '',
              reasoningEffort: tk.reasoningEffort || '',
              repoId: targetRepoId,
            }),
          });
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
          toast(r.canceledQueue ? '已取消排队' : '已中止任务并清理隔离工作区');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    els.detailPane.querySelectorAll('[data-card-correct]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tk = state.tasks.find((x) => x.id === btn.dataset.cardCorrect);
        if (tk) openCorrectModal(tk);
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
          toast(reason === '确认完成' ? '已验收并归档（可在归档记录查看）' : '已归档（可在归档记录查看）');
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
    state.drawerTaskId = null;
    state.drawerMode = null;
    state.editingPlanKey = null;
    state._lastDrawerStatus = null;
    els.drawerBackdrop.hidden = true;
    els.drawerPanel.classList.remove('drawer-wide');
    els.drawerPanel.innerHTML = '';
    els.detailPane.querySelectorAll('.kanban-card.is-selected, .dt-row.is-selected').forEach((c) => c.classList.remove('is-selected'));
  }

  function openDrawer(taskId, mode = 'sprint') {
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
    }
  }

  function renderInboxDrawer(task) {
    els.drawerPanel.classList.add('drawer-wide');
    const st = statusInfo(task);
    const isAz = task.source === 'azure';
    const personLabel = isAz ? '负责人' : '提交人';
    const person = task.assignee || task.submitter || '未知';
    const engineVal = task.engine || state.config?.defaultEngine || 'agy';
    const draftNote = state.constraintDrafts[task.id] ?? task.constraintNote ?? '';
    const analysis = task.analysis || task.investigation;
    const corrections = Array.isArray(task.correctionHistory) ? task.correctionHistory : [];
    const isResultReady = task.status === 'plan_ready' || task.status === 'pending_review';
    const originOpen = !isResultReady;

    // 顶部一体化任务卡片：标题 + 元信息条 + 可展开的原始需求（融在卡片内）
    let tier1Html = `
      <div class="drawer-task-card">
        <div class="drawer-task-card-main">
          <h2 class="drawer-hero-title">${esc(task.title)}</h2>
          <div class="drawer-meta-bar">
            <span>${personLabel}：<strong>${esc(person)}</strong></span>
            ${task.parentTitle ? `<span>所属 PBI：<strong>${esc(task.parentTitle)}</strong></span>` : ''}
            <span style="display:inline-flex;align-items:center;gap:4px">项目：${renderRepoPicker(task) || '<strong>未配置仓库</strong>'}</span>
          </div>
        </div>
        <details class="drawer-origin-inline" ${originOpen ? 'open' : ''}>
          <summary>
            <span class="drawer-origin-toggle-label"><span class="origin-caret">▸</span>原始需求</span>
            <button class="diff-toggle" id="copySummaryBtn" type="button">复制</button>
          </summary>
          <div class="drawer-origin-body">${esc(task.summary || '暂无描述')}</div>
        </details>
      </div>
    `;

    if (task.highRisk) {
      tier1Html += `<div class="risk-banner" style="margin-bottom:16px">安全红线拦截：命中敏感操作（${esc((task.riskReasons || []).join('、'))}）。系统禁止 AI 自动执行或改库，请人工处理后点「结束」归档。</div>`;
    }

    if (task.externalNotice && task.status !== 'archived') {
      tier1Html += `<div class="risk-banner" style="margin-bottom:16px">${esc(task.externalNotice)}</div>`;
    }

    if (task.status === 'running') {
      const startedIso = getRunningStartIso(task);
      tier1Html += `
        <div class="live-stage-bar" id="liveStageBar">
          <span class="status-dot dot-indigo"></span>
          <span>${esc(task.runStage || `${engineVal.toUpperCase()} 执行中…`)}</span>
          <span style="margin-left:auto;font-size:12px;font-weight:500" data-elapsed-since="${esc(startedIso || '')}">${formatElapsed(startedIso)}</span>
        </div>
      `;
    } else if (task.status === 'queued') {
      tier1Html += `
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
      tier1Html += `
        <div class="risk-banner" style="margin-bottom:16px">
          ${mainMsg ? `<div>${esc(mainMsg)}</div>` : ''}
          ${showRetainedHint ? `<div style="${mainMsg ? 'margin-top:6px;' : ''}font-size:12px;opacity:0.9">失败改动已保留在隔离目录：${esc(task.failedWorktreePath)}（重试、中止或归档时自动清理）</div>` : ''}
        </div>
      `;
    } else if (task.status === 'pending_review' && task.pr) {
      const pr = task.pr;
      tier1Html += `
        <div class="pr-card" style="margin-bottom:18px">
          <div class="pr-card-top">
            <div class="pr-card-left">
              <span class="pr-num"><span class="status-dot dot-green"></span>PR #${esc(pr.number)} · ${esc(pr.status || 'Open')}</span>
              <span class="branch-code">${esc(pr.branch)} → ${esc(pr.baseBranch || 'main')}</span>
            </div>
            <div class="pr-card-actions">
              <button class="btn btn-secondary btn-sm" id="copyBranchBtn" type="button">复制分支</button>
              ${pr.url ? `<a class="btn btn-secondary btn-sm" href="${esc(pr.url)}" target="_blank" rel="noreferrer" style="text-decoration:none">打开 PR ↗</a>` : ''}
            </div>
          </div>
          <div class="pr-card-bottom">
            <span>改动 ${esc(pr.filesChanged)} 个文件 (+${esc(pr.insertions)} / -${esc(pr.deletions)})</span>
            <span>${esc(pr.testSummary || '测试完成')}</span>
            <span>${pr.isSimulated ? '本地沙箱演练 PR' : '已推送 Azure PR'}</span>
          </div>
        </div>
      `;
    }

    // 第二层：一体化「AI 核心结论 + 建议方案」主卡片 + 代码位置 + 回复草稿
    let tier2Html = '';
    if (task.status === 'plan_ready' && analysis) {
      const currentPlan = Array.isArray(state.planDrafts[task.id])
        ? state.planDrafts[task.id]
        : (Array.isArray(task.plan) ? [...task.plan] : []);
      const planAtLimit = currentPlan.length >= MAX_PLAN_STEPS;
      tier2Html += `
        <div class="ai-proposal-card" id="planEditor">
          <div class="ai-proposal-conclusion">
            <div class="ai-proposal-conclusion-head">
              <div class="plan-card-title-wrap">
                <span class="ai-proposal-badge">AI 核心结论</span>
                ${task.planVersion > 0 ? `<span class="plan-version-pill">v${task.planVersion}</span>` : ''}
              </div>
              <span class="plan-card-tip"><span id="planSaveHint"></span>点任意步骤可直接改</span>
            </div>
            <div class="ai-proposal-conclusion-text">${formatRichInline(analysis.headline)}</div>
          </div>
          <div class="ai-proposal-steps">
            <div class="ai-proposal-steps-label">建议执行步骤</div>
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
        </div>
        <div class="drawer-tier-section">
          <div class="section-head"><span class="section-label">代码位置与排查依据</span></div>
          <ol class="plan-list">
            ${(analysis.facts || []).map((f) => `<li>${formatRichInline(f)}</li>`).join('')}
          </ol>
        </div>
      `;
    } else if (task.status === 'pending_review' && task.pr) {
      const pr = task.pr;
      const expanded = state.expandedDiffIds.has(task.id);
      tier2Html += `
        <div class="drawer-tier-section">
          <div class="section-head">
            <span class="section-label">改动要点与未验证项</span>
            <button class="diff-toggle" id="toggleDiffBtn" type="button">${expanded ? '收起 Diff ▾' : '展开 Diff ▸'}</button>
          </div>
          <ol class="plan-list">
            ${(pr.highlights || []).map((h) => `<li>${esc(h)}</li>`).join('')}
          </ol>
          ${expanded ? `<div class="diff-view">${esc(pr.diff || '暂无 Diff 内容')}</div>` : ''}
        </div>
      `;
    } else if (task.status !== 'running' && task.status !== 'archived' && !task.highRisk) {
      tier2Html += `
        <div class="drawer-tier-section">
          <div class="section-head"><span class="section-label">补充排查方向（可选）</span></div>
          <textarea class="constraint-box" id="constraintInput" style="min-height:74px" placeholder="例如：重点看一下某页面、表名或接口...">${esc(draftNote)}</textarea>
        </div>
      `;
    }

    // 底部操作栏
    const iconCode = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`;
    const iconPR = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"></circle><circle cx="6" cy="6" r="3"></circle><path d="M13 6h3a2 2 0 0 1 2 2v7"></path><line x1="6" y1="9" x2="6" y2="21"></line></svg>`;
    const draftFamily = state.modelFamilyDrafts[task.id] ?? '';
    const draftLevel = state.modelLevelDrafts[task.id] ?? '';
    const levelOptsHtml = renderModelLevelOptions(engineVal, draftFamily, draftLevel);
    const levelDisabled = !draftFamily || (levelOptsHtml.match(/<option/g) || []).length <= 1;
    const enginePicker = `
      <div class="engine-picker-pills">
        <div class="picker-pill">
          <svg class="picker-pill-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z"></path>
          </svg>
          <select class="picker-pill-select" id="engineSelect" aria-label="选择执行引擎">
            <option value="agy" ${engineVal === 'agy' ? 'selected' : ''}>AGY</option>
            <option value="codex" ${engineVal === 'codex' ? 'selected' : ''}>Codex</option>
          </select>
          <svg class="picker-pill-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </div>
        <div class="picker-pill">
          <select class="picker-pill-select picker-pill-family" id="modelFamilySelect" aria-label="选择模型">
            ${renderModelFamilyOptions(engineVal, draftFamily)}
          </select>
          <svg class="picker-pill-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </div>
        <div class="picker-pill ${levelDisabled ? 'is-disabled' : ''}">
          <select class="picker-pill-select picker-pill-level" id="modelLevelSelect" aria-label="选择思考强度" ${levelDisabled ? 'disabled' : ''}>
            ${levelOptsHtml}
          </select>
          <svg class="picker-pill-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </div>
      </div>
    `;

    let footerLeft = enginePicker;
    let footerActions = '';
    if (task.status === 'queued') {
      footerLeft = `<span class="footer-hint">排队中，关闭抽屉不影响队列</span>`;
      footerActions = `<button class="btn btn-secondary" id="stopBtn" type="button">取消排队</button>`;
    } else if (task.status === 'running') {
      footerLeft = `<span class="footer-hint">后台执行中，关闭抽屉不影响运行</span>`;
      footerActions = `<button class="btn btn-danger" id="stopBtn" type="button">中止任务</button>`;
    } else if (task.highRisk) {
      footerLeft = `<span class="footer-hint">高风险红线拦截</span>`;
      footerActions = `
        <button class="btn btn-secondary" id="removeInboxBtn" type="button">移出待办</button>
        <button class="btn btn-secondary" id="finishBtn" type="button">结束</button>
      `;
    } else if (task.status === 'plan_ready') {
      footerActions = `
        <button class="btn btn-primary" id="developBtn" type="button">${iconPR} 确认开发</button>
        <button class="btn btn-secondary" id="correctBtn" type="button">纠正 AI</button>
        <button class="btn btn-secondary" id="finishBtn" type="button">结束</button>
      `;
    } else if (task.status === 'pending_review') {
      footerLeft = `<span class="footer-hint">不会自动合并主干</span>`;
      footerActions = `
        <button class="btn btn-primary" id="finishBtn" type="button">确认完成</button>
        <button class="btn btn-secondary" id="correctBtn" type="button">纠正 AI</button>
        <button class="btn btn-secondary" id="endBtn" type="button">结束</button>
      `;
    } else {
      footerActions = `
        <button class="btn btn-primary" id="analyzeBtn" type="button">${iconCode} ${task.status === 'failed' ? '重新查代码给方案' : '让 AI 查代码给方案'}</button>
        <button class="btn btn-secondary" id="removeInboxBtn" type="button">移出待办</button>
        <button class="btn btn-secondary" id="finishBtn" type="button">结束</button>
      `;
    }

    els.drawerPanel.innerHTML = `
      <div class="drawer-head">
        <div class="drawer-head-left">
          <span class="src-badge ${isAz ? 'azure' : 'dingtalk'}">${isAz ? `迭代 · ${esc(task.shortType || 'Task')}` : '钉钉'}</span>
          <span class="board-card-id">${esc(task.id)}</span>
          <span class="status-pill-plain" style="font-size:12px;margin-left:4px"><span class="status-dot ${st.dot}"></span>${esc(st.text)}</span>
        </div>
        <button class="drawer-close" id="drawerCloseBtn" type="button" title="关闭（Esc）">×</button>
      </div>
      <div class="drawer-body">
        ${tier1Html}
        ${tier2Html}
      </div>
      <div class="drawer-footer">
        <div class="drawer-footer-wrap ${footerLeft === enginePicker ? 'is-stacked' : ''}">
          <div class="footer-left">${footerLeft}</div>
          <div class="footer-actions">${footerActions}</div>
        </div>
      </div>
    `;

    els.drawerBackdrop.hidden = false;
    els.drawerPanel.querySelector('#drawerCloseBtn').onclick = closeDrawer;
    bindRichTaskActions(els.drawerPanel, task, {
      inDrawer: true,
      onReRender: () => renderDrawer(),
    });
  }

  // ============ 钉钉全宽收件箱列表 & 轻量原文抽屉 ============
  function renderDingTalkPage() {
    const allDt = state.tasks.filter((t) => t.source === 'dingtalk' && t.status !== 'archived');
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
      const statusTag = t.highRisk
        ? '<span class="dt-tag-risk">高风险</span>'
        : (t.inInbox ? '<span class="in-inbox-tag">已在待办</span>' : '<span class="dt-tag-new">新单</span>');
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
            ${t.inInbox
              ? `<button class="kanban-btn" data-dt-go="${esc(t.id)}" type="button">去待办 →</button>`
              : `<button class="kanban-btn primary" data-dt-add="${esc(t.id)}" type="button">+ 加入待办</button>`}
            <button class="kanban-btn" data-dt-finish="${esc(t.id)}" type="button">结束</button>
          </div>
        </div>
      `;
    }).join('');

    els.detailPane.innerHTML = `
      <div class="dt-page">
        <header class="dt-header">
          <div class="inbox-header-left">
            <h1 class="inbox-header-title">钉钉收件箱</h1>
            <span class="inbox-header-sep">|</span>
            <span class="inbox-header-sub">${allDt.length} 条未归档工单（只读浏览，需处理的点「加入待办」）</span>
          </div>
          <div class="inbox-header-right">
            <button class="mini-action" id="syncDtPageBtn" type="button">同步 OA</button>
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
          ${rowsHtml ? `<div class="dt-list-card">${rowsHtml}</div>` : `<div class="kanban-empty" style="padding:64px">当前筛选下没有钉钉工单</div>`}
        </div>
      </div>
    `;

    const syncBtn = document.getElementById('syncDtPageBtn');
    syncBtn.onclick = async () => {
      syncBtn.disabled = true;
      syncBtn.textContent = '同步中';
      try {
        const r = await api('/api/dingtalk/sync', { method: 'POST' });
        toast(`OA 同步完成：新增 ${r.synced}，更新 ${r.updated}，归档 ${r.archived || 0}，撤销 ${r.canceled}`);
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

    const searchEl = document.getElementById('dtSearchInput');
    searchEl.addEventListener('input', () => {
      state.dtSearch = searchEl.value;
      const pos = searchEl.selectionStart;
      renderDingTalkPage();
      const next = document.getElementById('dtSearchInput');
      if (next) {
        next.focus();
        try {
          next.setSelectionRange(pos, pos);
        } catch {
          // ignore
        }
      }
    });

    els.detailPane.querySelectorAll('[data-dt-row]').forEach((row) => {
      const id = row.dataset.dtRow;
      row.addEventListener('click', () => openDrawer(id, 'dingtalk'));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDrawer(id, 'dingtalk');
        }
      });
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

    els.detailPane.querySelectorAll('[data-dt-finish]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.dtFinish;
        try {
          await api(`/api/tasks/${encodeURIComponent(id)}/finish`, { method: 'POST', body: JSON.stringify({ reason: '已结束' }) });
          toast('已结束并归档（可在设置 → 已归档查看）');
          if (state.drawerTaskId === id) closeDrawer();
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  function renderDingTalkDrawer(task) {
    els.drawerPanel.classList.remove('drawer-wide');
    const { mainText, comments } = splitDingTalkSummary(task.summary);
    const statusTag = task.highRisk
      ? '<span class="dt-tag-risk">高风险拦截</span>'
      : (task.inInbox ? '<span class="in-inbox-tag">已在待办</span>' : '<span class="dt-tag-new">新单</span>');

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
        ${task.highRisk ? `<div class="risk-banner" style="margin-bottom:16px">命中敏感词（${esc((task.riskReasons || []).join('、'))}），仅支持人工处理后结束归档。</div>` : ''}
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
            <button class="btn btn-secondary" id="dtFinishBtn" type="button">结束</button>
          </div>
        </div>
      </div>
    `;

    els.drawerBackdrop.hidden = false;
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
    const finBtn = els.drawerPanel.querySelector('#dtFinishBtn');
    if (finBtn) {
      finBtn.onclick = async () => {
        await api(`/api/tasks/${encodeURIComponent(task.id)}/finish`, { method: 'POST', body: JSON.stringify({ reason: '已结束' }) });
        toast('已结束并归档');
        closeDrawer();
        await loadState(true);
      };
    }
  }

  function renderDrawer() {
    if (!state.drawerTaskId) {
      els.drawerBackdrop.hidden = true;
      return;
    }
    const task = state.tasks.find((t) => t.id === state.drawerTaskId);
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
    const childTasks = isPbi
      ? state.tasks.filter((t) => t.parentId === task.id && t.status !== 'archived')
      : [];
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
      ? `<select class="board-select" id="drawerStateSelect" style="width:100%;height:30px;margin-top:2px">
          ${allowedPbiStates.map((s) => `<option value="${esc(s)}" ${task.azureState === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>`
      : `<select class="board-select" id="drawerColumnSelect" style="width:100%;height:30px;margin-top:2px">
          ${getAzureColumns().map((c) => `<option value="${esc(c.name)}" ${curCol === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select>`;

    els.drawerPanel.innerHTML = `
      <div class="drawer-head">
        <div class="drawer-head-left">
          <span class="src-badge azure">迭代 · ${esc(task.shortType || 'Task')}</span>
          <span class="board-card-id">${esc(task.id)}</span>
          ${task.inInbox ? '<span class="in-inbox-tag">已在待办</span>' : ''}
        </div>
        <button class="drawer-close" id="drawerCloseBtn" type="button" title="关闭（Esc）">×</button>
      </div>
      <div class="drawer-body">
        <h2 class="drawer-title">${esc(task.title)}</h2>
        ${aiStatusHtml}
        <div class="drawer-meta-grid">
          <div>
            <div class="drawer-meta-label">${isPbi ? 'Azure PBI 状态（修改即同步）' : '看板进度列（修改即同步 Azure）'}</div>
            ${stateSelectHtml}
          </div>
          <div>
            <div class="drawer-meta-label">负责人</div>
            <div style="font-weight:500;padding-top:5px">${esc(task.assignee || task.submitter || '未指派')}</div>
          </div>
          ${task.parentTitle ? `
          <div style="grid-column:1 / -1">
            <div class="drawer-meta-label">所属需求 PBI</div>
            <div style="color:var(--text-body)">${esc(task.parentId || '')} ${esc(task.parentTitle)}</div>
          </div>` : ''}
        </div>

        <div class="section-block">
          <div class="section-head">
            <span class="section-label">卡片内容</span>
            <button class="diff-toggle" id="drawerCopyBtn" type="button">复制</button>
          </div>
          <p class="section-body-text" style="font-size:14px">${esc(task.summary || '暂无描述')}</p>
        </div>

        ${isPbi && childTasks.length > 0 ? `
        <div class="section-block">
          <div class="section-head"><span class="section-label">关联子任务（${childTasks.length}）</span></div>
          ${childTasks.map((c) => {
            const cCol = resolveAzureColumn(c);
            return `
            <button class="drawer-child-row" data-drawer-child="${esc(c.id)}" type="button">
              <div style="min-width:0;flex:1">
                <div style="font-size:13px;font-weight:600;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.title)}</div>
                <div style="font-size:11.5px;color:var(--text-subtle)">${esc(c.id)} · ${esc(c.assignee || '未指派')}</div>
              </div>
              <span class="az-state-chip ${azStateClass(cCol)}">${esc(cCol)}</span>
            </button>`;
          }).join('')}
        </div>` : ''}

        ${task.webUrl ? `<div style="margin-top:8px"><a class="diff-toggle" href="${esc(task.webUrl)}" target="_blank" rel="noreferrer" style="text-decoration:none">在 Azure DevOps 中打开 ↗</a></div>` : ''}
      </div>
      <div class="drawer-footer">
        ${task.inInbox
          ? `<button class="btn btn-primary" id="drawerGoInboxBtn" type="button">去待办处理</button>
             ${(task.status === 'running' || task.status === 'queued')
               ? ''
               : '<button class="btn btn-secondary" id="drawerRemoveInboxBtn" type="button">移出待办</button>'}`
          : `<button class="btn btn-primary" id="drawerAddInboxBtn" type="button">加入待办</button>
             <button class="btn btn-secondary" id="drawerAnalyzeBtn" type="button">让 AI 查代码给方案</button>`}
      </div>
    `;

    els.drawerBackdrop.hidden = false;

    document.getElementById('drawerCloseBtn').onclick = closeDrawer;
    document.getElementById('drawerCopyBtn').onclick = async () => {
      const ok = await copyText(`${task.id} ${task.title}\n\n${task.summary}`);
      toast(ok ? '已复制卡片内容' : '复制失败，请手动选中按 ⌘C', ok ? 'info' : 'error');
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

  async function changeAzureState(taskId, opts = {}) {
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
    renderSprintBoard();

    const isDone = (targetColumn && colKeyFromName(targetColumn) === 'done') || targetState === 'Done';
    const label = targetColumn || targetState;
    try {
      await api(`/api/azure/work-items/${encodeURIComponent(taskId)}/state`, {
        method: 'POST',
        body: JSON.stringify(targetColumn ? { column: targetColumn } : { state: targetState }),
      });
      toast(isDone ? `已同步 Azure 为「${label}」并归档` : `已同步 Azure 进度：${label}`);
      if (isDone && state.drawerTaskId === taskId) closeDrawer();
      await loadState(true);
    } catch (err) {
      // 回滚乐观状态，并主动从 Azure 拉回真实状态（绝不假装成功）
      task.azureState = prevState;
      task.boardColumn = prevCol;
      task.taskboardColumn = prevTaskboardCol;
      task.status = prevStatus;
      renderSprintBoard();
      if (state.drawerTaskId === taskId) renderDrawer();
      toast(`同步 Azure 失败：${err.message}`, 'error');
      await api('/api/azure/sprint').catch(() => {});
      await loadState(true).catch(() => {});
    }
  }

  function renderSprintBoard() {
    const curSprintOrg = String(state.sprint?.organization || state.config?.azure?.organization || '')
      .trim()
      .replace(/\/+$/, '')
      .toLowerCase();
    const curSprintProj = String(state.sprint?.project || state.config?.azure?.project || '')
      .trim()
      .toLowerCase();
    const liveItems = state.tasks.filter((t) => {
      if (t.source !== 'azure' || t.status === 'archived') return false;
      if (t.inCurrentSprint === false) return false;
      const tOrg = String(t.organization || '').trim().replace(/\/+$/, '').toLowerCase();
      if (curSprintOrg && tOrg && tOrg !== curSprintOrg) return false;
      const tProj = String(t.project || '').trim().toLowerCase();
      if (curSprintProj && tProj && tProj !== curSprintProj) return false;
      return true;
    });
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

    const lanes = state.sprintType === 'PBI'
      ? [...pbiMap.values()].map((l) => ({ pbi: l.pbi, tasks: [] }))
      : state.sprintType === 'Task'
        ? [...pbiMap.values()].filter((l) => l.tasks.length > 0)
        : [...pbiMap.values()];

    if (state.sprintType !== 'PBI' && orphanTasks.length > 0) {
      lanes.push({ pbi: null, tasks: orphanTasks });
    }

    const boardCols = getAzureColumns();
    const colKeyOf = (colName) => (boardCols.find((c) => c.name === colName)?.key || colKeyFromName(colName));

    const countByCol = (colName) =>
      taskList.filter((t) => resolveAzureColumn(t) === colName).length;

    const taskCardHtml = (t) => {
      const colName = resolveAzureColumn(t);
      const colKey = colKeyOf(colName);
      const stChip = `<span class="az-state-chip ${azStateClass(colName)}">${esc(colName)}</span>`;
      const rightTag = t.status === 'running'
        ? `<span class="board-ai-hint">AI 运行中</span>`
        : (t.inInbox ? `<span class="in-inbox-tag">待办</span>` : '');
      return `
        <button class="az-card" draggable="true" data-col="${colKey}" data-drag-id="${esc(t.id)}" data-drawer-id="${esc(t.id)}" type="button">
          <div class="az-card-top">
            <span class="board-card-id">${esc(t.id)}</span>
            ${stChip}
          </div>
          <div class="az-card-title">${esc(t.title)}</div>
          <div class="az-card-meta">
            <span>${esc(t.assignee || '未指派')}</span>
            ${rightTag}
          </div>
        </button>
      `;
    };

    const laneHtml = ({ pbi, tasks }) => {
      const byCol = (name) => tasks.filter((t) => resolveAzureColumn(t) === name);
      const pbiCell = pbi
        ? `<button class="swim-pbi-cell" data-drawer-id="${esc(pbi.id)}" type="button">
            <div class="az-card-top">
              <span class="board-card-id">${esc(pbi.id)}</span>
              <span class="az-state-chip ${azStateClass(pbi.azureState)}">${esc(pbi.azureState || 'Approved')}</span>
            </div>
            <div class="az-card-title">${esc(pbi.title)}</div>
            <div class="az-card-meta">
              <span>${esc(pbi.assignee || '未指派')}</span>
              <span>${pbi.inInbox ? '已在待办' : `${tasks.length} 个任务`}</span>
            </div>
          </button>`
        : `<div class="swim-pbi-cell orphan-lane">
            <div class="az-card-title" style="color:var(--text-muted)">未关联 PBI 的任务</div>
            <div class="az-card-meta"><span>共 ${tasks.length} 项</span></div>
          </div>`;
      const zonesHtml = boardCols.map((c) => {
        if (c.key === 'done') {
          return `<div class="swim-dropzone done-zone" data-drop-col="${esc(c.name)}"><span class="swim-done-hint">拖入即完成归档</span></div>`;
        }
        return `<div class="swim-dropzone" data-drop-col="${esc(c.name)}">${byCol(c.name).map(taskCardHtml).join('')}</div>`;
      }).join('');
      return `<div class="swimlane-row">${pbiCell}${zonesHtml}</div>`;
    };

    const sprintName = state.sprint?.name || '当前迭代';

    els.detailPane.innerHTML = `
      <div class="board-page">
        <div class="board-header">
          <div class="board-title-group">
            <h1 class="board-title">${esc(sprintName)}</h1>
            <span class="board-count">${liveItems.length} 张活跃（可拖动改进度）</span>
            <button class="mini-action" id="syncBoardBtn" type="button">同步</button>
          </div>
          <div class="board-controls">
            <div class="type-seg" id="typeSeg">
              <button type="button" data-type="all" class="${state.sprintType === 'all' ? 'active' : ''}">全部</button>
              <button type="button" data-type="PBI" class="${state.sprintType === 'PBI' ? 'active' : ''}">PBI</button>
              <button type="button" data-type="Task" class="${state.sprintType === 'Task' ? 'active' : ''}">Task</button>
            </div>
            <select class="board-select" id="assigneeFilter" aria-label="按负责人筛选">
              <option value="all">全部负责人</option>
              ${assignees.map((name) => `<option value="${esc(name)}" ${state.sprintAssignee === name ? 'selected' : ''}>${esc(name)}</option>`).join('')}
            </select>
            <input class="board-search" id="boardSearch" value="${esc(state.sprintSearch)}" placeholder="搜索卡片或需求..." />
          </div>
        </div>
        <div class="swimlane-wrap">
          <div class="swimlane-grid" style="--sprint-cols:${boardCols.length}">
            <div class="swimlane-head">
              <div class="swim-col-label"><span>需求 PBI</span><span class="board-col-count">${pbiList.length}</span></div>
              ${boardCols.map((c) => {
                const cls = c.key === 'done' ? ' done-col' : (c.key === 'bug_confirm' ? ' bug-col' : '');
                const cnt = c.key === 'done' ? '归档' : countByCol(c.name);
                return `<div class="swim-col-label${cls}"><span>${esc(c.name)}</span><span class="board-col-count">${cnt}</span></div>`;
              }).join('')}
            </div>
            ${lanes.length ? lanes.map(laneHtml).join('') : '<div class="board-empty" style="padding:48px">当前筛选下没有活跃卡片</div>'}
          </div>
        </div>
      </div>
    `;

    document.getElementById('syncBoardBtn').onclick = async () => {
      const btn = document.getElementById('syncBoardBtn');
      btn.disabled = true;
      btn.textContent = '同步中';
      try {
        const r = await api('/api/azure/sprint');
        if (r.ok) {
          toast(`已同步 ${r.sprint?.name || '当前迭代'}：共 ${r.total} 张，已归档 ${r.archivedCount} 张`);
          await loadState(true);
        } else {
          toast(`同步失败：${r.error}`, 'error');
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '同步';
      }
    };

    document.querySelectorAll('#typeSeg button').forEach((btn) => {
      btn.onclick = () => {
        state.sprintType = btn.dataset.type;
        renderSprintBoard();
      };
    });
    document.getElementById('assigneeFilter').onchange = (e) => {
      state.sprintAssignee = e.target.value;
      renderSprintBoard();
    };
    const boardSearch = document.getElementById('boardSearch');
    boardSearch.addEventListener('input', () => {
      state.sprintSearch = boardSearch.value;
      renderSprintBoard();
      const input = document.getElementById('boardSearch');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });

    // 点击卡片打开右侧抽屉
    els.detailPane.querySelectorAll('[data-drawer-id]').forEach((el) => {
      el.addEventListener('click', () => openDrawer(el.dataset.drawerId));
    });

    // HTML5 拖拽改状态并真实写回 Azure DevOps
    let draggedId = null;
    els.detailPane.querySelectorAll('[data-drag-id]').forEach((card) => {
      card.addEventListener('dragstart', (e) => {
        draggedId = card.dataset.dragId;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggedId);
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('dragging');
        els.detailPane.querySelectorAll('.drag-over').forEach((z) => z.classList.remove('drag-over'));
      });
    });

    els.detailPane.querySelectorAll('.swim-dropzone').forEach((zone) => {
      zone.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        zone.classList.add('drag-over');
      });
      zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
      zone.addEventListener('drop', async (e) => {
        e.preventDefault();
        zone.classList.remove('drag-over');
        const id = draggedId || e.dataTransfer.getData('text/plain');
        const targetCol = zone.dataset.dropCol;
        draggedId = null;
        if (!id || !targetCol) return;
        const tk = state.tasks.find((t) => t.id === id);
        if (!tk || resolveAzureColumn(tk) === targetCol) return;
        await changeAzureState(id, { column: targetCol });
      });
    });

    if (state.drawerTaskId) renderDrawer();
  }

  function renderAzureSettingsCardInner() {
    const az = state.azureStatus;
    const cfg = state.config || { azure: {} };
    return `
      <div class="panel-card-head">
        <span class="panel-card-title">Azure DevOps 账号登录</span>
        <span class="status-pill-plain">
          <span class="status-dot ${az?.loggedIn ? 'dot-green' : (az?.loginInProgress ? 'dot-indigo' : (az?.tokenExpired || az?.cliInstalled ? 'dot-amber' : 'dot-red'))}"></span>
          ${az?.loggedIn
            ? `已登录${az?.user ? `（${esc(az.user)}）` : ''}`
            : (az?.loginInProgress
              ? '等待浏览器完成授权…'
              : (az?.tokenExpired ? '登录已过期，请重新登录' : (az?.cliInstalled ? '未登录 Azure' : '未检测到 az CLI')))}
        </span>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        ${az?.loggedIn
          ? `
            <button class="btn btn-secondary btn-sm" id="azLogoutBtn" type="button">退出登录</button>
            <button class="btn btn-secondary btn-sm" id="azLoginBtn" type="button" ${az?.loginInProgress ? 'disabled' : ''}>${az?.loginInProgress ? '等待浏览器授权…' : '重新登录'}</button>
          `
          : `<button class="btn btn-primary btn-sm" id="azLoginBtn" type="button" ${az?.loginInProgress ? 'disabled' : ''}>${az?.loginInProgress ? '等待浏览器授权…' : '浏览器登录 Azure'}</button>`}
        ${(az?.organization || cfg.azure?.organization)
          ? `<span class="az-linked-meta">已关联：${esc(az?.organization || cfg.azure?.organization)}${(az?.project || cfg.azure?.project) ? ` / ${esc(az?.project || cfg.azure?.project)}` : '（请选择下方项目并点应用所选）'}</span>`
          : ''}
      </div>
      ${az?.loggedIn && ((az.organizations || []).length > 1 || (az.projects || []).length > 1) ? `
        <div class="form-grid" style="margin-top:12px">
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
          <div class="field" style="display:flex;align-items:flex-end">
            <button class="btn btn-primary btn-sm" id="saveAzPickBtn" type="button">应用所选</button>
          </div>
        </div>
      ` : ''}
      ${az?.error ? `<div style="margin-top:8px;font-size:12px;color:var(--text-subtle)">${esc(az.error)}</div>` : ''}
    `;
  }

  function bindAzureSettingsCardActions() {
    const az = state.azureStatus;
    const cfg = state.config || { azure: {} };
    const azLogoutBtn = document.getElementById('azLogoutBtn');
    if (azLogoutBtn) {
      azLogoutBtn.onclick = async () => {
        azLogoutBtn.disabled = true;
        azLogoutBtn.textContent = '退出中';
        try {
          const r = await api('/api/azure/logout', { method: 'POST' });
          state.azureStatus = r.status;
          toast('已退出 Azure 登录并清除本地关联');
          await loadState(true);
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          azLogoutBtn.disabled = false;
          azLogoutBtn.textContent = '退出登录';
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
          projSel.innerHTML = '<option value="">切换组织后请先点「应用所选」</option>';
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
          // 仅在请求往返期间尚未收到完成态 SSE 时置为等待中，防止把已完成的 SSE 状态覆盖回禁用态
          if (state._azEventSeq === seqBefore && state.azureStatus) {
            state.azureStatus.loginInProgress = Boolean(r.loginInProgress);
            const azCard = document.getElementById('azSettingsCard');
            if (azCard) {
              azCard.innerHTML = renderAzureSettingsCardInner();
              bindAzureSettingsCardActions();
            }
            updateSettingsStatusStripInPlace();
          }
        } catch (err) {
          azLoginBtn.disabled = false;
          azLoginBtn.textContent = az?.loggedIn ? '重新登录' : '浏览器登录 Azure';
          toast(err.message, 'error');
        }
      };
    }
  }

  // 渲染设置页顶栏只读环境状态速览胶囊
  function renderSettingsStatusStripInner() {
    const az = state.azureStatus;
    const cfg = state.config || { repos: [] };
    return `
      <span class="settings-stat-pill"><span class="status-dot ${az?.loggedIn ? 'dot-green' : 'dot-gray'}"></span>Azure · ${az?.loggedIn ? '已登录' : '未登录'}</span>
      <span class="settings-stat-pill"><span class="status-dot ${state.dingtalkStatus?.connected ? 'dot-green' : 'dot-gray'}"></span>钉钉 OA · ${state.dingtalkStatus?.connected ? '已连接' : '未连接'}</span>
      <span class="settings-stat-pill">本地仓库 · ${(cfg.repos || []).length} 个</span>
      <span class="settings-stat-pill">v${esc(state.updateInfo?.currentVersion || state.appVersion || '1.0.0')}</span>
    `;
  }

  // 局部刷新设置页顶栏状态速览条（避免整页重绘冲掉未保存草稿）
  function updateSettingsStatusStripInPlace() {
    const strip = document.getElementById('settingsStatusStrip');
    if (strip) {
      strip.innerHTML = renderSettingsStatusStripInner();
    }
  }

  function renderAboutSettingsCardInner() {
    const u = state.updateInfo;
    const currentVer = u?.currentVersion || state.appVersion || '1.0.0';

    if (u?.hasUpdate) {
      const notesBtn = u.notes
        ? '<button class="btn btn-secondary btn-sm" id="viewReleaseNotesBtn" type="button">更新说明</button>'
        : '';
      const dlBtnHtml = u.hasDmg === false
        ? '<button class="btn btn-secondary btn-sm" id="downloadUpdateBtn" type="button" disabled>安装包准备中</button>'
        : `<button class="btn btn-primary btn-sm" id="downloadUpdateBtn" type="button" ${state.updateDownloading ? 'disabled' : ''}>${state.updateDownloading ? '下载中…' : '下载更新 (.dmg)'}</button>`;
      return `
        <div class="panel-card-head">
          <span class="panel-card-title">版本更新</span>
          <span class="version-pill-new"><span class="status-dot dot-indigo"></span>发现新版本 v${esc(u.latestVersion)}</span>
        </div>
        <div class="about-card-body">
          <div class="about-version-meta">
            <div class="about-version-line">当前版本 <strong>v${esc(currentVer)}</strong> → 最新版本 <strong>v${esc(u.latestVersion)}</strong></div>
            <div class="about-version-sub">下载新版 .dmg 后先退出当前应用（⌘Q），再拖入「应用程序」覆盖即可，本地配置与工单记录自动保留。</div>
          </div>
          <div class="about-card-actions">
            ${notesBtn}
            ${dlBtnHtml}
            <button class="btn btn-secondary btn-sm" id="checkUpdateBtn" type="button" ${state.updateChecking || state.updateDownloading ? 'disabled' : ''}>${state.updateChecking ? '检查中…' : '重新检查'}</button>
          </div>
        </div>
      `;
    }

    const headBadgeSuffix = u?.ok ? (u.noReleaseYet ? ' · 暂无更新包' : ' · 已是最新') : '';
    const statusText = u?.ok
      ? (u.noReleaseYet ? '暂未发布线上更新包，当前已是最新可用版本。' : '当前已是最新版本，覆盖升级会自动保留本地全部配置与记录。')
      : (u?.error ? u.error : '支持在线检查并一键下载新版安装包，覆盖安装自动保留本地配置。');
    return `
      <div class="panel-card-head">
        <span class="panel-card-title">版本更新</span>
        <span class="version-current">v${esc(currentVer)}${headBadgeSuffix}</span>
      </div>
      <div class="about-card-body">
        <div class="about-version-meta">
          <div class="about-version-sub">${esc(statusText)}</div>
        </div>
        <div class="about-card-actions">
          <button class="btn btn-secondary btn-sm" id="checkUpdateBtn" type="button" ${state.updateChecking ? 'disabled' : ''}>${state.updateChecking ? '检查中…' : '检查更新'}</button>
        </div>
      </div>
    `;
  }

  function updateAboutCardInPlace() {
    renderNav();
    const card = document.getElementById('aboutSettingsCard');
    if (card) {
      card.innerHTML = renderAboutSettingsCardInner();
      bindAboutSettingsCardActions();
    }
    updateSettingsStatusStripInPlace();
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
        toast(`当前已是最新版本 v${r.currentVersion || state.updateInfo?.currentVersion || state.appVersion || '1.0.0'}`);
      }
    } catch (err) {
      toast(err.message || '下载安装包失败', 'error');
      checkAppUpdate(false);
    } finally {
      state.updateDownloading = false;
      updateAboutCardInPlace();
    }
  }

  async function checkAppUpdate(manual = false) {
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
        if (!info.ok) {
          toast(info.error || '检查更新失败，请稍后重试', 'error');
        } else if (info.hasUpdate) {
          toast(
            info.hasDmg === false
              ? `发现新版本 v${info.latestVersion}，安装包准备中`
              : `发现新版本 v${info.latestVersion}，可点击「下载更新 (.dmg)」安装`
          );
        } else if (info.noReleaseYet) {
          toast(`当前已是最新可用版本 v${info.currentVersion || state.appVersion || '1.0.0'}`);
        } else {
          toast(`当前已是最新版本 v${info.currentVersion || state.appVersion || '1.0.0'}`);
        }
      }
    } catch (err) {
      if (state.pendingManualUpdateToast) {
        toast(err.message || '检查更新失败', 'error');
      }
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
          confirmText: canDownloadDmg ? '下载更新 (.dmg)' : '知道了',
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

  // 供 macOS 顶部应用菜单与右上角状态栏「检查更新…」直接唤起（自动收起抽屉并保留未保存的设置页草稿）
  window.__devdeskTriggerUpdateCheck = () => {
    closeDrawer();
    if (state.nav !== 'settings' || state.settingsTab !== 'general') {
      state.nav = 'settings';
      state.settingsTab = 'general';
      loadAzureStatus();
      render();
    }
    document.getElementById('aboutSettingsCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    checkAppUpdate(true);
  };

  function renderSettingsPage() {
    const cfg = state.config || { repos: [], dingtalk: {}, azure: {}, redlines: [] };
    const archivedTasks = state.tasks.filter((t) => t.status === 'archived');

    const topHeadHtml = `
      <div class="settings-top-head">
        <h1 class="page-title">设置</h1>
        <div class="settings-status-strip" id="settingsStatusStrip">${renderSettingsStatusStripInner()}</div>
      </div>
    `;

    const tabsHtml = `
      <div class="settings-tabs">
        <button class="tab-btn ${state.settingsTab === 'general' ? 'active' : ''}" data-stab="general" type="button">常规配置</button>
        <button class="tab-btn ${state.settingsTab === 'archived' ? 'active' : ''}" data-stab="archived" type="button">已归档 ${archivedTasks.length}</button>
      </div>
    `;

    if (state.settingsTab === 'archived') {
      state.settingsDirty = false;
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

      const rows = filtered
        .map(
          (t) => `
        <div class="archive-row">
          <div class="archive-row-main">
            <div class="archive-row-title">${esc(t.title)}</div>
            <div class="archive-row-meta">
              ${esc(t.id)} · ${esc(t.sourceLabel || (t.source === 'azure' ? 'Azure' : '钉钉'))} · ${esc(t.assignee || t.submitter || '未知')} · ${esc(t.archiveReason || '已归档')} · ${relTime(t.archivedAt || t.updatedAt)}
            </div>
          </div>
          <button class="btn btn-secondary btn-sm" data-unarchive-id="${esc(t.id)}" type="button">还原</button>
        </div>
      `
        )
        .join('');

      els.detailPane.innerHTML = `
        <div class="page-scroll">
          <div class="page-inner settings-page-inner">
            ${topHeadHtml}
            ${tabsHtml}
            <div class="archive-toolbar">
              <div class="type-seg" id="archSourceSeg">
                <button type="button" data-src="all" class="${state.archiveSource === 'all' ? 'active' : ''}">全部</button>
                <button type="button" data-src="dingtalk" class="${state.archiveSource === 'dingtalk' ? 'active' : ''}">钉钉</button>
                <button type="button" data-src="azure" class="${state.archiveSource === 'azure' ? 'active' : ''}">迭代</button>
              </div>
              <input class="board-search" id="archSearch" value="${esc(state.archiveSearch)}" placeholder="搜索已归档记录..." style="width:240px" />
            </div>
            ${rows || '<div class="panel-card" style="color:var(--text-subtle)">暂无已归档记录。</div>'}
          </div>
        </div>
      `;

      els.detailPane.querySelectorAll('[data-stab]').forEach((b) => {
        b.onclick = () => {
          state.settingsTab = b.dataset.stab;
          renderSettingsPage();
        };
      });
      els.detailPane.querySelectorAll('#archSourceSeg button').forEach((b) => {
        b.onclick = () => {
          state.archiveSource = b.dataset.src;
          renderSettingsPage();
        };
      });
      const archSearch = document.getElementById('archSearch');
      archSearch.addEventListener('input', () => {
        state.archiveSearch = archSearch.value;
        renderSettingsPage();
        const el = document.getElementById('archSearch');
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
      els.detailPane.querySelectorAll('[data-unarchive-id]').forEach((b) => {
        b.onclick = async () => {
          await api(`/api/tasks/${encodeURIComponent(b.dataset.unarchiveId)}/unarchive`, { method: 'POST' });
          toast('已还原到活列表');
          await loadState(true);
        };
      });
      return;
    }

    const prevScrollEl = els.detailPane.querySelector('.page-scroll');
    const savedScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;

    const reposHtml = (cfg.repos || []).length > 0
      ? (cfg.repos || [])
          .map(
            (r) => `
      <div class="repo-item">
        <div>
          <div style="font-weight:600;font-size:13px">${esc(r.name)}${r.isDefault ? ' · 默认' : ''}</div>
          <div class="repo-meta">${esc(r.path)} · 分支 ${esc(r.baseBranch)} · PR 平台 ${esc(r.prPlatform)}${r.testCommand ? ` · 测试：${esc(r.testCommand)}` : ''}</div>
        </div>
        <button class="btn btn-secondary btn-sm" data-del-repo-id="${esc(r.id)}" type="button">移除</button>
      </div>
    `
          )
          .join('')
      : `<div style="font-size:13px;color:var(--text-subtle);padding:8px 0 4px">尚未添加本地项目仓库，请填写下方表单添加后即可让 AI 查真代码。</div>`;

    els.detailPane.innerHTML = `
      <div class="page-scroll">
        <div class="page-inner settings-page-inner">
          ${topHeadHtml}
          ${tabsHtml}

          <div class="settings-workbench-grid">
            <div class="settings-col-main">
              <div class="panel-card">
                <div class="panel-card-head">
                  <span class="panel-card-title">钉钉 OA 审批接入（只读轮询 / Stream）</span>
                  <span class="status-pill-plain" id="dtSettingsStatusPill"><span class="status-dot ${state.dingtalkStatus?.connected ? 'dot-green' : 'dot-gray'}"></span>${esc(state.dingtalkStatus?.status || '未连接')}</span>
                </div>
                <div class="form-grid">
                  <div class="field"><label>Client ID (AppKey)</label><input id="dtClientId" value="${esc(cfg.dingtalk?.clientId || '')}" placeholder="填写企业自建应用 ClientId" /></div>
                  <div class="field"><label>Client Secret ${cfg.dingtalk?.hasSecret ? `（已保存 ${esc(cfg.dingtalk.secretPreview)}）` : ''}</label><input id="dtClientSecret" type="password" placeholder="留空表示保持原密钥不变" /></div>
                  <div class="field">
                    <label>同步方式</label>
                    <select id="dtSyncMode">
                      <option value="polling" ${(cfg.dingtalk?.syncMode || 'polling') === 'polling' ? 'selected' : ''}>仅只读定时轮询（复用线上应用推荐，绝不抢事件）</option>
                      <option value="stream" ${cfg.dingtalk?.syncMode === 'stream' ? 'selected' : ''}>Stream 实时长连接 + 轮询（仅限新建专用应用）</option>
                    </select>
                  </div>
                  <div class="field">
                    <label>你的钉钉 UserID（用于仅拉流转到你的单）</label>
                    <div class="field-inline">
                      <input id="dtApproverUserId" value="${esc(cfg.dingtalk?.approverUserId || '')}" placeholder="例如：员工 UserID" />
                      <button class="btn btn-secondary btn-sm" id="lookupUserBtn" type="button">手机号查ID</button>
                    </div>
                  </div>
                  <div class="field field-span-full" style="grid-column:1 / -1">
                    <label>OA 审批模板 ProcessCode（多个用逗号分隔）</label>
                    <div class="field-inline">
                      <input id="dtProcessCodes" value="${esc((cfg.dingtalk?.processCodes || []).join(', '))}" placeholder="如：PROC-XXXX" />
                      <button class="btn btn-secondary btn-sm" id="fetchTplBtn" type="button">拉取模板</button>
                    </div>
                  </div>
                </div>
                ${state.oaTemplates.length > 0 ? `
                  <div class="template-picker" id="tplPicker">
                    ${state.oaTemplates.map((t) => {
                      const checked = (cfg.dingtalk?.processCodes || []).includes(t.processCode);
                      return `<div class="template-item">
                        <label><input type="checkbox" class="tpl-check" value="${esc(t.processCode)}" ${checked ? 'checked' : ''} /> ${esc(t.name)}</label>
                        <span class="template-code">${esc(t.processCode)}</span>
                      </div>`;
                    }).join('')}
                  </div>
                ` : ''}
                <div class="check-row">
                  <label class="check-label"><input type="checkbox" id="dtOnlyMine" ${cfg.dingtalk?.onlyMyPendingTask !== false ? 'checked' : ''} /> 仅拉取当前审批节点流转到我的工单（口径 A）</label>
                  <label class="check-label"><input type="checkbox" id="dtAutoConnect" ${cfg.dingtalk?.autoConnect ? 'checked' : ''} /> 启动应用时自动开启同步</label>
                </div>
                <div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                  <button class="btn btn-primary btn-sm" id="saveDtBtn" type="button">保存配置</button>
                  <button class="btn btn-secondary btn-sm" id="connectDtBtn" type="button">${state.dingtalkStatus?.connected ? ((cfg.dingtalk?.syncMode || 'polling') === 'polling' ? '停止自动轮询' : '断开连接') : ((cfg.dingtalk?.syncMode || 'polling') === 'polling' ? '开启自动轮询' : '连接钉钉')}</button>
                  <button class="btn btn-secondary btn-sm" id="syncOaSettingsBtn" type="button">立即同步 OA</button>
                  <button class="btn btn-secondary btn-sm" id="exportDtBundleBtn" type="button">导出团队配置</button>
                  <button class="btn btn-secondary btn-sm" id="importDtBundleBtn" type="button">导入团队配置</button>
                  ${cfg.dingtalk?.lastSyncAt ? `<span style="font-size:12px;color:var(--text-subtle);margin-left:auto">上次同步：${relTime(cfg.dingtalk.lastSyncAt)}</span>` : ''}
                </div>
              </div>

              <div class="panel-card">
                <div class="panel-card-head"><span class="panel-card-title">本地仓库映射</span></div>
                ${reposHtml}
                <div class="form-grid" style="margin-top:12px">
                  <div class="field"><label>项目显示名</label><input id="newRepoName" placeholder="如：管理后台" /></div>
                  <div class="field">
                    <label>本地绝对路径</label>
                    <div class="field-inline">
                      <input id="newRepoPath" placeholder="/Users/..." />
                      <button class="btn btn-secondary btn-sm" id="pickFolderBtn" type="button">选择文件夹</button>
                    </div>
                  </div>
                  <div class="field"><label>目标主干分支</label><input id="newRepoBranch" value="main" /></div>
                  <div class="field"><label>PR 平台</label><select id="newRepoPlatform"><option value="azure">Azure DevOps (az repos pr create)</option></select></div>
                  <div class="field field-span-full" style="grid-column:1 / -1"><label>测试命令（可选，开发完成后自动执行；失败或超时将阻断提交与推送）</label><input id="newRepoTestCmd" placeholder="例如：npm test 或 pnpm test（留空则跳过测试并显式标注）" /></div>
                </div>
                <div style="margin-top:12px"><button class="btn btn-secondary btn-sm" id="addRepoBtn" type="button">添加仓库</button></div>
              </div>
            </div>

            <div class="settings-col-side">
              <div class="panel-card" id="azSettingsCard">
                ${renderAzureSettingsCardInner()}
              </div>

              <div class="panel-card">
                <div class="panel-card-head">
                  <span class="panel-card-title">AI 引擎、模型与并发</span>
                  <button class="btn btn-secondary btn-sm" id="refreshModelsBtn" type="button">刷新本机模型</button>
                </div>
                <div class="form-grid">
                  <div class="field">
                    <label>默认执行引擎</label>
                    <select id="defaultEngineSel">
                      <option value="agy" ${(cfg.defaultEngine || 'agy') === 'agy' ? 'selected' : ''}>AGY</option>
                      <option value="codex" ${cfg.defaultEngine === 'codex' ? 'selected' : ''}>Codex</option>
                    </select>
                  </div>
                  <div class="field">
                    <label>最大并发任务数（1~5，超出自动排队）</label>
                    <input id="maxConcurrentInput" type="number" min="1" max="5" value="${esc(cfg.maxConcurrentRuns || 2)}" />
                  </div>
                  <div class="field field-span-full" style="grid-column:1 / -1">
                    <label id="defaultAgyModelLabel">AGY 默认模型（${state.engineModels?.agy?.source === 'cli' ? `已探测 ${state.engineModels.agy.models.length} 个` : '兜底列表'}）</label>
                    <select id="defaultAgyModelSel">${renderModelOptions('agy', cfg.defaultModels?.agy || '', { includeDefaultLabel: false })}</select>
                  </div>
                  <div class="field field-span-full" style="grid-column:1 / -1">
                    <label id="defaultCodexModelLabel">Codex 默认模型（${state.engineModels?.codex?.source === 'cache' ? `已探测 ${state.engineModels.codex.models.length} 个` : '兜底列表'}）</label>
                    <select id="defaultCodexModelSel">${renderModelOptions('codex', cfg.defaultModels?.codex || '', { includeDefaultLabel: false })}</select>
                  </div>
                </div>
                <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  <button class="btn btn-primary btn-sm" id="saveEngineCfgBtn" type="button">保存引擎配置</button>
                  <span style="font-size:12px;color:var(--text-subtle)">单个任务可在抽屉底部临时切换模型</span>
                </div>
              </div>

              <div class="panel-card" id="aboutSettingsCard">
                ${renderAboutSettingsCardInner()}
              </div>

              <div class="panel-card">
                <div class="panel-card-head"><span class="panel-card-title">系统硬红线（代码层锁死，不可关闭）</span></div>
                <ul class="redline-list">
                  ${(cfg.redlines || []).map((r) => `<li>${esc(r)}</li>`).join('')}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    els.detailPane.querySelectorAll('[data-stab]').forEach((b) => {
      b.onclick = () => {
        state.settingsTab = b.dataset.stab;
        renderSettingsPage();
      };
    });

    bindAzureSettingsCardActions();

    document.getElementById('refreshModelsBtn').onclick = async () => {
      const btn = document.getElementById('refreshModelsBtn');
      btn.disabled = true;
      btn.textContent = '刷新中';
      try {
        const ok = await loadEngineModels(true);
        if (!ok) {
          toast('刷新本机模型失败，请检查服务端状态', 'error');
        } else {
          toast(`已刷新模型列表（AGY ${state.engineModels.agy.models.length} / Codex ${state.engineModels.codex.models.length}）`);
        }
        if (state.settingsDirty) {
          const agySel = document.getElementById('defaultAgyModelSel');
          const codexSel = document.getElementById('defaultCodexModelSel');
          const agyLbl = document.getElementById('defaultAgyModelLabel');
          const codexLbl = document.getElementById('defaultCodexModelLabel');
          if (agySel) agySel.innerHTML = renderModelOptions('agy', agySel.value || cfg.defaultModels?.agy || '', { includeDefaultLabel: false });
          if (codexSel) codexSel.innerHTML = renderModelOptions('codex', codexSel.value || cfg.defaultModels?.codex || '', { includeDefaultLabel: false });
          if (agyLbl) agyLbl.textContent = `AGY 默认模型（${state.engineModels?.agy?.source === 'cli' ? `已探测 ${state.engineModels.agy.models.length} 个` : '兜底列表'}）`;
          if (codexLbl) codexLbl.textContent = `Codex 默认模型（${state.engineModels?.codex?.source === 'cache' ? `已探测 ${state.engineModels.codex.models.length} 个` : '兜底列表'}）`;
        } else {
          renderDetail();
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        const latestBtn = document.getElementById('refreshModelsBtn') || btn;
        latestBtn.disabled = false;
        latestBtn.textContent = '刷新本机模型';
      }
    };

    document.getElementById('saveEngineCfgBtn').onclick = async () => {
      const defaultEngine = document.getElementById('defaultEngineSel').value;
      const maxConcurrentRuns = Math.min(5, Math.max(1, Number(document.getElementById('maxConcurrentInput').value) || 2));
      const defaultModels = {
        agy: document.getElementById('defaultAgyModelSel').value,
        codex: document.getElementById('defaultCodexModelSel').value,
      };
      try {
        await api('/api/config', {
          method: 'PUT',
          body: JSON.stringify({ defaultEngine, maxConcurrentRuns, defaultModels }),
        });
        toast('AI 引擎、模型与并发设置已保存');
        await loadState(true, { forceSettingsRender: true });
      } catch (err) {
        toast(err.message, 'error');
      }
    };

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
                : '团队配置已导入，请点击「手机号查 ID」填入你的钉钉 UserID'
            );
            await loadState(true, { forceSettingsRender: true });
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      });
    };

    const collectDtPayload = () => {
      const codesRaw = document.getElementById('dtProcessCodes').value;
      const processCodes = codesRaw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      return {
        clientId: document.getElementById('dtClientId').value.trim(),
        clientSecret: document.getElementById('dtClientSecret').value.trim(),
        syncMode: document.getElementById('dtSyncMode').value,
        approverUserId: document.getElementById('dtApproverUserId').value.trim(),
        processCodes,
        onlyMyPendingTask: document.getElementById('dtOnlyMine').checked,
        autoConnect: document.getElementById('dtAutoConnect').checked,
      };
    };

    els.detailPane.querySelectorAll('.tpl-check').forEach((chk) => {
      chk.onchange = () => {
        const input = document.getElementById('dtProcessCodes');
        const current = new Set(input.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean));
        if (chk.checked) current.add(chk.value);
        else current.delete(chk.value);
        input.value = [...current].join(', ');
        state.settingsDirty = true;
      };
    });

    document.getElementById('saveDtBtn').onclick = async () => {
      try {
        await api('/api/config', { method: 'PUT', body: JSON.stringify({ dingtalk: collectDtPayload() }) });
        toast('钉钉 OA 配置已保存（本机权限 0600）');
        await loadState(true, { forceSettingsRender: true });
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    document.getElementById('lookupUserBtn').onclick = () => {
      openModal({
        title: '用手机号查询钉钉 UserID',
        desc: '仅调用钉钉只读通讯录接口换取你的 UserID，不会保存手机号到本地。',
        withInput: true,
        placeholder: '输入你绑定钉钉的 11 位手机号',
        confirmText: '查询并回填',
        onConfirm: async (mobile) => {
          try {
            const r = await api('/api/dingtalk/lookup-user', { method: 'POST', body: JSON.stringify({ mobile }) });
            document.getElementById('dtApproverUserId').value = r.userId;
            state.settingsDirty = true;
            toast(`已查到 UserID：${r.userId}`);
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      });
    };

    document.getElementById('fetchTplBtn').onclick = async () => {
      const btn = document.getElementById('fetchTplBtn');
      btn.disabled = true;
      btn.textContent = '拉取中';
      try {
        await api('/api/config', { method: 'PUT', body: JSON.stringify({ dingtalk: collectDtPayload() }) });
        const r = await api('/api/dingtalk/templates', {
          method: 'POST',
          body: JSON.stringify({ userId: document.getElementById('dtApproverUserId').value.trim() }),
        });
        state.oaTemplates = r.templates || [];
        toast(`已拉取 ${state.oaTemplates.length} 个 OA 审批模板`);
        await loadState(true, { forceSettingsRender: true });
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '拉取模板';
      }
    };

    document.getElementById('syncOaSettingsBtn').onclick = async () => {
      try {
        await api('/api/config', { method: 'PUT', body: JSON.stringify({ dingtalk: collectDtPayload() }) });
        const r = await api('/api/dingtalk/sync', { method: 'POST' });
        toast(`OA 同步完成：新增 ${r.synced}，更新 ${r.updated}，归档 ${r.archived || 0}，撤销 ${r.canceled}`);
        await loadState(true, { forceSettingsRender: true });
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    document.getElementById('connectDtBtn').onclick = async () => {
      try {
        const isPolling = (document.getElementById('dtSyncMode')?.value || cfg.dingtalk?.syncMode || 'polling') === 'polling';
        if (state.dingtalkStatus?.connected) {
          await api('/api/dingtalk/disconnect', { method: 'POST' });
          toast(isPolling ? '已停止自动轮询' : '已断开钉钉长连接');
        } else {
          await api('/api/config', { method: 'PUT', body: JSON.stringify({ dingtalk: collectDtPayload() }) });
          await api('/api/dingtalk/connect', { method: 'POST' });
          toast(isPolling ? '已开启只读定时轮询' : '钉钉 OA Stream 网关已连接');
        }
        await loadState(true, { forceSettingsRender: true });
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    const nextScrollEl = els.detailPane.querySelector('.page-scroll');
    if (nextScrollEl && savedScrollTop > 0) {
      nextScrollEl.scrollTop = savedScrollTop;
    }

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
      const curScroll = els.detailPane.querySelector('.page-scroll')?.scrollTop || 0;
      const latestRepos = state.config?.repos || [];
      const repos = [...latestRepos, { id: `repo-${Date.now()}`, name, path: repoPath, baseBranch, prPlatform, testCommand, isDefault: latestRepos.length === 0, isSandbox: false }];
      await api('/api/config', { method: 'PUT', body: JSON.stringify({ repos }) });
      toast('已添加本地仓库');
      await loadState(true, { forceSettingsRender: true });
      const scrollAfter = els.detailPane.querySelector('.page-scroll');
      if (scrollAfter) scrollAfter.scrollTop = curScroll;
      document.getElementById('newRepoName')?.focus({ preventScroll: true });
    };

    els.detailPane.querySelectorAll('[data-del-repo-id]').forEach((btn) => {
      btn.onclick = async () => {
        const curScroll = els.detailPane.querySelector('.page-scroll')?.scrollTop || 0;
        const delId = btn.dataset.delRepoId;
        const repos = (state.config?.repos || []).filter((r) => r.id !== delId);
        await api('/api/config', { method: 'PUT', body: JSON.stringify({ repos }) });
        toast('已移除仓库');
        await loadState(true, { forceSettingsRender: true });
        const scrollAfter = els.detailPane.querySelector('.page-scroll');
        if (scrollAfter) scrollAfter.scrollTop = curScroll;
      };
    });

    state.settingsDirty = false;
    bindAboutSettingsCardActions();
    els.detailPane.querySelectorAll('input, textarea, select').forEach((el) => {
      const markDirty = () => {
        state.settingsDirty = true;
      };
      el.addEventListener('input', markDirty);
      el.addEventListener('change', markDirty);
    });
  }

  function renderDetail() {
    if (state.nav === 'inbox') return renderInboxBoard();
    if (state.nav === 'dingtalk') return renderDingTalkPage();
    if (state.nav === 'settings') return renderSettingsPage();
    if (state.nav === 'sprint') return renderSprintBoard();
    return renderInboxBoard();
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
      }
      closeDrawer();
      if (state.nav === 'settings') {
        loadAzureStatus();
      }
      render();
    };
  });

  els.drawerBackdrop.addEventListener('click', (e) => {
    if (e.target === els.drawerBackdrop) closeDrawer();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.drawerBackdrop.hidden) closeDrawer();
  });

  function connectEvents() {
    const es = new EventSource('/api/events');
    es.addEventListener('state:changed', () => loadState(true, { fromEvent: true }));
    es.addEventListener('task:stage', (e) => {
      try {
        const payload = JSON.parse(e.data);
        const task = state.tasks.find((t) => t.id === payload.taskId);
        if (task) {
          task.runStage = payload.runStage;
          document.querySelectorAll(`[data-stage-id="${CSS.escape(task.id)}"]`).forEach((pill) => {
            pill.innerHTML = `<span class="status-dot dot-indigo"></span>${esc(payload.runStage)}`;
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
          if (state.settingsTab === 'general' && !state.settingsDirty && !hasSettingsFocus) {
            renderDetail();
          } else {
            const azCard = document.getElementById('azSettingsCard');
            if (azCard && !azCard.contains(document.activeElement)) {
              azCard.innerHTML = renderAzureSettingsCardInner();
              bindAzureSettingsCardActions();
            }
            updateSettingsStatusStripInPlace();
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('dingtalk:status', (e) => {
      try {
        state.dingtalkStatus = JSON.parse(e.data);
        if (state.nav === 'settings') {
          const hasSettingsFocus =
            state.settingsTab === 'general' &&
            els.detailPane.contains(document.activeElement) &&
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
          if (state.settingsTab === 'general' && !state.settingsDirty && !hasSettingsFocus) {
            renderDetail();
          } else {
            const dtPill = document.getElementById('dtSettingsStatusPill');
            if (dtPill) {
              dtPill.innerHTML = `<span class="status-dot ${state.dingtalkStatus?.connected ? 'dot-green' : 'dot-gray'}"></span>${esc(state.dingtalkStatus?.status || '未连接')}`;
            }
            const connectBtn = document.getElementById('connectDtBtn');
            if (connectBtn) {
              const modeVal = document.getElementById('dtSyncMode')?.value || state.config?.dingtalk?.syncMode || 'polling';
              connectBtn.textContent = state.dingtalkStatus?.connected
                ? (modeVal === 'polling' ? '停止自动轮询' : '断开连接')
                : (modeVal === 'polling' ? '开启自动轮询' : '连接钉钉');
            }
            updateSettingsStatusStripInPlace();
          }
        }
        if (state.nav === 'inbox') {
          const pill = els.detailPane.querySelector('.sync-pill');
          if (pill) {
            const dtConnected = Boolean(state.dingtalkStatus?.connected);
            const syncText = dtConnected ? (state.config?.dingtalk?.syncMode === 'polling' ? '已同步 · 轮询中' : '已同步') : '未连接钉钉';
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
