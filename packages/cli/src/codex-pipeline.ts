import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {fileURLToPath} from 'node:url';
import { RelayDatabase } from '../../controller/src/run/db.ts';
import { ControlIntentLog } from '../../controller/src/run/intent.ts';
import { RunStore } from '../../controller/src/run/store.ts';
import { RunController } from '../../controller/src/run/engine.ts';
import { normalizeWorkspaceKey } from '../../controller/src/workspace/key.ts';
import { CodexAdapter } from '../../adapters/codex/src/codex-adapter.ts';
import { CodexProcessRunner } from '../../adapters/codex/src/runner.ts';
import { CodexHandshakeCoordinator } from '../../adapters/codex/src/handshake.ts';
import { getCodexHome, readConfig, prepareCodexEnvironment, executionPolicyFromConfig } from '../../adapters/codex/src/environment.ts';
import { CodexHandoffHook } from '../../adapters/codex/src/plugin.ts';
import { syncSessionToPrimaryHome } from '../../adapters/codex/src/session-sync.ts';

export function resolveRelayDataDir(): string {
  if(process.env.AGENT_RELAY_DATA_DIR) return path.resolve(process.env.AGENT_RELAY_DATA_DIR);
  return process.platform==='win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'),'agent-relay')
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(),'.local','state'),'agent-relay');
}

export interface CodexStage {taskId:string;title:string;prompt:string;wait?:boolean;}
export function normalizeTaskListInput(input: unknown): CodexStage[] {
  if(typeof input==='string') {
    const text=input.replace(/^\uFEFF/,'').trim();
    if(text.startsWith('[')||text.startsWith('{')) return normalizeTaskListInput(JSON.parse(text));
    const lines=text.split(/\r?\n/).map(l=>l.trim()).filter(l=>/^([-*]\s+(?:\[[ xX>/-]\]\s*)?|\d+[.)、]\s*)/.test(l));
    input=lines.filter(l=>!/^[-*]\s+\[[xX]\]/.test(l)).map(l=>l.replace(/^([-*]\s+(?:\[[ xX>/-]\]\s*)?|\d+[.)、]\s*)/,'').trim());
  }
  if(input && typeof input==='object' && !Array.isArray(input)) {
    const item=input as Record<string,unknown>;input=item.plan??item.tasks??item.stages??[item];
  }
  if(!Array.isArray(input)||!input.length) throw new Error('Task list must contain at least one valid stage');
  const ids=new Set<string>();
  const stages=input.map((raw,index)=>{
    if(typeof raw==='string') raw={title:raw,prompt:raw};
    if(!raw || typeof raw!=='object') throw new Error(`Invalid task at index ${index}`);
    const item=raw as Record<string,unknown>;
    const title=item.title??item.step??item.task??item.name;
    const prompt=item.prompt??item.description??item.step??item.task??title;
    if(typeof title!=='string'||!title.trim()||typeof prompt!=='string'||!prompt.trim()) throw new Error(`Invalid task title/prompt at index ${index}`);
    if(item.wait===false) throw new Error('Unsupervised background stages are unsupported; use the persistent controller');
    const taskId=item.taskId??item.id??`task-${index+1}`;
    if(typeof taskId!=='string'||!taskId.trim()||ids.has(taskId)) throw new Error(`Invalid or duplicate taskId: ${taskId}`);
    ids.add(taskId);return {taskId,title,prompt};
  });
  return stages;
}

