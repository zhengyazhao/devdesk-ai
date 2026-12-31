import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(),'dd-budget-'));
process.env.DEVDESK_HOME = root;
const { DingTalkStreamClient } = await import('../server/dingtalk.mjs');
const { loadConfig, CONFIG_FILE } = await import('../server/store.mjs');
test.after(() => fs.rmSync(root,{recursive:true,force:true}));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(root,'user-'));
  const dt = {syncMode:'manual',dailyLimit:50,clientId:'sample',clientSecret:'dummy',
    processCodes:['p'],approverUserId:'me',onlyMyPendingTask:true};
  const state = {now: Date.parse('2026-12-30T15:59:50Z'), calls:[], tasks:[], dt, dir,
    pages:()=>({list:[]}), detail:()=>({status:'RUNNING',processCode:'p',
      title:'示例提交的工单',tasks:[{status:'RUNNING',userId:dt.approverUserId}]})};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'error');
    const parsed = new URL(url);
    state.calls.push(parsed.pathname);
    if (parsed.pathname.endsWith('/accessToken')) return Response.json({accessToken:'mock'});
    if (parsed.pathname.endsWith('/query')) return Response.json({result: state.pages(JSON.parse(options.body))});
    if (parsed.pathname.endsWith('/processInstances')) return Response.json({result:state.detail(parsed.searchParams.get('processInstanceId'))});
    throw new Error('mock network failure');
  });
  state.make = () => new DingTalkStreamClient({dataDir:dir, now:()=>state.now, getConfig:()=>({dingtalk:dt}),
    getTasks:()=>state.tasks,saveConfig:()=>{},onIncomingOaTask:x=>state.tasks.push({...x,status:'pending_analysis'}),
    onOaTaskUpdated:(id,x)=>Object.assign(state.tasks.find(y=>y.externalId===id),x),
    onOaTaskAutoArchived:(id,x)=>Object.assign(state.tasks.find(y=>y.externalId===id),{status:'archived',state:x.externalState})});
  return state;
}

test('升级前备份并停用旧轮询，启动和看缓存不产生 API 调用',async t=>{
  const f=fixture(t);
  const prior={dingtalk:{...f.dt,syncMode:'polling',autoConnect:true,pollIntervalSec:120}};
  fs.writeFileSync(CONFIG_FILE,JSON.stringify(prior));
  const {dingtalk}=loadConfig();
  assert.equal(dingtalk.syncMode,'manual');
  assert.equal(dingtalk.autoConnect,false);
  assert.deepEqual(JSON.parse(fs.readFileSync(CONFIG_FILE+'.before-daily-budget.bak')),prior);
  const c=f.make();
  await c.connect();
  assert.equal(c.getStatus().pollingActive,false);
  assert.equal(f.calls.length,0);
});

test('并发、失败请求、切换账号、重启共用硬上限，按北京时间跨日和跨月',async t=>{
  const f=fixture(t), a=f.make(),b=f.make();
  await Promise.allSettled(Array.from({length:75},(_,i)=>(i%2?a:b).request('https://example.invalid/contact')));
  assert.equal(f.calls.length,50);
  f.dt.approverUserId='another';
  f.dt.dailyLimit=200;
  await assert.rejects(f.make().getAccessToken(),{statusCode:429});
  assert.equal(f.calls.length,50);
  assert.equal(a.getStatus().usage.counts.contact,50);
  f.now+=10000;
  await b.getAccessToken();
  assert.equal(a.getStatus().usage.used,1);
  assert.equal(a.getStatus().usage.month,51);
  f.now+=86400000;
  assert.equal(a.getStatus().usage.month,0);
});

test('4 模板 21 工单，首轮含令牌 26 次，重复手动同步仅 4 次，单条刷新 1 次',async t=>{
  const f=fixture(t), c=f.make();
  f.dt.processCodes=['p','b','c','d'];
  for(let i=0;i<21;i++) f.tasks.push({externalId:'i'+i,status:'pending_analysis'});
  f.tasks.push({externalId:'archived',status:'archived'});
  f.pages=()=>({list:f.tasks.map(x=>x.externalId)});
  await Promise.all([c.syncAllTemplates(),c.syncAllTemplates()]);
  assert.equal(f.calls.length,26);
  await c.syncAllTemplates();
  assert.equal(f.calls.length,30);
  await Promise.all([c.syncInstanceById('i1'),c.syncInstanceById('i1')]);
  assert.equal(f.calls.length,31);
  await f.make().syncAllTemplates();
  assert.equal(f.calls.length,36);
});

