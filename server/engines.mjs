import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

export function resolveEngine(name, configured, home = os.homedir(), search = process.env.PATH || '') {
  if (configured && path.isAbsolute(configured) && executable(configured)) return configured;
  const dirs = ['.local/bin', '.npm-global/bin', '.volta/bin', '.fnm/aliases/default/bin',
    'Library/Application Support/fnm/aliases/default/bin', '.bun/bin', 'Library/pnpm', '.asdf/shims']
    .map(d => path.join(home, d));
  for (const sub of ['.nvm/versions/node', '.fnm/node-versions', 'Library/Application Support/fnm/node-versions']) {
    const root = path.join(home, sub);
    try {
      for (const v of fs.readdirSync(root).filter(s => /^v?\d+\.\d+\.\d+$/.test(s))
        .sort((a,b) => b.localeCompare(a, 'en', { numeric: true }))) {
        dirs.push(path.join(root, v, sub.includes('fnm') ? 'installation/bin' : 'bin'));
      }
    } catch { /* optional version manager */ }
  }
  dirs.push(...search.split(':').filter(d => path.isAbsolute(d)), '/opt/homebrew/bin', '/usr/local/bin');
  if (name === 'codex' && process.platform === 'darwin') {
    for (const apps of [path.join(home,'Applications'), '/Applications']) {
      dirs.push(path.join(apps,'Codex.app/Contents/Resources'),
        path.join(apps,'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'));
    }
  }
  return dirs.map(d => path.join(d, name)).find(executable) || '';
}

export function engineEnv(bin) {
  const { DEVDESK_CODEX_PROXY, ...env } = process.env;
  if (DEVDESK_CODEX_PROXY && !env.HTTPS_PROXY && !env.https_proxy && path.basename(bin) === 'codex') {
    env.HTTPS_PROXY = DEVDESK_CODEX_PROXY;
  }
  return { ...env, NO_COLOR: '1', PATH: [path.dirname(bin), process.env.PATH].filter(Boolean).join(':') };
}

// Read only account presence and catalog metadata. Never request tokens or expose account fields.
export function codexCatalog(bin, timeout = 30000, onAccount) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['app-server'], { env: engineEnv(bin), stdio: ['pipe','pipe','ignore'] });
    const lines = createInterface({ input: child.stdout });
    let done = false, size = 0, request = 2;
    const models = [];
    const timer = setTimeout(() => finish('timeout'), timeout);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if (error) reject(new Error(error));
      else resolve(models);
    }
    function send(id, method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }
    child.on('error', () => finish('missing'));
    child.stdin.on('error', () => finish('unsupported'));
    child.on('close', () => finish('unsupported'));
    child.stdout.on('data', buf => { if ((size += buf.length) > 4 * 1024 * 1024) finish('invalid'); });
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (done || !msg?.id) return;
      if (msg.error) {
        const reason = msg.error.message || '';
        if (/unauthorized|not logged in|authentication required/i.test(reason)) return finish('login');
        return finish(/network|ECONN|ENOTFOUND|connection|timed? ?out/i.test(reason) ? 'network error' : 'unsupported');
      }
      const result = msg.result;
      if (msg.id === 1) {
        send(undefined, 'initialized');
        send(2, 'account/read', { refreshToken: false });
      } else if (msg.id === 2) {
        if (!result?.account && result?.requiresOpenaiAuth !== false) return finish('login');
        // Cache only after a live account check. Never persist identifiers.
        const account = result?.account;
        const scope = account?.email || account?.id
          ? createHash('sha256').update(JSON.stringify([account.type, account.id, account.email, account.planType])).digest('hex') : '';
        const cached = onAccount?.(scope);
        if (cached) {
          models.push(...cached);
          return finish();
        }
        send(++request, 'model/list', { includeHidden: false });
      } else if (msg.id === request && Array.isArray(result?.data)) {
        models.push(...result.data.filter(m => m && !m.hidden));
        if (!result.nextCursor) return finish();
        if (request >= 22) return finish('invalid');
        send(++request, 'model/list', { includeHidden: false, cursor: result.nextCursor });
      }
    });
    send(1, 'initialize', { clientInfo: { name: 'devdesk', version: '1' } });
  });
}