export interface CodexPipelineOptions {
  dataDir?:string;model?:string;effort?:string;provider?:string;binPath?:string;extraArgsPrefix?:string[];
  isolateCodexHome?:boolean;env?:Record<string,string>;timeoutMs?:number;keepAliveOnPause?:boolean;io?:{out(line:string):void;err(line:string):void};
}
export class CodexRelayDispatcher {
  readonly workspacePath:string;
  private readonly options:CodexPipelineOptions;
  constructor(workspacePath=process.cwd(),options:CodexPipelineOptions={}) {this.workspacePath=path.resolve(workspacePath);this.options=options;}
  async resumePipeline(runId:string){
    const db=new RelayDatabase({dbPath:path.join(this.options.dataDir??resolveRelayDataDir(),'relay.db')});
    let input:string;
    try{const store=new RunStore(db);const run=store.getRun(runId);if(run?.state!=='PAUSED')throw new Error('Only a paused run at a verified boundary can restart; uncertain outcomes require explicit recovery');
      const stopped=store.listEvents(runId,0).some(e=>e.type==='codex_supervisor_stopped');if(!stopped)throw new Error('Supervisor exit is not confirmed; send relay_resume to its active supervisor');
      if(normalizeWorkspaceKey(run.workspacePath)!==normalizeWorkspaceKey(this.workspacePath))throw new Error('Resume workspace does not match the run');
      input=store.listInputs(runId)[0]?.record.rawContent;if(!input)throw new Error('Original input unavailable');
    }finally{db.close();}
    return this.runPipeline(input,runId,true);
  }
  async runPipeline(rawStages:unknown,runId='relay-codex-'+randomUUID(),resume=false) {
    const stages=normalizeTaskListInput(rawStages);
    const rawInput=typeof rawStages==='string'?rawStages:JSON.stringify(rawStages);
    const primaryHome=this.options.env?.CODEX_HOME??getCodexHome();
    const defaults=readConfig(primaryHome);
    const executionPolicy=executionPolicyFromConfig(defaults.config,this.workspacePath);
    const model={provider:this.options.provider??defaults.provider,model:this.options.model??process.env.CODEX_RELAY_MODEL??defaults.model,effort:this.options.effort??process.env.CODEX_RELAY_EFFORT??defaults.effort};
    const dataDir=path.resolve(this.options.dataDir??resolveRelayDataDir());
    const db=new RelayDatabase({dbPath:path.join(dataDir,'relay.db')});const store=new RunStore(db);
    const workspaceKey=normalizeWorkspaceKey(this.workspacePath);
    const existing=store.listRuns().find(r=>!['COMPLETED','CANCELLED','DISABLED'].includes(r.state)&&normalizeWorkspaceKey(r.workspacePath)===workspaceKey);
    const known=store.getRun(runId);
    if(existing && existing.runId!==runId) {db.close();throw new Error(`Workspace has active run ${existing.runId}; stop or resume it explicitly`);}
    if(known && store.listInputs(runId)[0]?.record.rawContent!==rawInput) {db.close();throw new Error(`Run ${runId} already exists with different input`);}
    if(known && !resume && !['COMPLETED','CANCELLED','DISABLED'].includes(known.state)) {db.close();throw new Error(`Run ${runId} is active; resume it explicitly`);}
    if(resume && known?.state!=='PAUSED'){db.close();throw new Error('Run changed before resume');}
    const supervisorToken=randomUUID();
    try{store.transaction(()=>{
      const fresh=store.getRun(runId);
      if(!resume&&fresh&&!['COMPLETED','CANCELLED','DISABLED'].includes(fresh.state))throw new Error(`Run ${runId} is already active`);
      db.prepare('INSERT INTO codex_supervisors(run_id,workspace_key,owner_token,pid,created_at) VALUES(?,?,?,?,?)').run(runId,workspaceKey,supervisorToken,process.pid,Date.now());
    });}catch(error){db.close();throw new Error('Supervisor conflict: '+(error as Error).message);}
    const releaseSupervisor=()=>db.prepare('DELETE FROM codex_supervisors WHERE run_id=? AND owner_token=?').run(runId,supervisorToken);
    let shutdownConfirmed=false;
    const nativeCurrent=known&&store.listEvents(runId,0).findLast(e=>e.type==='codex_thread_created'&&e.sessionId===known.currentSessionId);
    const resumeHome=resume&&nativeCurrent?.payload.sourceHome&&fs.existsSync(String(nativeCurrent.payload.sourceHome))?String(nativeCurrent.payload.sourceHome):primaryHome;
    let environment:Awaited<ReturnType<typeof prepareCodexEnvironment>>;
    try{environment=await prepareCodexEnvironment(resumeHome,known?false:(this.options.isolateCodexHome??!this.options.extraArgsPrefix),resume&&resumeHome!==primaryHome);}catch(error){releaseSupervisor();db.close();throw error;}
    const home=environment.home;
    let removeHome=false;
    let runner:CodexProcessRunner;
    try{runner=new CodexProcessRunner({binPath:this.options.binPath,extraArgsPrefix:this.options.extraArgsPrefix,cwd:this.workspacePath,env:{...this.options.env,CODEX_HOME:home,AGENT_RELAY_MANAGED_RUN:runId}});}
    catch(error){try{await environment.close(!resume);}finally{releaseSupervisor();db.close();}throw error;}
    const hook=new CodexHandoffHook(null,{store});
    const adapter=new CodexAdapter({runner,...executionPolicy,
      onThreadCreated:async session=>{
        const index=store.listChain(runId).length;const title=stages[index]?.title??`Relay ${runId}`;
        store.insertEvent({runId,type:'codex_thread_created',severity:'record',sessionId:session.sessionId,payload:{threadId:session.threadId,title,model:session.effectiveModel?.model,effort:session.effectiveModel?.effort,sourceHome:home,supervisorPid:process.pid,runnerPid:runner.getPid()}});
        await runner.sendRequest('thread/name/set',{threadId:session.threadId,name:title});
      },onSessionEvent:(sessionId,event)=>{void hook.processEvent({id:sessionId},event).catch(error=>this.options.io?.err(String(error)));},authorizationGuard:(sessionId,epoch)=>{
        const supervisor=db.prepare('SELECT owner_token FROM codex_supervisors WHERE run_id=?').get(runId) as {owner_token:string}|undefined;
        const lease=store.getLeaseRow(workspaceKey);return supervisor?.owner_token===supervisorToken&&lease?.currentOwner===sessionId&&lease.epoch===epoch&&!store.listPendingIntents(runId).some(i=>i.kind==='stop_now'||i.kind==='disable');
      }});
    const verificationScript=fileURLToPath(new URL('./verification.js',import.meta.url));
    const verificationOptions=fs.existsSync(verificationScript)?{dataDir,verificationScript}:{dataDir};
    const controller=new RunController({store,dataDir,adapter,adapterName:'codex',quiescenceTimeoutMs:this.options.timeoutMs??300000,notifier:{notify:message=>this.options.io?.out(message.message)},createCoordinator:deps=>new CodexHandshakeCoordinator(deps.stateMachine,deps.leaseManager,deps.workspaceKey,verificationOptions)});
    try {
    try {
      if(!known){
        const started=store.transaction(()=>controller.startRun({runId,goal:stages[0].title,workspacePath:this.workspacePath,model,initialUserMessage:rawInput,tasks:stages.map((stage,i)=>({taskId:stage.taskId,requirementId:'req-root',title:stage.title,description:stage.prompt,dependencies:i?[stages[i-1].taskId]:[]}))}));
        if(started.runId!==runId)throw new Error(`Workspace already has active run ${started.runId}`);
      }else if(resume){
        if(!nativeCurrent?.payload.threadId||!known.currentSessionId)throw new Error('Native thread metadata unavailable; explicit recovery required');
        await adapter.resumeExisting({sessionId:known.currentSessionId,runId,cwd:this.workspacePath,model:known.model,readOnly:true},String(nativeCurrent.payload.threadId));
        controller.rehydrate(runId);
        if(!await adapter.authorizeExecution(known.currentSessionId,known.currentEpoch,'EXEC_TOKEN_'+randomUUID()))throw new Error('Resume authorization refused');
        if(!store.listPendingIntents(runId).some(i=>i.kind==='resume'))new ControlIntentLog(store).append(runId,'resume');
      }
      if(!known)store.insertEvent({runId,type:'codex_supervisor_claimed',severity:'record',payload:{pid:process.pid,active:true}});
      if(!known||resume) {
        store.insertEvent({runId,type:'codex_environment_prepared',severity:'record',payload:{sourceHome:home}});
        for(let tick=0;tick<stages.length*4+10;tick++) {
          const outcome=await controller.tick();
          if(outcome.kind==='paused' && this.options.keepAliveOnPause!==false) {tick--;await new Promise(r=>setTimeout(r,100));continue;}
          if(!['unit_executed','handoff_performed'].includes(outcome.kind)) break;
          if(outcome.kind==='unit_executed' && outcome.status!=='completed') {store.updateRunState(runId,'RECOVERY_REQUIRED',{blockedReason:`unit_${outcome.status}:${outcome.taskId}`});break;}
        }
      }
    }catch(error) {
      const run=store.getRun(runId);
      if(run && !['CANCELLED','COMPLETED','DISABLED'].includes(run.state)) {store.updateRunState(runId,'RECOVERY_REQUIRED',{blockedReason:(error as Error).message});store.insertEvent({runId,type:'recovery_required',severity:'notify',payload:{reason:(error as Error).message}});}
      else throw error;
    }finally {
      await adapter.shutdown();shutdownConfirmed=true;
      if(store.getRun(runId)){
        for(const event of store.listEvents(runId,0).filter(e=>e.type==='codex_thread_created')){
          const output=adapter.getSessionOutput(event.sessionId!);if(output)store.insertEvent({runId,type:'codex_session_output',severity:'record',sessionId:event.sessionId,payload:{output}});
        }
        store.insertEvent({runId,type:'codex_supervisor_stopped',severity:'record',payload:{pid:process.pid}});
        store.insertEvent({runId,type:'codex_supervisor_claimed',severity:'record',payload:{pid:process.pid,active:false}});
      }
    }
      const run=store.getRun(runId)!;
      const nativeEvents=store.listEvents(runId,0).filter(e=>e.type==='codex_thread_created');
      const native=new Map(nativeEvents.map(e=>[e.sessionId!,e.payload]));
      const completed=store.listEvents(runId,0).filter(e=>e.type==='unit_completed');
      const allSessions=nativeEvents.map(event=>{
        const metadata=event.payload;const source=fs.existsSync(String(metadata.sourceHome))?String(metadata.sourceHome):primaryHome;
        return syncSessionToPrimaryHome(source,primaryHome,String(metadata.threadId),this.workspacePath,String(metadata.title??''));
      });
      const results=store.listChain(runId).map((link,index)=>{
        const metadata=native.get(link.nextSessionId)??{};
        const threadId=String(metadata.threadId??link.nextSessionId);
        const sync=allSessions.find(s=>s.threadId===threadId)??syncSessionToPrimaryHome(home,primaryHome,threadId,this.workspacePath);
        return {epoch:link.epoch,taskId:stages[index]?.taskId,sessionId:link.nextSessionId,threadId,resumeCommand:`codex resume ${threadId}`,title:metadata.title??stages[index]?.title,model:metadata.model??run.model.model,effort:metadata.effort??run.model.effort,output:adapter.getSessionOutput(link.nextSessionId)||store.listEvents(runId,0).findLast(e=>e.type==='codex_session_output'&&e.sessionId===link.nextSessionId)?.payload.output||'',sessionFilePath:sync.sessionFilePath,sync,verified:completed.some(e=>e.sessionId===link.nextSessionId),elapsedMs:0};
      });
      removeHome=['COMPLETED','CANCELLED','DISABLED'].includes(run.state)&&allSessions.length>0&&allSessions.every(sync=>sync.durableCopyVerified&&sync.visibilityVerified);
      return {runId,dbPath:db.getPath(),state:run.state,blockedReason:run.blockedReason,stages:results,sessions:allSessions,retainedHome:removeHome?null:home};
    }finally{try{await environment.close(removeHome);}finally{if(shutdownConfirmed)releaseSupervisor();db.close();}}
  }
}
export {CodexRelayDispatcher as RelayDispatcher};

