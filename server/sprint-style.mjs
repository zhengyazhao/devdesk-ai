// Sprint Taskboard has its own settings, distinct from the Kanban board.
// Read the embedded JSON only, never execute HTML or persist the page/identity rules.
const provider = 'ms.vss-work-web.new-sprints-hub-taskboard-data-provider';
const normalize = value => String(value || '').trim().toLowerCase();
const identity = value => normalize(String(value || '').match(/<([^<>]+)>$/)?.[1] || value);

export function parseTaskboard(html, iterationId) {
  for (const [, json] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (!json.includes('"taskboardModel"')) continue;
    let data;
    try { data = JSON.parse(json).data?.[provider]; } catch { continue; }
    if (!data || normalize(data.iterationId) !== normalize(iterationId)) continue;
    const model = data.taskboardModel;
    const rules = data.boardCardSettings?.styles;
    const colors = new Map(), states = new Map();
    for (const rule of Array.isArray(rules) ? rules : []) {
      const clauses = rule?.criteria?.clauses;
      if (!rule?.isEnabled || rule.type !== 'fill' || clauses?.length !== 1 || rule.criteria.groups?.length) continue;
      const c = clauses[0];
      const color = (rule.styles || rule.style)?.['background-color'];
      if (c?.operator !== '=' || !/^#[a-f\d]{6}$/i.test(color)) continue;
      if (c.fieldName === 'System.State') {
        const state = normalize(c.value);
        if (state && !states.has(state)) states.set(state, color);
        continue;
      }
      if (c.fieldName !== 'System.AssignedTo') continue;
      const key = identity(c.value);
      if (key && !colors.has(key)) colors.set(key, color);
    }
    const order = new Map((model.parentIds || []).map((id, i) => [Number(id), i]));
    const assigned = model.payload?.fieldRefNames?.indexOf('System.AssignedTo');
    return {
      order, stateColors: Object.fromEntries(states), hasStyles: Array.isArray(rules),
      colorFor(id, user) {
        const display = model.payload?.data?.[id]?.[assigned];
        const account = identity(user?.uniqueName || display?.identityRef?.uniqueName || display?.distinctDisplayName);
        return colors.get(account) || colors.get(normalize(user?.displayName)) || '';
      },
    };
  }
  return null;
}

export async function readTaskboard(sprint, token) {
  if (!token || !sprint.path || !sprint.team) return null;
  try {
    const org = new URL(sprint.organization);
    if (org.protocol !== 'https:' || !(org.hostname === 'dev.azure.com' || org.hostname.endsWith('.visualstudio.com'))) return null;
    const path = [sprint.project, '_sprints', 'taskboard', sprint.team, ...sprint.path.split('\\')];
    const url = org.href.replace(/\/+$/, '') + '/' + path.map(encodeURIComponent).join('/');
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok || !response.body) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) return null;
      chunks.push(chunk);
    }
    return parseTaskboard(Buffer.concat(chunks).toString(), sprint.id);
  } catch {
    // An unsupported Azure page or a timeout must not prevent work item sync.
    return null;
  }
}
