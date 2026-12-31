import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WORKTREES_DIR } from './store.mjs';

const exec = promisify(execFile);
async function git(cwd, ...args) {
  const { stdout } = await exec('git', args, { cwd, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
}

export async function verifiedWorktree(task, repoPath) {
  const dir = task.failedWorktreePath;
  const repo = task.failedWorktreeRepoPath;
  if (!dir || !repo || !fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink() ||
      path.dirname(fs.realpathSync(dir)) !== fs.realpathSync(WORKTREES_DIR) ||
      !fs.lstatSync(path.join(dir, '.git')).isFile()) throw new Error('隔离目录无效，请人工核对');
  if (repoPath && fs.realpathSync(repoPath) !== fs.realpathSync(repo)) {
    throw new Error('原工作区属于其他仓库，请切回原仓库或保留后另开');
  }
  const common = async root => fs.realpathSync(path.resolve(root, await git(root, 'rev-parse', '--git-common-dir')));
  if (await common(dir) !== await common(repo) ||
      fs.realpathSync(await git(dir, 'rev-parse', '--show-toplevel')) !== fs.realpathSync(dir)) {
    throw new Error('工作区与仓库不匹配，已拒绝操作');
  }
  const branch = await git(dir, 'branch', '--show-current');
  if (!branch || /^(main|master|test)$/i.test(branch) || branch !== task.recoveryBranch) {
    throw new Error('隔离分支已变更，请先人工核对');
  }
  return { dir, repo, branch };
}

export function forgetWorktree(task) {
  task.failedWorktreePath = null;
  delete task.failedWorktreeRepoPath;
  delete task.recoveryBranch;
}

export async function cleanupTaskWorktree(task, confirmation) {
  if (!task.failedWorktreePath || confirmation !== task.failedWorktreePath) return false;
  const {dir, repo} = await verifiedWorktree(task);
  await git(repo, 'worktree', 'remove', '--force', dir);
  forgetWorktree(task);
  return true;
}

export async function manageWorkspace(task, body) {
  const { operation, directory } = body;
  if (operation === 'restore') {
    const old = task.savedWorkspaces?.find(w => w.dir === directory);
    if (!old || task.failedWorktreePath) throw new Error('请先保留当前工作区再恢复');
    const record = { failedWorktreePath: old.dir, failedWorktreeRepoPath: old.repo, recoveryBranch: old.branch };
    await verifiedWorktree(record);
    Object.assign(task, record);
    delete task.startFresh;
    task.savedWorkspaces = task.savedWorkspaces.filter(w => w !== old);
    return {};
  }
  if (!directory || directory !== task.failedWorktreePath) throw new Error('工作区已变化，请刷新');
  if (operation === 'discard') {
    if (body.confirm !== '放弃改动') throw new Error('缺少明确的放弃确认');
    await cleanupTaskWorktree(task, directory);
    return {};
  }
  const workspace = await verifiedWorktree(task);
  const {dir, branch} = workspace;
  if (operation === 'park') {
    task.savedWorkspaces = [...(task.savedWorkspaces || []), workspace];
    forgetWorktree(task);
    task.startFresh = true;
    return {};
  }
  if (operation === 'open') {
    await exec('/usr/bin/open', [dir]);
    return {};
  }
  if (operation === 'inspect') {
    const status = await git(dir, '-c','core.quotepath=false','status','--short','-uall');
    const changes = await git(dir, 'diff','--stat','HEAD');
    return { text: [branch, await git(dir, 'log','-1','--oneline'), status, changes].join('\n') };
  }
  if (operation === 'backup') {
    const root = path.join(path.dirname(WORKTREES_DIR), 'backups');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const output = fs.mkdtempSync(path.join(root, path.basename(dir) + '-'));
    await fs.promises.cp(dir, path.join(output, 'files'), { recursive: true, verbatimSymlinks: true,
      filter: file => file !== path.join(dir,'.git') });
    await git(dir, 'bundle','create',path.join(output,'history.bundle'),'HEAD');
    await git(dir, 'diff','--cached','--binary','--output=' + path.join(output,'staged.patch'));
    return { text: '完整文件、提交历史和暂存差异已保存到\n' + output };
  }
  throw new Error('未知的工作区操作');
}