export async function runDispatcherCli(args:string[]=process.argv.slice(2)):Promise<number> {
  const target=args.find(arg=>arg.startsWith('--target='))?.slice(9) ?? process.env.AGENT_RELAY_TARGET;
  if (target && target !== 'codex') {
    console.error('Use agent-relay-claude-dispatch from agent-relay-claude for Claude stages');
    return 1;
  }
  const workspace=args.find(a=>a.startsWith('--workspace='))?.slice(12)??process.cwd();
  const file=args.find(a=>a.startsWith('--file=')||a.startsWith('--tasks='));
  const resume=args.find(a=>a.startsWith('--resume='))?.slice(9);
  const input=file?fs.readFileSync(file.slice(file.indexOf('=')+1),'utf8'):args.find(a=>!a.startsWith('--'));
  if(!input&&!resume) {console.error('Usage: dispatch.mjs [--workspace=<path>] [--file=<tasks.json|tasks.md>] <task-list>');return 1;}
  try {
    const raw=input&&(fs.existsSync(input)?fs.readFileSync(input,'utf8'):input);
    const dispatcher=new CodexRelayDispatcher(workspace,{io:{out:console.error,err:console.error}});
    const result=resume?await dispatcher.resumePipeline(resume):await dispatcher.runPipeline(raw);console.log(JSON.stringify(result,null,2));return result.state==='COMPLETED'?0:3;
  }catch(error){console.error((error as Error).message);return 1;}
}
