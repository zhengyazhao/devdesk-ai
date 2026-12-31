import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { extractAzureWorkItemRichContent } from '../server/azure.mjs';

test('保留 HTML、Markdown 原文，同时维持原有 AI 文本和附件格式', () => {
  const html = '<p>需求</p><table><tr><td>场景</td><td>结果</td></tr></table>';
  const md = '## 标题\n\n**重点**\n\n|A|B|\n|---|---|';
  const data = extractAzureWorkItemRichContent({ fields: {
    'System.Description': html, 'Microsoft.VSTS.Common.AcceptanceCriteria': md,
  } }, 'https://dev.azure.com/demo');
  assert.deepEqual(data.richSections, [{label: '', source: html},{label: '验收标准', source: md}]);
  assert.doesNotMatch(data.plainText, /<table>/);
  assert.match(data.plainText, /验收标准/);
});

test('失败现场保留暂存、未暂存、新文件及本地提交，切换、恢复、备份和明确放弃', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd109-retain-'));
  const previous = process.env.DEVDESK_HOME;
  process.env.DEVDESK_HOME = root;
  t.after(() => {
    fs.rmSync(root, {recursive:true, force:true});
    if (previous === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = previous;
  });
  const {manageWorkspace, verifiedWorktree} = await import('../server/workspace.mjs');
  const repo = path.join(root,'repo');
  const dir = path.join(root,'worktrees','demo-run-1');
  const git = (cwd, ...args) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  fs.mkdirSync(repo);
  git(repo,'init','-q','-b','main');
  git(repo,'config','user.name','Test');
  git(repo,'config','user.email','test@example.org');
  git(repo,'commit','-qm','init','--allow-empty');
  git(repo,'worktree','add','-q','-b','feat/demo',dir);
  const task = {id:'demo', failedWorktreePath:dir,failedWorktreeRepoPath:repo,recoveryBranch:'feat/demo'};
  const file = path.join(dir,'example');
  fs.writeFileSync(file,'first');
  git(dir,'add','example');
  git(dir,'commit','-qm','local');
  fs.writeFileSync(file,'staged');
  git(dir,'add','example');
  fs.writeFileSync(file,'unstaged');
  fs.writeFileSync(path.join(dir,'new'),'untracked');
  const act = (operation,confirm) => manageWorkspace(task,{operation,confirm,directory:dir});
  await assert.rejects(act('discard','yes'), /确认/);
  await assert.rejects(verifiedWorktree(task,root),/其他仓库/);
  await assert.rejects(verifiedWorktree({...task,recoveryBranch:'main'}),/分支/);
  assert.match((await act('inspect')).text,/new/);
  await act('park');
  assert.equal(task.failedWorktreePath,null);
  await act('restore');
  assert.equal(git(dir,'show',':example'),'staged');
  assert.equal(fs.readFileSync(file,'utf8'),'unstaged');
  const backup = (await act('backup')).text.split('\n').pop();
  assert.equal(fs.readFileSync(path.join(backup,'files','new'),'utf8'),'untracked');
  assert.match(fs.readFileSync(path.join(backup,'staged.patch'),'utf8'),/staged/);
  assert.match(git(repo,'bundle','list-heads',path.join(backup,'history.bundle')),/HEAD/);
  await act('discard','放弃改动');
  assert.equal(fs.existsSync(dir),false);
  assert.equal(git(repo,'show','feat/demo:example'),'first');
});
