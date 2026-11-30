import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const mode = process.env.MOCK_CODEX_MODE || 'completed';
const threads = new Map();
const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\n');
const respond = (id, result) => send({jsonrpc:'2.0',id,result});
const notify = (method, params) => send({jsonrpc:'2.0',method,params});
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const {id,method,params} = JSON.parse(line);
  if (process.env.MOCK_CODEX_REQUEST_LOG) fs.appendFileSync(process.env.MOCK_CODEX_REQUEST_LOG, JSON.stringify({method,params})+'\n');
  if (method === 'initialize') return respond(id, {});
  if (method === 'thread/start') {
    const thread = {id:randomUUID(),turns:[],cwd:params.cwd};threads.set(thread.id,thread);
    return respond(id,{thread,model:params.model,modelProvider:'openai',reasoningEffort:params.config?.model_reasoning_effort || 'low',cwd:params.cwd});
  }
  if (method === 'thread/name/set') return process.env.MOCK_CODEX_NAME_FAIL==='1'?send({jsonrpc:'2.0',id,error:{code:-1,message:'name failed'}}):respond(id,{});
  if (method === 'thread/resume') {
    const thread=JSON.parse(fs.readFileSync(path.join(process.env.MOCK_CODEX_THREAD_STORE,params.threadId+'.json'),'utf8'));threads.set(thread.id,thread);
    return respond(id,{thread,model:params.model,modelProvider:'openai',reasoningEffort:params.config?.model_reasoning_effort,cwd:params.cwd});
  }
  if (method === 'thread/read') return respond(id,{thread:threads.get(params.threadId)});
  if (method === 'turn/interrupt') {
    if (mode === 'interrupt_failure') return send({jsonrpc:'2.0',id,error:{code:-1,message:'cannot interrupt'}});
    const thread = threads.get(params.threadId);
    const turn = thread.turns.find(t=>t.id===params.turnId);
    if (turn) {turn.status='interrupted';notify('turn/completed',{threadId:thread.id,turn});}
    return respond(id,{});
  }
  if (method !== 'turn/start') return respond(id,{});
  const thread = threads.get(params.threadId);
  const turn = {id:randomUUID(),status:'inProgress',items:[]};thread.turns.push(turn);
  const text = params.input[0].text;
  let reply = 'audit done';
  if (text.includes('READ-ONLY PREPARATION MODE')) {
    const manifest = JSON.parse(text.match(/```json\s*([\s\S]*?)```/)[1]);
    const template = JSON.parse([...text.matchAll(/```json\s*([\s\S]*?)```/g)][1][1]);
    reply='```json\n'+JSON.stringify({handoffId:manifest.handoffId,runId:manifest.runId,newSessionId:template.newSessionId,effectiveModel:template.effectiveModel,verifiedInputHeadHash:manifest.inputLedgerHeadHash,verifiedTaskSnapshotHash:manifest.taskSnapshotHash,verifiedWorkspaceHash:manifest.workspaceFingerprint.treeHash,ackTimestamp:Date.now()})+'\n```';
  } else if (text.includes('TASK_ID:')) {
    const taskId=text.match(/^TASK_ID:\s*(\S+)/m)[1];
    reply='UNIT_RESULT_START\n'+JSON.stringify({taskId,status:'completed',evidenceHash:'fixture-'+taskId,summary:'verified by fixture'})+'\nUNIT_RESULT_END';
  }
  const terminal=()=> {
    turn.status=mode==='failed'?'failed':mode==='interrupted'?'interrupted':'completed';
    if (mode==='failed') turn.error={message:'fixture provider failure'};
    if (turn.status==='completed') {
      const item={id:'item-'+turn.id,type:'agentMessage',text:reply};turn.items.push(item);
      notify('item/completed',{threadId:thread.id,turnId:turn.id,item});
    }
    if (process.env.MOCK_CODEX_PERSIST==='1') {
      const dir=path.join(process.env.CODEX_HOME,'sessions','2026','09','30');fs.mkdirSync(dir,{recursive:true});
      fs.appendFileSync(path.join(dir,`rollout-${thread.id}.jsonl`),JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:[{text:reply}]}})+'\n');
    }
    if(process.env.MOCK_CODEX_THREAD_STORE)fs.writeFileSync(path.join(process.env.MOCK_CODEX_THREAD_STORE,thread.id+'.json'),JSON.stringify(thread));
    if (mode!=='missing_notification') notify('turn/completed',{threadId:thread.id,turn});
  };
  if (mode==='early') terminal();
  respond(id,{turn});
  if (!['timeout','interrupt_failure','early'].includes(mode)&&!(process.env.MOCK_CODEX_HANG_PREP==='1'&&text.includes('READ-ONLY PREPARATION MODE'))) setTimeout(terminal,Number(process.env.MOCK_CODEX_DELAY??20));
});
