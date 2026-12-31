import test from 'node:test';
import assert from 'node:assert/strict';
import { runDialog, windowsFor } from '../server/dialog.mjs';
import { addRunMessage } from '../server/runner.mjs';

test('只保留可用的额度窗口，缺失数据不等于额度耗尽', () => {
  assert.deepEqual(windowsFor('codex', {}), []);
  assert.deepEqual(windowsFor('codex', {rateLimits:{primary:{usedPercent:75,windowDurationMins:300},secondary:{}}}),
    [{group:'Codex',label:'5h',remaining:25,reset:null}]);
  assert.equal(windowsFor('agy',{command:{data:{groups:[{buckets:[
    {id:'gemini',window:'weekly',remaining_fraction:0.24}, {id:'other'}]}]}}})[0].remaining,24);
});

test('过期轮次和空消息不能写入任务对话', async () => {
  for (const text of ['','hello','a'.repeat(2001)]) {
    assert.equal((await addRunMessage({id:'missing'}, {text,runId:'old'},assert.fail,assert.fail)).ok,false);
  }
});

test('AGY 补充消息同会话排队，只显示公开回答并按最后一轮解析', async () => {
  const script = `
    let round = 0;
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const text = JSON.parse(line).message.content;
      const send = x=>console.log(JSON.stringify(x));
      send({event:'step_update',step_update:{step_type:'thinking',text_delta:'hidden'}});
      send({event:'step_update',step_update:{step_type:'agent_response',text_delta:text}});
      send({event:'result',result:{status:'SUCCESS',response:++round+text}});
    });`;
  const chunks = [];
  let ack;
  const result = await runDialog({engine:'agy',bin:process.execPath,agyArgs:['-e',script],
    prompt:'one',attach:send=>{if(send) ack=send('two');},publish:d=>chunks.push(d)});
  assert.equal(await ack,'queued');
  assert.equal(result.stdout,'2two');
  assert.equal(chunks.join(''),'one\n\ntwo');
});

test('模型拒绝保留错误分类，不回传原始诊断', async () => {
  const result = await runDialog({engine:'agy',bin:process.execPath,prompt:'one',
    agyArgs:['-e',`console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'model_not_found private'}}))`]});
  assert.equal(result.issue.code,'model');
  assert.doesNotMatch(result.stderr,/private/);
});
