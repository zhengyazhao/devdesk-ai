import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { compareSemver } from '../../server/updater.mjs';

const { GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_SHA, GITHUB_REF, GITHUB_EVENT_NAME } = process.env;
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const tag = `v${version}`;
const dmgName = `DevDesk-AI-${version}.dmg`;
const dmg = `dist/${dmgName}`;
const feed = 'dist/update.json';
const proof = 'dist/provenance.json';
const notes = 'dist/release-notes.md';
const stableTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const read = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' });

function shouldRelease() {
  if (GITHUB_REF !== 'refs/heads/main' || !['push', 'workflow_dispatch'].includes(GITHUB_EVENT_NAME)
      || !GITHUB_REPOSITORY || GITHUB_SHA !== read('git', 'rev-parse', 'HEAD')) {
    throw new Error('只允许发布 main 上本次工作流检出的提交');
  }
  if (!stableTag.test(tag)) return false;
  // 查询失败必须终止，不能把权限或网络错误当成尚未发布。
  const rows = read('gh', 'api', `repos/${GITHUB_REPOSITORY}/releases?per_page=100`, '--paginate', '--jq',
    '.[] | {tag_name,draft,prerelease,assets:[.assets[] | select(.state == "uploaded" and .size > 0) | .name]} | @json');
  for (const line of rows.split('\n').filter(Boolean)) {
    const release = JSON.parse(line);
    const existing = release.tag_name;
    if (existing === tag) {
      if (release.draft || release.prerelease || !release.assets.includes(dmgName) || !release.assets.includes('update.json') || !release.assets.includes('provenance.json')) {
        throw new Error(`${tag} 已存在但不是完整正式版，请检查发布状态、DMG 和构建证明`);
      }
      return false;
    }
    if (!release.draft && !release.prerelease && stableTag.test(existing)
        && compareSemver(existing, tag) > 0) return false;
  }
  // 已有标签时 gh release create 会沿用它，防止安装包对应错误的源码。
  const target = read('gh', 'api', `repos/${GITHUB_REPOSITORY}/tags?per_page=100`, '--paginate',
    '--jq', `.[] | select(.name == "${tag}") | .commit.sha`);
  if (target && target !== GITHUB_SHA) {
    throw new Error(`标签 ${tag} 已指向其他提交`);
  }
  return true;
}

function releaseNotes() {
  const previous = read('git', 'tag', '--merged', 'HEAD', '--sort=-v:refname').split('\n')
    .find((t) => stableTag.test(t) && compareSemver(t, tag) < 0);
  const subjects = read('git', 'log', '--no-merges', '--format=%s', previous ? `${previous}..HEAD` : '-8');
  const owner = GITHUB_REPOSITORY.split('/')[0];
  const lines = subjects.split('\n').map((s) => s
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '')
    .replace(/https?:\/\/\S+|(?:www\.)?github\.com\/\S+|git@github\.com:\S+/gi, '')
    .replace(new RegExp(`@?${owner}(?:/[A-Za-z0-9._-]+)?`, 'gi'), '')
    .replace(/@[a-z0-9-]+|\(\s*#\d+\s*\)|#\d+|\bgithub\b/gi, '')
    .replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!lines.length) lines.push('常规体验优化与稳定性改进');
  return `DevDesk AI ${tag} 更新内容\n\n${lines.map((s) => `- ${s}`).join('\n')}\n`;
}

switch (process.argv[2]) {
  case 'plan': {
    const release = shouldRelease();
    fs.appendFileSync(GITHUB_OUTPUT, `should_release=${release}\n`);
    console.log(`${tag} ${release ? '待构建' : '跳过（非正式版本或已发布相同或更新版本）'}`);
    break;
  }
  case 'build':
    if (!stableTag.test(tag)) throw new Error('正式版需要 x.y.z 版本号');
    run('npm', 'run', 'check');
    run('npm', 'test');
    run('bash', 'macos/build-app.sh', '--dmg', dmg);
    run('codesign', '--verify', '--deep', '--strict', 'DevDesk AI.app');
    run('lipo', 'DevDesk AI.app/Contents/MacOS/DevDeskAI', '-verify_arch', 'arm64', 'x86_64');
    run('hdiutil', 'verify', dmg);
    fs.writeFileSync(notes, releaseNotes());
    fs.writeFileSync(feed, JSON.stringify({ version, bytes: fs.statSync(dmg).size }));
    break;
  case 'publish':
    // 构建期间可能已有其他人发布，上传前复查版本与本次提交。
    if (shouldRelease()) {
      run('gh', 'release', 'create', tag, dmg, feed, proof, '--repo', GITHUB_REPOSITORY, '--target', GITHUB_SHA,
        '--title', `DevDesk AI ${tag}`, '--notes-file', notes, '--latest');
    }
    break;
  default:
    throw new Error('用法：node .github/scripts/release.mjs plan|build|publish');
}
