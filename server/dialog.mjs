import { getCurrentAppVersion } from './updater.mjs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { engineEnv, resolveEngine } from './engines.mjs';
import { engineIssue } from './models.mjs';

const exec = promisify(execFile);
const input = text => [{ type: 'text', text }];
const percent = value => Math.max(0, Math.min(100, Math.round(value)));
const quotaReads = new Map();

export function windowsFor(engine, data) {
  if (engine === 'agy') {
    return (data?.command?.data?.groups || []).flatMap(group => (group.buckets || [])
      .filter(b => Number.isFinite(b.remaining_fraction))
      .map(b => ({ group: b.id?.startsWith('gemini') ? 'Gemini' : 'Claude/GPT',
        label: b.window === 'weekly' ? '本周' : /five.hour|5h/i.test(b.name) ? '5h' : b.window,
        remaining: percent(100 * b.remaining_fraction), reset: b.reset_time })));
  }
  const q = data?.rateLimits;
  return [q?.primary, q?.secondary].filter(v => Number.isFinite(v?.usedPercent))
    .map(v => ({ group: 'Codex', label: v.windowDurationMins === 10080 ? '本周'
      : v.windowDurationMins === 300 ? '5h' : v.windowDurationMins ? v.windowDurationMins + '分钟' : '剩余',
      remaining: percent(100 - v.usedPercent), reset: v.resetsAt ? new Date(v.resetsAt * 1000).toISOString() : null }));
}

export async function readQuota(engine, cfg) {
  if (!['agy','codex'].includes(engine)) return [];
  const bin = resolveEngine(engine, cfg.engines?.[engine]);
  if (!bin) return [];
  const key = engine + ':' + bin;
  if (!quotaReads.has(key)) {
    const probe = engine === 'agy'
      ? exec(bin, ['usage','--json'], { env: engineEnv(bin), timeout: 12000 })
        .then(({stdout}) => windowsFor(engine, JSON.parse(stdout)))
      : runDialog({ engine, bin, quota: true }).then(r => r.windows || []);
    quotaReads.set(key, probe.catch(() => []).finally(() => quotaReads.delete(key)));
  }
  return quotaReads.get(key);
}

