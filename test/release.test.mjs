import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('../.github/scripts/release.mjs', import.meta.url));

// 真 Git 历史和发版入口。替换外部工具，不向远端写入，也不递归运行 npm test。
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-release-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = (name) => path.join(cwd, name);
  const env = {
    PATH: `${file('bin')}:/usr/bin:/bin`, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null',
    GITHUB_REPOSITORY: 'sample-team/devdesk-ai', GITHUB_OUTPUT: file('output'),
    GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push',
  };
  fs.mkdirSync(file('bin'));
  fs.mkdirSync(file('dist'));
  for (const cmd of ['gh', 'npm', 'bash', 'codesign', 'lipo', 'hdiutil']) {
    fs.writeFileSync(file('bin/' + cmd), `#!/bin/sh
echo "${cmd} $*" >> calls
if [ "${cmd}" = "bash" ]; then echo dmg > "$3"; fi
if [ "$FAIL" = "${cmd}" ]; then exit 1; fi
if [ "${cmd} $1" = "gh api" ]; then
  case "$2" in
    */releases?*) printf '%s\\n' "$RELEASES" ;;
    */tags?*) echo "$TAG_TARGET" ;;
    *) exit 2 ;;
  esac
fi
`, { mode: 0o755 });
  }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 'tester@example.invalid');
  git('commit', '--allow-empty', '-m', '旧版本内容');
  git('tag', 'v1.0.5');
  git('commit', '--allow-empty', '-m', 'fix(updater): 修复更新检查 (#14) @tester https://github.com/sample-team/devdesk-ai/pull/14');
  git('commit', '--allow-empty', '-m', 'feat: 自动发版 sample-team/devdesk-ai #15 GitHub');
  env.GITHUB_SHA = git('rev-parse', 'HEAD');
  const setVersion = (version) => fs.writeFileSync(file('package.json'), JSON.stringify({ version }));
  setVersion('1.0.6');
  function invoke(command, extra = {}, expectSuccess = true) {
    fs.writeFileSync(file('calls'), '');
    fs.writeFileSync(file('output'), '');
    const res = spawnSync(process.execPath, [script, command], {
      cwd, encoding: 'utf8', env: { ...env, ...extra },
    });
    assert.ifError(res.error);
    assert.equal(res.status === 0, expectSuccess, res.stderr || res.stdout);
    return fs.readFileSync(file('calls'), 'utf8');
  }
  return { invoke, setVersion, sha: env.GITHUB_SHA, read: (name) => fs.readFileSync(file(name), 'utf8') };
}

test('自动发版按主干提交和版本执行，重复、旧版本、非正式版及查询失败均不发布', (t) => {
  const { invoke, read, sha, setVersion } = fixture(t);
  const record = (version, extra = {}) => JSON.stringify({
    tag_name: 'v' + version, draft: false, prerelease: false, assets: [`DevDesk-AI-${version}.dmg`, 'update.json', 'provenance.json'], ...extra,
  });
  invoke('plan', { RELEASES: record('1.0.5') });
  assert.equal(read('output'), 'should_release=true\n');
  const calls = invoke('publish', { GITHUB_EVENT_NAME: 'workflow_dispatch' });
  assert.ok(calls.includes(`gh release create v1.0.6 dist/DevDesk-AI-1.0.6.dmg dist/update.json dist/provenance.json --repo sample-team/devdesk-ai --target ${sha} --title DevDesk AI v1.0.6 --notes-file dist/release-notes.md --latest`));
  for (const RELEASES of [[record('1.0.5'), record('1.0.6')].join('\n'), record('1.0.10')]) {
    invoke('plan', { RELEASES });
    assert.equal(read('output'), 'should_release=false\n');
    assert.doesNotMatch(invoke('publish', { RELEASES }), /release create/);
  }
  for (const extra of [{ FAIL: 'gh' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF: 'refs/heads/other' }, { GITHUB_SHA: 'bad' }]) {
    assert.doesNotMatch(invoke('publish', extra, false), /release create/);
  }
  for (const incomplete of [{ draft: true }, { prerelease: true }, { assets: ['source.zip'] }, { assets: ['DevDesk-AI-1.0.6.dmg'] }]) {
    const RELEASES = record('1.0.6', incomplete);
    assert.doesNotMatch(invoke('publish', { RELEASES }, false), /release create/);
  }
  assert.doesNotMatch(invoke('publish', { TAG_TARGET: 'other-commit' }, false), /release create/);
  setVersion('1.0.6-beta.1');
  invoke('plan');
  assert.equal(read('output'), 'should_release=false\n');
});

test('PR 运行相同的构建和脱敏步骤，测试或双架构校验失败即停止', (t) => {
  const { invoke, read } = fixture(t);
  const calls = invoke('build', { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/14/merge' });
  assert.deepEqual(calls.trim().split('\n'), [
    'npm run check', 'npm test', 'bash macos/build-app.sh --dmg dist/DevDesk-AI-1.0.6.dmg',
    'codesign --verify --deep --strict DevDesk AI.app',
    'lipo DevDesk AI.app/Contents/MacOS/DevDeskAI -verify_arch arm64 x86_64',
    'hdiutil verify dist/DevDesk-AI-1.0.6.dmg',
  ]);
  assert.deepEqual(JSON.parse(read('dist/update.json')), { version: '1.0.6', bytes: 4 });
  assert.equal(read('dist/release-notes.md'), 'DevDesk AI v1.0.6 更新内容\n\n- 自动发版\n- 修复更新检查\n');
  assert.doesNotMatch(invoke('build', { FAIL: 'npm' }, false), /bash|gh/);
  assert.doesNotMatch(invoke('build', { FAIL: 'lipo' }, false), /hdiutil|gh/);
});

test('桌面升级验证绑定官方 main 发布工作流，隔离用户凭证，失败时禁止挂载', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-proof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, 'Resources');
  const bin = path.join(root, 'MacOS');
  fs.mkdirSync(resources);
  fs.mkdirSync(bin);
  const updater = path.join(resources, 'update.sh');
  fs.copyFileSync(new URL('../macos/update.sh', import.meta.url), updater);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
[[ -z "$GH_TOKEN" && -z "$GITHUB_TOKEN" && "$HOME" != "$PWD" ]] || exit 2
printf '%s\\n' "$@" > args
exit 45
`, { mode: 0o755 });
  const res = spawnSync('/bin/bash', [updater, 'stage', '1.0.8', root, path.join(root, 'New.app')], {
    cwd: root, env: { ...process.env, HOME: root, GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture' },
  });
  assert.equal(res.status, 45);
  const args = fs.readFileSync(path.join(root, 'args'), 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(0, 5), ['attestation', 'verify', path.join(root, 'DevDesk-AI-1.0.8.dmg'),
    '--bundle', path.join(root, 'provenance.json')]);
  assert.equal(args[args.indexOf('--repo') + 1], 'zhengyazhao/devdesk-ai');
  assert.equal(args[args.indexOf('--source-ref') + 1], 'refs/heads/main');
  assert.equal(args[args.indexOf('--cert-identity') + 1],
    'https://github.com/zhengyazhao/devdesk-ai/.github/workflows/release-on-main.yml@refs/heads/main');
  assert.ok(args.includes('--deny-self-hosted-runners'));
  assert.ok(args.includes('--custom-trusted-root'));
  assert.equal(fs.existsSync(path.join(root, 'New.app')), false);
});
