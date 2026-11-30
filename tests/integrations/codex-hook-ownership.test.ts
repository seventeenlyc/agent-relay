import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { RelayDatabase } from '../../packages/controller/src/run/db.ts';
import { RunStore } from '../../packages/controller/src/run/store.ts';
import { CodexHandoffHook } from '../../integrations/codex-plugin.mjs';
const marker={method:'item/completed',params:{turnId:'t-one',item:{id:'item-one',type:'agentMessage',text:'HANDOFF_ACK_START next HANDOFF_ACK_END'}}};
test('Codex hook: ignores unrelated sessions, rejects paused/old-owner events, and deduplicates durably',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-hook-test-'));const old=process.env.AGENT_RELAY_DATA_DIR;process.env.AGENT_RELAY_DATA_DIR=root;
  const db=new RelayDatabase({dbPath:path.join(root,'relay.db')});const store=new RunStore(db);
  store.insertRun({runId:'owned',workspaceKey:'workspace',workspacePath:root,goal:'test',state:'RUNNING',unitCount:2,model:{provider:'openai',model:'gpt-6-luna',effort:'low'}});store.updateRunState('owned','RUNNING',{currentSessionId:'owner'});
  store.insertChainLink({runId:'owned',sequence:1,nextSessionId:'owner',adapter:'codex',provider:'openai',model:'gpt-6-luna',epoch:1,reason:'initial_spawn'});
  store.tryInsertLease('workspace','owner',1);
  try {
    const hook=new CodexHandoffHook({on(){}});let callbacks=0;hook.onTrigger(()=>callbacks++);
    assert.equal(await hook.processEvent({threadId:'unrelated'},marker),false);assert.equal(callbacks,0);
    store.updateRunState('owned','PAUSED');assert.equal(await hook.processEvent({threadId:'owner'},marker),false);store.updateRunState('owned','RUNNING');
    assert.equal(await hook.processEvent({threadId:'owner'},marker),true);assert.equal(callbacks,1);
    const reloaded=new CodexHandoffHook({on(){}});assert.equal(await reloaded.processEvent({threadId:'owner'},marker),false);
    assert.equal(store.listChain('owned').length,1,'hooks only request; never create workers or advance the chain');
    assert.equal(store.getRun('owned')!.currentEpoch,1);
  }finally{db.close();if(old===undefined)delete process.env.AGENT_RELAY_DATA_DIR;else process.env.AGENT_RELAY_DATA_DIR=old;fs.rmSync(root,{recursive:true,force:true});}
});
