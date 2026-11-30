import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RelayDatabase } from '../../packages/controller/src/run/db.ts';
import { RunStore } from '../../packages/controller/src/run/store.ts';
import { CodexRelayDispatcher } from '../../packages/cli/src/codex-pipeline.ts';
const fixture=fileURLToPath(new URL('../fixtures/codex-lifecycle-server.mjs',import.meta.url));
function setup(mode='completed') {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-dispatch-test-'));const dataDir=path.join(root,'data');const log=path.join(root,'requests.jsonl');
  const options={dataDir,binPath:process.execPath,extraArgsPrefix:[fixture],model:'gpt-6-luna',effort:'low',timeoutMs:300,env:{CODEX_HOME:root,MOCK_CODEX_MODE:mode,MOCK_CODEX_REQUEST_LOG:log},io:{out(){},err(){}}};
  const workspace=path.join(root,'workspace');fs.mkdirSync(workspace);
  return {root,dataDir,log,options,dispatcher:new CodexRelayDispatcher(workspace,options)};
}
const stages=[{taskId:'one',title:'First',prompt:'FIRST_TASK_SENTINEL'},{taskId:'two',title:'Second',prompt:'NEXT_TASK_SENTINEL'}];
test('pipeline: invalid executable setup releases its supervisor reservation',async()=>{
  const x=setup();try{
    await assert.rejects(()=>new CodexRelayDispatcher(x.dispatcher.workspacePath,{...x.options,binPath:'relative-invalid'}).runPipeline(['one'],'invalid-bin'),/absolute/);
    const db=new RelayDatabase({dbPath:path.join(x.dataDir,'relay.db')});
    try{assert.equal(db.prepare('SELECT COUNT(*) AS n FROM codex_supervisors').get()!.n,0);}finally{db.close();}
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: configured execution permissions reach the physical turn unchanged',async()=>{
  const x=setup();try{
    fs.writeFileSync(path.join(x.root,'config.toml'),'sandbox_mode = "workspace-write"\napproval_policy = "on-request"\n[sandbox_workspace_write]\nnetwork_access = false\nwritable_roots = ["../shared"]\nexclude_tmpdir_env_var = true\n');
    assert.equal((await x.dispatcher.runPipeline(['one'],'permissions')).state,'COMPLETED');
    const req=fs.readFileSync(x.log,'utf8').trim().split('\n').map(JSON.parse);
    const turn=req.find(r=>r.method==='turn/start'&&r.params.input[0].text.includes('TASK_ID:'));
    assert.equal(turn.params.approvalPolicy,'on-request');
    assert.deepEqual(turn.params.sandboxPolicy,{type:'workspaceWrite',writableRoots:[x.dispatcher.workspacePath,path.resolve(x.dispatcher.workspacePath,'../shared')],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:false});
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: invalid sandbox configuration fails before reserving a supervisor',async()=>{
  const x=setup();try{
    fs.writeFileSync(path.join(x.root,'config.toml'),'sandbox_mode = "unknown"');
    await assert.rejects(()=>x.dispatcher.runPipeline(['one'],'invalid-policy'),/Unsupported/);
    assert.equal(fs.existsSync(path.join(x.dataDir,'relay.db')),false);
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: simultaneous activation of the same run has one supervisor and one executing physical thread',async()=>{
  const x=setup();try{
    const results=await Promise.allSettled([x.dispatcher.runPipeline(['one'],'same-run'),x.dispatcher.runPipeline(['one'],'same-run')]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.filter(r=>r.status==='rejected').length,1);
    const requests=fs.readFileSync(x.log,'utf8').trim().split('\n').map(JSON.parse);assert.equal(requests.filter(r=>r.method==='thread/start').length,1);
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: thread naming failure still reports the created native thread and retained source home',async()=>{
  const x=setup();try{
    const result=await new CodexRelayDispatcher(x.dispatcher.workspacePath,{...x.options,env:{...x.options.env,MOCK_CODEX_NAME_FAIL:'1'}}).runPipeline(['one'],'name-failure');
    assert.equal(result.state,'RECOVERY_REQUIRED');assert.equal(result.sessions.length,1);assert.ok(result.sessions[0].threadId);assert.ok(result.retainedHome);
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
for(const mode of ['timeout','failed','interrupted']) test(`pipeline: ${mode} never creates a successor or completes the run`,async()=>{
  const x=setup(mode);try {
    const result=await x.dispatcher.runPipeline(stages,'run-'+mode);assert.equal(result.state,'RECOVERY_REQUIRED');assert.ok(result.blockedReason);
    const db=new RelayDatabase({dbPath:path.join(x.dataDir,'relay.db')});const store=new RunStore(db);assert.equal(store.listChain('run-'+mode).length,1);assert.equal(store.listEvents('run-'+mode,0).filter(e=>e.type==='unit_completed').length,0);db.close();
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: two verified stages use one authoritative handoff and forward the actual next task',async()=>{
  const x=setup();try {
    const result=await x.dispatcher.runPipeline(stages,'run-ok');assert.equal(result.state,'COMPLETED');assert.equal(result.stages.length,2);
    assert.ok(result.stages.every(s=>s.model==='gpt-6-luna' && s.effort==='low' && s.threadId!==s.sessionId));
    const req=fs.readFileSync(x.log,'utf8').trim().split('\n').map(JSON.parse);assert.ok(req.some(r=>r.params?.input?.[0]?.text.includes('NEXT_TASK_SENTINEL')));
    const db=new RelayDatabase({dbPath:path.join(x.dataDir,'relay.db')});const store=new RunStore(db);assert.equal(store.listChain('run-ok').length,2);assert.equal(store.getRun('run-ok')!.handoffCount,1);assert.equal(store.getLeaseRow(store.getRun('run-ok')!.workspaceKey),undefined);db.close();
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: invalid input is rejected before opening a database',async()=>{
  const x=setup();try {
    for(const input of [[],[{title:'x',prompt:'x',taskId:'same'},{title:'y',prompt:'y',taskId:'same'}],[null],'{invalid']) await assert.rejects(()=>x.dispatcher.runPipeline(input,'invalid'));
    assert.equal(fs.existsSync(path.join(x.dataDir,'relay.db')),false);
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('pipeline: existing active run is preserved and returned as an explicit conflict',async()=>{
  const x=setup();try {
    await x.dispatcher.runPipeline(stages,'previous');const db=new RelayDatabase({dbPath:path.join(x.dataDir,'relay.db')});const store=new RunStore(db);store.updateRunState('previous','RUNNING');
    await assert.rejects(()=>x.dispatcher.runPipeline(stages,'other'),/active.*previous/i);assert.equal(store.getRun('previous')!.state,'RUNNING');assert.equal(store.getRun('other'),undefined);db.close();
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
