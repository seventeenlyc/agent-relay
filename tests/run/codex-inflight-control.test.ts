import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { CodexRelayDispatcher } from '../../packages/cli/src/codex-pipeline.ts';
import { RelayDatabase } from '../../packages/controller/src/run/db.ts';
import { RunStore } from '../../packages/controller/src/run/store.ts';
import { CodexProcessRunner } from '../../packages/adapters/codex/src/runner.ts';
import { CodexAdapter } from '../../packages/adapters/codex/src/codex-adapter.ts';
const fixture=fileURLToPath(new URL('../fixtures/codex-lifecycle-server.mjs',import.meta.url));
async function until(fn:()=>boolean,timeout=5000) {const deadline=Date.now()+timeout;while(!fn()){if(Date.now()>deadline)throw new Error('fixture setup timed out');await new Promise(r=>setTimeout(r,15));}}
test('Codex pause/resume: durable pause holds the next stage until the resume request',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-pause-test-'));const workspace=path.join(root,'workspace');fs.mkdirSync(workspace);const dataDir=path.join(root,'data');
  const pipeline=new CodexRelayDispatcher(workspace,{dataDir,binPath:process.execPath,extraArgsPrefix:[fixture],model:'gpt-6-luna',effort:'low',timeoutMs:2000,env:{CODEX_HOME:root,MOCK_CODEX_DELAY:'100'}});
  let db:RelayDatabase|undefined;
  try {
    const promise=pipeline.runPipeline([{title:'first',prompt:'one'},{title:'second',prompt:'two'}],'pause-run');
    await until(()=>fs.existsSync(path.join(dataDir,'relay.db')));db=new RelayDatabase({dbPath:path.join(dataDir,'relay.db')});const store=new RunStore(db);
    await until(()=>store.listEvents('pause-run',0).some(e=>e.type==='unit_started'));
    store.transaction(()=>store.appendIntent('pause-run','pause_next_node',{}));
    await until(()=>store.getRun('pause-run')?.state==='PAUSED');assert.equal(store.listChain('pause-run').length,1);
    store.transaction(()=>store.appendIntent('pause-run','resume',{}));
    const result=await promise;assert.equal(result.state,'COMPLETED');assert.equal(result.stages.length,2);
  }finally{db?.close();fs.rmSync(root,{recursive:true,force:true});}
});
test('Codex stop: interrupts read-only preparation and leaves no writable successor',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-prep-stop-'));const workspace=path.join(root,'workspace');fs.mkdirSync(workspace);const dataDir=path.join(root,'data');
  const pipeline=new CodexRelayDispatcher(workspace,{dataDir,binPath:process.execPath,extraArgsPrefix:[fixture],model:'gpt-6-luna',effort:'low',timeoutMs:2000,env:{CODEX_HOME:root,MOCK_CODEX_HANG_PREP:'1'}});
  let db:RelayDatabase|undefined;
  try {
    const promise=pipeline.runPipeline([{title:'first',prompt:'one'},{title:'second',prompt:'two'}],'prep-stop');
    await until(()=>fs.existsSync(path.join(dataDir,'relay.db')));db=new RelayDatabase({dbPath:path.join(dataDir,'relay.db')});const store=new RunStore(db);
    await until(()=>store.getRun('prep-stop')?.state==='PREPARING');store.transaction(()=>store.appendIntent('prep-stop','stop_now',{}));
    const result=await promise;assert.equal(result.state,'CANCELLED');assert.equal(store.listChain('prep-stop').length,1);
    assert.equal(store.listEvents('prep-stop',0).filter(e=>e.type==='unit_started').length,1);
  }finally{db?.close();fs.rmSync(root,{recursive:true,force:true});}
});
test('Codex resume: stopped supervisor resumes the same paused native thread without replaying a completed unit',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-restart-test-'));const workspace=path.join(root,'workspace');fs.mkdirSync(workspace);const dataDir=path.join(root,'data');
  const options={dataDir,binPath:process.execPath,extraArgsPrefix:[fixture],model:'gpt-6-luna',effort:'low',keepAliveOnPause:false,timeoutMs:2000,env:{CODEX_HOME:root,MOCK_CODEX_DELAY:'100',MOCK_CODEX_THREAD_STORE:root}};
  let db:RelayDatabase|undefined;
  try {
    const pipeline=new CodexRelayDispatcher(workspace,options);
    const promise=pipeline.runPipeline([{title:'first',prompt:'one'},{title:'second',prompt:'two'}],'restart-run');
    await until(()=>fs.existsSync(path.join(dataDir,'relay.db')));db=new RelayDatabase({dbPath:path.join(dataDir,'relay.db')});const store=new RunStore(db);
    await until(()=>store.listEvents('restart-run',0).some(e=>e.type==='unit_started'));store.transaction(()=>store.appendIntent('restart-run','pause_next_node',{}));
    const paused=await promise;assert.equal(paused.state,'PAUSED');const firstThread=paused.stages[0].threadId;
    const resumed=await new CodexRelayDispatcher(workspace,options).resumePipeline('restart-run');assert.equal(resumed.state,'COMPLETED');assert.equal(resumed.stages[0].threadId,firstThread);
    assert.equal(store.listEvents('restart-run',0).filter(e=>e.type==='unit_started'&&e.payload.taskId==='task-1').length,1);
  }finally{db?.close();fs.rmSync(root,{recursive:true,force:true});}
});
test('Codex stop: interrupts a long turn before its normal timeout and never starts the successor',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-stop-test-'));const workspace=path.join(root,'workspace');fs.mkdirSync(workspace);const dataDir=path.join(root,'data');
  const pipeline=new CodexRelayDispatcher(workspace,{dataDir,binPath:process.execPath,extraArgsPrefix:[fixture],model:'gpt-6-luna',effort:'low',timeoutMs:2000,env:{CODEX_HOME:root,MOCK_CODEX_MODE:'timeout'}});
  let db:RelayDatabase|undefined;
  try {
    const promise=pipeline.runPipeline([{title:'first',prompt:'long'},{title:'second',prompt:'must not run'}],'stop-run');
    await until(()=>fs.existsSync(path.join(dataDir,'relay.db')));
    db=new RelayDatabase({dbPath:path.join(dataDir,'relay.db')});const store=new RunStore(db);await until(()=>store.listEvents('stop-run',0).some(e=>e.type==='unit_started'));
    const started=Date.now();store.transaction(()=>store.appendIntent('stop-run','stop_now',{}));
    const result=await promise;assert.equal(result.state,'CANCELLED');assert.ok(Date.now()-started<1200,'stop must not wait for the 2s turn timeout');assert.equal(store.listChain('stop-run').length,1);assert.equal(store.listPendingIntents('stop-run').length,0);
  }finally{db?.close();fs.rmSync(root,{recursive:true,force:true});}
});
test('Codex interrupt failure: cannot pretend the worker is inactive/quiescent',async()=>{
  const runner=new CodexProcessRunner({binPath:process.execPath,extraArgsPrefix:[fixture],env:{MOCK_CODEX_MODE:'interrupt_failure'}});const adapter=new CodexAdapter({runner});
  try {const session=await adapter.createFresh({runId:'test'});await adapter.submit(session.sessionId,'m','long');assert.equal(await adapter.interruptOwned(session.sessionId),false);assert.equal(adapter.inspectSession(session.sessionId)?.active,true);assert.equal(await adapter.awaitQuiescence(session.sessionId,30),'timeout');}finally{await adapter.shutdown();}
});
test('Codex preparation: RPC read-only policy and epoch validation protect execution turns',async()=>{
  const requests:any[]=[];const runner=new CodexProcessRunner({binPath:process.execPath,extraArgsPrefix:[fixture]});const original=runner.sendRequest.bind(runner);runner.sendRequest=(async(method,params,timeout)=>{requests.push({method,params});return original(method,params,timeout);}) as typeof runner.sendRequest;
  const adapter=new CodexAdapter({runner});
  try {
    const session=await adapter.createFresh({runId:'test',readOnly:true});await adapter.submit(session.sessionId,'prep','please inspect');await adapter.awaitQuiescence(session.sessionId,500);
    assert.equal(requests.find(r=>r.method==='thread/start').params.sandbox,'read-only');assert.equal(requests.find(r=>r.method==='turn/start').params.sandboxPolicy.type,'readOnly');
    await assert.rejects(()=>adapter.submit(session.sessionId,'write','write task',1),/authoriz/i);
    const before=requests.filter(r=>r.method==='turn/start').length;
    await adapter.authorizeExecution(session.sessionId,2,'token');await adapter.awaitQuiescence(session.sessionId,500);
    assert.equal(requests.filter(r=>r.method==='turn/start').length,before,'authorization alone must not ask the model to start work without a task');
    await assert.rejects(()=>adapter.submit(session.sessionId,'stale','write task',1),/epoch/i);
  }finally{await adapter.shutdown();}
});
