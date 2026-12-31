import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEngine, engineEnv } from '../server/engines.mjs';
import { inspectEngine, engineIssue, rejectModel, checkSelection } from '../server/models.mjs';

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('失效路径恢复，NVM 版本与 Node 路径匹配，拒绝目录和不可执行文件', t => {
  const home = temp(t);
  const bin = path.join(home, '.nvm/versions/node/v22.1.0/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'sample'), 'exit 0', { mode: 0o755 });
  assert.equal(resolveEngine('sample', bin, home, ''), path.join(bin, 'sample'));
  assert.equal(engineEnv(path.join(bin, 'sample')).PATH.split(':')[0], bin);
  fs.chmodSync(path.join(bin, 'sample'), 0o644);
  assert.equal(resolveEngine('sample', '/missing', home, ''), '');
});

test('CLI 缺失或不可运行时不提供备用模型', async t => {
  const bin = path.join(temp(t), 'codex');
  fs.writeFileSync(bin, '#!/nonexistent-devdesk-interpreter\n', { mode: 0o755 });
  for (const engine of ['codex','agy']) {
    const catalog = await inspectEngine(engine, bin);
    assert.equal(catalog.status, 'missing');
    assert.deepEqual(catalog.models, []);
    assert.ok(checkSelection(catalog, '', ''));
  }
});

test('按账号重读目录、分页和过滤隐藏项，拒绝过期模型和不支持的强度', async t => {
  const dir = temp(t);
  const bin = path.join(dir, 'codex');
  const account = path.join(dir, 'account');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const id = require('fs').readFileSync(__dirname+'/account','utf8');
require('readline').createInterface({input:process.stdin}).on('line', line => {
  const req = JSON.parse(line);
  if (!req.id) return;
  let result = {};
  if (req.method === 'account/read') result = {account: id ? {type:'chatgpt', email:'private@example.invalid'} : null, requiresOpenaiAuth:true};
  if (req.method === 'model/list') result = req.params.cursor
    ? {data:[{model:'secondary'}]}
    : {data:[{model:id,supportedReasoningEfforts:[{reasoningEffort:'low'}]},{model:'hidden',hidden:true}],nextCursor:'p2'};
  console.log(JSON.stringify({id:req.id,result}));
});
`, { mode: 0o755 });
  fs.writeFileSync(account, 'first');
  const first = await inspectEngine('codex', bin);
  assert.deepEqual(first.models.map(m => m.id), ['first','secondary']);
  assert.equal(JSON.stringify(first).includes('private@'), false);
  assert.equal(checkSelection(first,'first','high').code, 'effort');
  assert.equal(checkSelection(first,'first','low'), undefined);
  assert.equal(checkSelection(first,'secondary','high').code, 'effort');
  fs.writeFileSync(account, 'second');
  const next = await inspectEngine('codex', bin, {force:true});
  assert.equal(checkSelection(next,'first','').code, 'model');
  rejectModel('codex', bin, 'second');
  assert.equal(checkSelection(await inspectEngine('codex', bin),'second','').code, 'model');
  fs.writeFileSync(account, '');
  const loggedOut = await inspectEngine('codex', bin);
  assert.equal(loggedOut.status, 'login');
  assert.deepEqual(loggedOut.models, []);
});

test('区分模型权限、额度、登录和网络故障', () => {
  for (const [raw, expected] of [['model_not_in_accessible_catalog','model'],['Individual quota reached','quota'],
    ['spawn codex ENOENT','missing'],['not logged in','login'],['ECONNRESET','network']]) {
    assert.equal(engineIssue('codex',raw).code, expected);
  }
});

test('目录缓存先核对账号，账号切换和换回时重新检测，网络异常仅重试一次', async t => {
  const dir = temp(t);
  const bin = path.join(dir, 'codex');
  const set = value => fs.writeFileSync(path.join(dir,'fixture'),value);
  fs.writeFileSync(bin, `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('0.180.0'); process.exit(); }
const fs = require('fs');
const [email,model] = fs.readFileSync(__dirname+'/fixture','utf8').split(' ');
require('readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method} = JSON.parse(line);
  if (!id) return;
  if (method === 'model/list' && model === 'offline') {
    console.log(JSON.stringify({id,error:{message:'network error'}}));
    return;
  }
  const result = method === 'account/read' ? {account:{email}} : {data:[{model}]};
  console.log(JSON.stringify({id,result}));
});`, {mode:0o755});
  const list = () => inspectEngine('codex',bin,{preferCache:true});
  set('one first');
  assert.equal((await list()).cached,false);
  set('one updated');
  assert.equal((await list()).models[0].id,'first');
  set('two second');
  assert.equal((await list()).models[0].id,'second');
  set('one updated');
  assert.equal((await list()).models[0].id,'updated');
  set('three offline');
  const failed = await list();
  assert.equal(failed.status,'network');
  assert.equal(failed.attempts,2);
  assert.deepEqual(failed.models,[]);
  assert.equal(checkSelection(failed,'',''),undefined);
});