test('模板翻页和详情队列跨日续传，优先新单，未全部完成不刷新同步时间',async t=>{
  const f=fixture(t), c=f.make();
  const pages=[];
  f.pages=({nextToken})=>{pages.push(nextToken);return nextToken ? {list:['new2']} : {list:['new1'],nextToken:1};};
  f.tasks.push({externalId:'old',status:'pending_analysis'});
  for(let i=0;i<48;i++) c.budget.reserve('https://example.invalid/contact');
  assert.equal((await c.syncAllTemplates()).limited,true);
  assert.equal(f.dt.lastSyncAt,undefined);
  assert.deepEqual(pages,[0]);
  f.now+=10000;
  const next=f.make();
  for(let i=0;i<47;i++) next.budget.reserve('https://example.invalid/contact');
  assert.equal((await next.syncAllTemplates()).limited,true);
  assert.equal(f.tasks[1].externalId,'new1');
  assert.equal(f.dt.lastSyncAt,undefined);
  f.now+=86400000;
  await f.make().syncAllTemplates();
  assert.deepEqual(pages,[0,1]);
  assert.equal(f.tasks[2].externalId,'new2');
  assert.ok(f.dt.lastSyncAt);
});

test('转入本人、评论、转交、撤销、办结和缓存到期',async t=>{
  const f=fixture(t), c=f.make(), base=f.detail();
  f.pages=()=>({list:['one','two','three']});
  f.detail=()=>({...base,tasks:[]});
  await c.syncAllTemplates();
  assert.equal(f.tasks.length,0);
  f.now+=16*60000;
  f.detail=()=>base;
  await c.syncAllTemplates();
  assert.equal(f.tasks.length,3);
  f.detail=()=>({...base,operationRecords:[{remark:'有新评论',showName:'示例'}]});
  await c.syncInstanceById('one');
  assert.match(f.tasks[0].summary,/有新评论/);
  f.now+=6*3600000;
  f.detail=id=>({...base,tasks:[],status:({one:'RUNNING',two:'TERMINATED',three:'COMPLETED'})[id]});
  await c.syncAllTemplates();
  assert.deepEqual(f.tasks.map(x=>x.state),['reassigned','terminated','completed']);
});

test('损坏的账本阻止发出请求，不能回退到零',async t=>{
  const f=fixture(t), c=f.make();
  fs.writeFileSync(path.join(f.dir,'dingtalk-2026-12.json'),'{');
  await assert.rejects(c.getAccessToken(),{statusCode:503});
  assert.equal(f.calls.length,0);
  assert.ok(c.getStatus().usage.error);
});

test('额度耗尽不使有效账号失效，也不启动扫码',async t=>{
  const f=fixture(t), c=f.make();
  f.dt.verifiedAt='verified';
  const epoch=c.authEpoch;
  for(let i=0;i<50;i++) c.budget.reserve('https://example.invalid/contact');
  await assert.rejects(c.verifyAndActivate(),{statusCode:429});
  assert.throws(()=>c.startOAuthLogin({openBrowser:false}),{statusCode:429});
  assert.equal(f.dt.verifiedAt,'verified');
  assert.equal(c.authEpoch,epoch);
  assert.equal(f.calls.length,0);
});

test('异常分页不阻塞其他模板，次日续传不会误报全量成功',async t=>{
  const f=fixture(t), c=f.make();
  f.dt.processCodes=['bad','p'];
  f.pages=({processCode})=>processCode==='bad'?{list:[],nextToken:1}:{list:['good']};
  for(let i=0;i<46;i++) c.budget.reserve('https://example.invalid/contact');
  const result=await c.syncAllTemplates();
  assert.equal(result.limited,true);
  assert.match(result.errors.join(),/游标/);
  f.now+=10000;
  const next=f.make();
  await next.syncAllTemplates();
  assert.equal(f.tasks[0].externalId,'good');
  assert.equal(f.dt.lastSyncAt,undefined);
  f.pages=()=>({list:[]});
  f.detail=()=>({status:'COMPLETED',processCode:'p',tasks:[]});
  await next.syncAllTemplates();
  assert.ok(f.dt.lastSyncAt);
});

test('刚同步过的工单从运行列表消失时立即核实办结状态',async t=>{
  const f=fixture(t), c=f.make();
  f.pages=()=>({list:['done']});
  await c.syncAllTemplates();
  f.pages=()=>({list:[]});
  f.detail=()=>({status:'COMPLETED',processCode:'p',tasks:[]});
  await c.syncAllTemplates();
  assert.equal(f.tasks[0].state,'completed');
});