// A transport exists only for the lifetime of the authorised engine step.
// Do not forward reasoning, command output, credentials or raw protocol messages.
export function runDialog({ engine, bin, cwd, prompt, model, effort, develop, planning, agyArgs,
  quota = false, register, attach, publish, stage }) {
  const codex = engine === 'codex';
  return new Promise(resolve => {
    const child = spawn(bin, codex ? ['app-server'] : agyArgs, {
      cwd, env: engineEnv(bin), detached: true, stdio: ['pipe','pipe','pipe'],
    });
    register?.(child);
    const lines = createInterface({ input: child.stdout });
    let ended = false, thread, turn, id = 10, text = '', error = '', last = '', active = false;
    const pending = new Map(), queue = [];
    const timer = setTimeout(() => finish(1, 'AI 响应超时，请重试'), quota ? 13000 : 330000);
    function finish(code, message = '', windows, issue) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      attach?.(null);
      for (const reply of pending.values()) reply(false);
      lines.close();
      child.stdin.end();
      child.kill();
      const kill = setTimeout(() => {
        if (child.exitCode === null && !child.signalCode) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        }
      }, 1800);
      kill.unref();
      resolve({ code, stdout: (last || text).trim(), stderr: message, windows, issue });
    }
    const fail = raw => {
      const issue = engineIssue(engine, typeof raw === 'string' ? raw : JSON.stringify(raw));
      finish(1, issue?.message || '引擎会话中断，请检查网络和登录状态', undefined, issue);
    };
    const write = value => { if (!ended) child.stdin.write(JSON.stringify(value) + '\n'); };
    const rpc = (id, method, params = {}) => write({jsonrpc:'2.0',id,method,params});
    function append(delta) {
      if (typeof delta !== 'string' || !delta) return;
      text = (text + delta).slice(-100000);
      publish?.(delta);
    }
    function agyPrompt(content) {
      last = '';
      write({ event:'user', message:{content} });
    }
    function steer(message) {
      if (!active || ended || queue.length + pending.size >= 10) return Promise.resolve(false);
      if (!codex) { queue.push(message); return Promise.resolve('queued'); }
      return new Promise(reply => {
        const key = ++id;
        pending.set(key, reply);
        rpc(key, 'turn/steer', { threadId:thread, expectedTurnId:turn, input:input(message) });
      });
    }
    function ready() {
      active = true;
      attach?.(steer);
      stage?.(planning ? '正在制定计划…' : 'AI 正在思考…');
    }
    function handleCodex(j) {
      if (pending.has(j.id)) {
        pending.get(j.id)(j.result?.turnId === turn ? 'accepted' : false);
        pending.delete(j.id);
        return;
      }
      if (j.error) return fail(j.error.message);
      const r = j.result, a = j.params;
      if (j.id === 1) {
        rpc(undefined,'initialized');
        if (quota) return rpc(2,'account/rateLimits/read');
        rpc(3,'thread/start',{ cwd, ephemeral:true, sandbox:develop ? 'workspace-write' : 'read-only',
          approvalPolicy:'never', model:model || undefined, config:effort ? { model_reasoning_effort:effort } : {} });
      } else if (j.id === 2) finish(0,'',windowsFor(engine,r));
      else if (j.id === 3) {
        thread = r.thread.id;
        const opts = {threadId:thread,input:input(prompt)};
        if (planning) opts.collaborationMode = { mode:'plan', settings:{ model:model || r.model,
          reasoning_effort:effort || null, developer_instructions:null } };
        rpc(4,'turn/start',opts);
      } else if (j.id === 4) { turn = r.turn.id; ready(); }
      else if (j.id != null && j.method) {
        write({jsonrpc:'2.0',id:j.id,error:{code:-32601,message:'Interactive approval unavailable'}});
      } else if (j.method === 'item/agentMessage/delta' || j.method === 'item/plan/delta') append(a.delta);
      else if (j.method === 'item/completed' && ['agentMessage','plan'].includes(a.item?.type) && a.item.text?.trim()) {
        last = a.item.text.slice(-100000);
      } else if (j.method === 'item/started') {
        const label = { commandExecution:'正在执行命令…', fileChange:'正在修改文件…', agentMessage:'正在回复…', plan:'正在制定计划…' }[a.item?.type];
        if (label) stage?.(label);
      } else if (j.method === 'error' && a?.willRetry) stage?.('网络中断，正在重连…');
      else if (j.method === 'turn/completed' && a.turn.id === turn) {
        if (a.turn.status !== 'completed') return fail(a.turn.error?.message);
        finish(0);
      }
    }
    function handleAgy(j) {
      if (j.event === 'step_update') {
        const step = j.step_update;
        if (step?.step_type === 'agent_response' && step.text_delta) {
          last = (last + step.text_delta).slice(-100000);
          append(step.text_delta);
        }
        if (step?.state === 'ACTIVE' && step.step_type === 'tool_call') stage?.('正在调用工具…');
      } else if (j.event === 'result') {
        const r = j.result;
        if (r.status !== 'SUCCESS') return fail(r.error || r.response);
        if (!last) append(r.response);
        if (typeof r.response === 'string' && r.response.trim()) last = r.response;
        if (!queue.length) return finish(0);
        append('\n\n');
        stage?.('正在处理补充消息…');
        agyPrompt(queue.shift());
      }
    }
    child.on('error', e => fail(e.message));
    child.stdin.on('error', e => fail(e.message));
    child.stderr.on('data', buf => { error = (error + buf).slice(-2000); });
    child.on('close', () => fail(error));
    lines.on('line', line => {
      if (ended) return;
      try {
        const j = JSON.parse(line);
        if (codex) handleCodex(j); else handleAgy(j);
      } catch { /* ignore non-protocol CLI diagnostics */ }
    });
    if (codex) rpc(1,'initialize',{clientInfo:{name:'devdesk',version:getCurrentAppVersion()},capabilities:{experimentalApi:true}});
    else { agyPrompt(prompt); ready(); }
  });
}
