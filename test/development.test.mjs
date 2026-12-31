import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAnalysisOutput, recoverProposal, developmentRequest, publicReply } from '../server/runner.mjs';

const tail = '本次仅只读核查，未创建分支、修改文件或运行验收。';
const rawOutput = ['【核心结论】只上传一张','【建议方案】','1. 支持多图','2. 禁止修改验收文件', '', tail].join('\n');

test('只传递可见步骤和当前开发输入，保留用户明确写下的限制', () => {
  const {planSteps, analysis} = parseAnalysisOutput(rawOutput);
  assert.deepEqual(planSteps, ['支持多图','禁止修改验收文件']);
  assert.deepEqual(analysis.notes, [tail]);
  const prompt = developmentRequest({title:'上传', summary:'保留接口', plan:planSteps,
    constraintNote:'只分析', phaseNote:'不得修改数据库，维持顺序'}, 'feat/one', true);
  for (const text of ['保留接口',...planSteps,'不得修改数据库','维持顺序']) assert.ok(prompt.includes(text));
  assert.ok(!prompt.includes(tail) && !prompt.includes('只分析'));
});

test('不将代码块、说明或没有步骤的回答改写为开发要求', () => {
  const {planSteps} = parseAnalysisOutput('【建议方案】\n- 实现上传\n~~~\n1. 示例\n~~~\n说明文字');
  assert.deepEqual(planSteps, ['实现上传']);
  assert.deepEqual(parseAnalysisOutput('【建议方案】\n1. 支持多图\n- 仅排查，未执行').planSteps, ['支持多图']);
  assert.deepEqual(parseAnalysisOutput('【建议方案】暂未复现').planSteps, []);
});

test('仅恢复可核实的历史方案，重复启动、用户编辑与已完成任务均不受影响', () => {
  const task = {analysisReady:true, status:'failed', analysis:{rawOutput}, plan:['支持多图','禁止修改验收文件',tail]};
  for (const patch of [{plan:['用户要求',tail]}, {status:'pending_review'}, {proposalFormat:2}]) {
    const saved = structuredClone({...task,...patch});
    const copy = structuredClone(saved);
    recoverProposal(copy);
    assert.deepEqual(copy,saved);
  }
  recoverProposal(task);
  recoverProposal(task);
  assert.deepEqual(task.plan,['支持多图','禁止修改验收文件']);
  assert.deepEqual(task.analysis.notes,[tail]);
});

test('失败回复脱敏并限长', () => {
  assert.equal(publicReply('token=fixture\n未修改代码'), '[已隐藏敏感行]\n未修改代码');
  assert.equal(publicReply('测'.repeat(3000)).length,2400);
});
