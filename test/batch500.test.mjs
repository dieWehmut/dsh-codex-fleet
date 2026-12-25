import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDispatcher} from '../lib/dispatcher.mjs';
import {createJobStore, summarizeJob} from '../lib/jobs.mjs';
import {normalizeConfig} from '../lib/config.mjs';
import {ErrorCodes} from '../lib/errors.mjs';

function setup(t, runCodex, concurrency=2) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-batch500-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const saved=new Map(), records=new Map();
  const store={
    async saveJob(job){saved.set(job.jobId,structuredClone(job));},
    async loadJob(id){return structuredClone(saved.get(id));},
    async listJobs(){return [...saved.values()].map(x=>structuredClone(x));},
  };
  const dispatcher=createDispatcher({config:{stateDir:dir,defaultCwd:dir,maxConcurrency:concurrency},
    deps:{store,pathExists:()=>true,runCodex,records:{
      recordPath:(job,id)=>'record-'+job+'-'+id,
      async writeTaskRecord(job,id,record){records.set(job+':'+id,structuredClone(record));return 'record-'+id;},
      async readTaskRecord({jobId,taskId}){return records.get(jobId+':'+taskId);}
    }}});
  return {dir,dispatcher,saved,records};
}
const tasks=Array.from({length:500},(_,i)=>({prompt:'invented synthetic task '+i}));
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve};};
async function waitFor(fn){for(let n=0;n<1000;n++){if(fn())return;await new Promise(r=>setTimeout(r,2));}throw Error('mock timeout');}

test('batch500 completed mock has unique IDs, full records, bounded state, status and list',async(t)=>{
  let active=0,peak=0,count=0;
  const {dispatcher,saved,records}=setup(t,async()=>{active++;peak=Math.max(peak,active);count++;
    await new Promise(r=>setImmediate(r));active--;return {status:'completed',exitCode:0,finalText:'x'.repeat(9000)};});
  const job=await dispatcher.dispatch({tasks,concurrency:2});
  assert.equal(count,500);assert.equal(peak,2);assert.equal(job.state,'completed');
  assert.equal(job.tasks.length,500);assert.equal(new Set(job.tasks.map(x=>x.taskId)).size,500);
  assert.equal(job.tasks.at(-1).taskId,'t500');assert.equal(records.size,500);
  assert.equal(records.get(job.jobId+':t500').result.finalText.length,9000);
  assert.match(job.tasks.at(-1).finalText,/truncated snapshot/);
  assert.ok(Buffer.byteLength(JSON.stringify(saved.get(job.jobId)))<8*1024*1024);
  assert.equal((await dispatcher.status({jobId:job.jobId})).tasks.length,500);
  assert.equal((await dispatcher.list({limit:1})).jobs[0].taskCount,500);
  assert.equal((await dispatcher.read({jobId:job.jobId,taskId:'t500'})).result.finalText.length,9000);
  await assert.rejects(dispatcher.dispatch({tasks:[...tasks,{prompt:'501'}]}),{code:ErrorCodes.INPUT});
  await assert.rejects(dispatcher.dispatch({tasks:[{taskId:'t1',prompt:'x'},{taskId:'t1',prompt:'y'}]}),{code:ErrorCodes.INPUT});
  await assert.rejects(dispatcher.dispatch({tasks:[{prompt:'x'}],concurrency:3}),{code:ErrorCodes.INPUT});
  assert.equal(count,500);
});

test('batch500 cancel queued tasks writes distinct records without starting backlog',async(t)=>{
  const gate=deferred();let count=0;
  const {dispatcher,records}=setup(t,async()=>{count++;await gate.promise;return {status:'completed',exitCode:0,finalText:'toy'};},1);
  const job=await dispatcher.dispatch({tasks,wait:false});
  await waitFor(()=>count===1);
  const cancelled=await dispatcher.cancel({jobId:job.jobId});
  gate.resolve();
  assert.equal(cancelled.cancelledTaskIds.length,500);assert.equal(new Set(cancelled.cancelledTaskIds).size,500);
  assert.equal(count,1);assert.equal(records.size,500);
  const status=await dispatcher.status({jobId:job.jobId});assert.ok(status.tasks.every(x=>x.status==='cancelled'));
});

test('global active ceiling across independent batches and quota response stop',async(t)=>{
  let active=0,peak=0,calls=0;const first=deferred();
  const {dispatcher}=setup(t,async()=>{const call=++calls;active++;peak=Math.max(peak,active);
    await first.promise;active--;return call===1?{status:'failed',exitCode:1,error:'HTTP 429 quota exceeded'}:{status:'completed',exitCode:0,finalText:'toy'};},2);
  const a=await dispatcher.dispatch({tasks:tasks.slice(0,4),concurrency:2,wait:false});
  const b=await dispatcher.dispatch({tasks:tasks.slice(4,8),concurrency:2,wait:false});
  await waitFor(()=>calls===2);assert.equal(peak,2);first.resolve();
  let sa,sb;for(let i=0;i<100;i++){sa=await dispatcher.status({jobId:a.jobId});sb=await dispatcher.status({jobId:b.jobId});if(sa.tasks.every(x=>!['queued','running'].includes(x.status))&&sb.tasks.every(x=>!['queued','running'].includes(x.status)))break;await new Promise(r=>setTimeout(r,2));}
  assert.equal(peak,2);assert.equal(calls,2);
  assert.equal([...sa.tasks,...sb.tasks].filter(x=>x.status==='cancelled').length,6);
  await assert.rejects(dispatcher.dispatch({tasks:[{prompt:'new'}]}),{code:ErrorCodes.CODEX});
});

test('job store round trips 500 IDs, rejects 501 and duplicate',async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-jobs500-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=createJobStore({stateDir:dir});
  const job={jobId:'job-synt500-0001',kind:'dispatch',state:'queued',tasks:tasks.map((_,i)=>({taskId:'t'+(i+1),status:'queued'}))};
  await store.saveJob(job);const loaded=await store.loadJob(job.jobId);assert.equal(loaded.tasks.length,500);
  assert.equal(summarizeJob(loaded).taskCount,500);
  assert.equal((await store.listJobs({limit:1}))[0].tasks.length,500);
  await assert.rejects(store.saveJob({...job,tasks:[...job.tasks,{taskId:'t501',status:'queued'}]}),{code:ErrorCodes.INPUT});
  await assert.rejects(store.saveJob({...job,tasks:[job.tasks[0],job.tasks[0]]}),{code:ErrorCodes.INPUT});
  assert.equal(normalizeConfig({stateDir:dir}).maxTasksPerDispatch,500);
});

