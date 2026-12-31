import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTaskboard } from '../server/sprint-style.mjs';
import { verifyTestBranch } from '../server/runner.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function page(styles) {
  const data = { 'ms.vss-work-web.new-sprints-hub-taskboard-data-provider': {
    iterationId: 's1',
    taskboardModel: { parentIds: [21, 19], payload: {
      fieldRefNames: ['System.AssignedTo'],
      data: { 42: [{ distinctDisplayName: 'Lee <lee@example.org>' }] },
    } },
    boardCardSettings: { styles },
  } };
  return '<script>ignored()</script><script type="application/json">' + JSON.stringify({ data }) + '</script>';
}

function rule(value, color, fieldName = 'System.AssignedTo') {
  return { type: 'fill', isEnabled: true, style: { 'background-color': color },
    criteria: { clauses: [{ fieldName, operator: '=', value }] } };
}

test('迭代顺序取自对应任务板，人员色按账号匹配，忽略同名人员和状态色', () => {
  const html = page([rule('Approved', '#ffdfe0', 'System.State'), rule('Lee <lee@example.org>', '#80f8ff')]);
  const board = parseTaskboard(html, 's1');
  assert.deepEqual([...board.order.keys()], [21, 19]);
  assert.deepEqual(board.stateColors, { approved: '#ffdfe0' });
  assert.equal(board.colorFor(42), '#80f8ff');
  assert.equal(board.colorFor(42, { uniqueName: 'LEE@EXAMPLE.ORG' }), '#80f8ff');
  assert.equal(board.colorFor(42, { displayName: 'Lee', uniqueName: 'other@example.org' }), '');
  assert.equal(board.colorFor(33, { displayName: 'Approved' }), '');
  assert.equal(parseTaskboard(html, 's2'), null);
  assert.equal(parseTaskboard('<script>broken</script>', 's1'), null);
});

test('过滤非法色值、停用和多条件规则', () => {
  const multiple = rule('Jo', '#112233');
  multiple.criteria.clauses.push({ fieldName: 'System.State', operator: '=', value: 'Done' });
  const board = parseTaskboard(page([multiple, rule('Jo', '#abcdef;opacity:0'),
    { ...rule('Jo', '#aaaabb'), isEnabled: false }]), 's1');
  assert.equal(board.colorFor(1, { displayName: 'Jo' }), '');
});

test('用本机 Git 仓库验证仅有 main 时停止推送，有 test 才放行', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'devdesk-test-ref-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'init');
  git('remote', 'add', 'origin', cwd);
  await assert.rejects(verifyTestBranch(cwd), /缺少 test/);
  git('branch', 'test');
  await verifyTestBranch(cwd);
});
