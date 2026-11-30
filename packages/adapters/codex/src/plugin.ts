import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { RelayDatabase } from '../../../controller/src/run/db.ts';
import { RunStore, type RunRecord } from '../../../controller/src/run/store.ts';
import { ControlIntentLog } from '../../../controller/src/run/intent.ts';
import { CodexAdapter } from './codex-adapter.ts';
import { CodexProcessRunner } from './runner.ts';
import { CodexHandshakeCoordinator } from './handshake.ts';
import {executionPolicyFromConfig,readConfig} from './environment.ts';
import { getCodexHome } from './materializer.ts';
import { syncSessionToPrimaryHome } from './session-sync.ts';
import { createCompactionTools } from './compaction-handoff.ts';

export const name = 'agent-relay';
export const inject = ['sessions'];
export const pluginManifest = Object.freeze({ id:'agent-relay-codex', version:'0.2.0', protocolVersion:1, target:'codex' });
const terminal = new Set(['COMPLETED','CANCELLED','DISABLED']);
export function resolveRelayDataDir(): string {
  if(process.env.AGENT_RELAY_DATA_DIR) return path.resolve(process.env.AGENT_RELAY_DATA_DIR);
  return process.platform==='win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'),'agent-relay') : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(),'.local','state'),'agent-relay');
}
function openStore(dataDir=resolveRelayDataDir()) {
  const dbPath=path.join(dataDir,'relay.db');
  if(!fs.existsSync(dbPath)) return null;
  const db=new RelayDatabase({dbPath});return {db,store:new RunStore(db)};
}
function pickRun(store:RunStore,id?:string):RunRecord|undefined {
  if(id) return store.getRun(id);
  const runs=store.listRuns();const active=runs.filter(r=>!terminal.has(r.state));
  if(active.length>1) throw new Error('Multiple active runs; supply run_id explicitly');
  return active[0]??runs[0];
}
const schema={type:'object',properties:{run_id:{type:'string',description:'Run id; required when multiple runs are active.'}},additionalProperties:false};
function tool(name:string,description:string,execute:(args:any)=>Promise<any>) {
  return {name,description,parameters:schema,execute,output:{schema:{type:'object',additionalProperties:true},render(_args:unknown,value:unknown){return [{type:'text',text:JSON.stringify(value,null,2)}];}}};
}
function withRun(action:(store:RunStore,run:RunRecord,db:RelayDatabase)=>unknown,errorKey='found') {
  return async(args:any={})=>{
    let connection:ReturnType<typeof openStore>=null;
    try {
      if(args.run_id!==undefined && (typeof args.run_id!=='string'||!args.run_id.trim())) throw new Error('run_id must be a nonempty string');
      connection=openStore();if(!connection) return {[errorKey]:false,error:'no relay.db found; start a managed run first'};
      const run=pickRun(connection.store,args.run_id);if(!run)return {[errorKey]:false,error:'no run found'};
      return await action(connection.store,run,connection.db);
    }catch(error){return {[errorKey]:false,error:(error as Error).message};}finally{connection?.db.close();}
  };
}
export function getRelayTools() {
  const controls=(['pause','resume','stop'] as const).map(kind=>tool('relay_'+kind,
    `Persist a ${kind} request for a managed run. The supervisor confirms the resulting state; applied means the request was recorded.`,
    withRun((store,run)=>{
      if(terminal.has(run.state)||kind==='resume'&&run.state!=='PAUSED')return {applied:false,runId:run.runId,state:run.state,error:'incompatible run state'};
      const intent=new ControlIntentLog(store).append(run.runId,{pause:'pause_next_node',resume:'resume',stop:'stop_now'}[kind] as any);
      return {applied:true,runId:run.runId,state:run.state,intentId:intent.intentId,watermark:intent.watermark};
    },'applied')));
  return [tool('relay_status','Query persistent managed run state and pending requests.',withRun((store,run)=>({found:true,runId:run.runId,run:{...run,provider:run.model.provider,model:run.model.model,effort:run.model.effort},pendingIntents:store.listPendingIntents(run.runId)}))),
    ...controls,
    tool('relay_chain','List the managed session chain, including native Codex thread ids.',withRun((store,run)=>{
      const native=new Map(store.listEvents(run.runId,0).filter(e=>e.type==='codex_thread_created').map(e=>[e.sessionId,e.payload]));
      return {found:true,runId:run.runId,links:store.listChain(run.runId).map(l=>({...l,threadId:native.get(l.nextSessionId)?.threadId??null}))};
    })),
    tool('relay_materialize','Synchronize existing managed Codex sessions. Does not create workers or execute tasks.',withRun((store,run,db)=>store.transaction(()=>{
      if(db.prepare('SELECT 1 FROM codex_supervisors WHERE run_id=?').get(run.runId))return {applied:false,error:'Stop or safely pause and exit the supervisor before synchronizing sessions'};
      const events=store.listEvents(run.runId,0).filter(e=>e.type==='codex_thread_created');
      if(!events.length)return {applied:false,error:'No managed native Codex threads; legacy chains require explicit recovery'};
      const sessions=events.map(e=>syncSessionToPrimaryHome(String(e.payload.sourceHome),getCodexHome(),String(e.payload.threadId),run.workspacePath,String(e.payload.title??'')));
      return {applied:sessions.every(s=>s.durableCopyVerified&&s.visibilityVerified),runId:run.runId,sessions};
    }),'applied')),
    ...createCompactionTools().map(entry=>({...tool(entry.name,entry.description,async args=>entry.execute(args)),parameters:{...entry.parameters,additionalProperties:false}}))];
}

/** Admits only current owners. Hooks record evidence; the controller owns every transition. */
export class CodexHandoffHook {
  private callbacks:Array<(payload:any)=>unknown>=[];
  private ctx:any;
  private options:{dataDir?:string;store?:RunStore};
  constructor(ctx:any,options:{dataDir?:string;store?:RunStore}={}){this.ctx=ctx;this.options=options;}
  onTrigger(callback:(payload:any)=>unknown){this.callbacks.push(callback);}
  install(){this.ctx?.on?.('session/event',(session:any,event:any)=>this.processEvent(session,event).catch((e:any)=>console.error('[agent-relay] event observer:',e.message)));}
  async processEvent(session:any,event:any):Promise<boolean>{
    const sourceSessionId=session?.id??session?.sessionId??session?.threadId??event?.params?.threadId;
    if(!sourceSessionId||!event)return false;
    const eventType=event.type??event.method;
    const item=event.params?.item??event.item;
    const rawText=eventType==='item/completed'&&item?.type==='agentMessage'?item.text:
      eventType==='assistant/message'? (event.data?.message?.content??[]).map((p:any)=>p.text??'').join('\n'):'';
    const compaction=['compaction/start','thread/compacted','context/compaction'].includes(eventType);
    const marker=typeof rawText==='string'&&/HANDOFF_ACK_START|<<<AGENT_RELAY_HANDOFF>>>|【触发下一阶段交接】/.test(rawText);
    if(!marker&&!compaction)return false;
    const connection=this.options.store?null:openStore(this.options.dataDir);
    const store=this.options.store??connection?.store;if(!store)return false;
    let payload:any;
    try {
      const admitted=store.transaction(()=>{
        const run=store.listRuns().find(r=>r.state==='RUNNING'&&(r.currentSessionId===sourceSessionId||store.listEvents(r.runId,0).some(e=>e.type==='codex_thread_created'&&e.sessionId===r.currentSessionId&&e.payload.threadId===sourceSessionId)));
        if(!run?.currentSessionId)return false;
        const lease=store.getLeaseRow(run.workspaceKey);if(lease?.currentOwner!==run.currentSessionId||lease.epoch!==run.currentEpoch)return false;
        if(store.listPendingIntents(run.runId).length)return false;
        if(session?.epoch!==undefined&&session.epoch!==run.currentEpoch)return false;
        const reason=compaction?'compaction_observed':'marker_trigger';
        const token=createHash('sha256').update(JSON.stringify([sourceSessionId,run.currentEpoch,eventType,event.seq??event.params?.turnId??null,item?.id??null,rawText])).digest('hex');
        if(store.listEvents(run.runId,0).some(e=>e.type==='codex_trigger_observed'&&e.payload.token===token))return false;
        payload={sourceSessionId,ownerSessionId:run.currentSessionId,runId:run.runId,epoch:run.currentEpoch,reason,rawText,compaction,token};
        store.insertEvent({runId:run.runId,type:'codex_trigger_observed',severity:'record',sessionId:run.currentSessionId,payload});return true;
      });
      if(!admitted)return false;
    }finally{connection?.db.close();}
    for(const callback of this.callbacks)await callback(payload);
    return true;
  }
}
export function apply(ctx:any,options:any={}){
  const hook=new CodexHandoffHook(ctx,options);hook.install();
  ctx?.on?.('session/event',(session:any,event:any)=>{
    const file=process.env.AGENT_RELAY_EVENT_LOG;if(!file)return;
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.appendFileSync(file,JSON.stringify({source:'codex_event',sessionId:session?.id??session?.sessionId??session?.threadId,event})+'\n');
  });
  const register=(service:any)=>{for(const entry of getRelayTools())service?.register?.(entry);};
  if(ctx?.inject)ctx.inject(['tools'],(c:any)=>register(c.tools));else register(ctx?.tools);
  return hook;
}
export async function createRuntime({cwd,dataDir,codexBinPath,runner,runnerOptions={}}:any){
  if(typeof cwd!=='string'||!cwd)throw new TypeError('cwd is required');
  if(typeof dataDir!=='string'||!dataDir)throw new TypeError('dataDir is required');
  const processRunner=runner??new CodexProcessRunner({...runnerOptions,...(codexBinPath?{binPath:codexBinPath}:{}),cwd:runnerOptions.cwd??cwd});
  processRunner.setEnvironment({AGENT_RELAY_MANAGED_RUN:'controller'});
  const adapter=new CodexAdapter({...executionPolicyFromConfig(readConfig(runnerOptions.env?.CODEX_HOME??getCodexHome()).config,cwd),runner:processRunner});
  return {adapter,adapterName:'codex',createCoordinator:(deps:any)=>new CodexHandshakeCoordinator(deps.stateMachine,deps.leaseManager,deps.workspaceKey),shutdown:()=>adapter.shutdown()};
}
export function startMcpStdioServer(input:any=process.stdin,output:any=process.stdout){
  const entries=new Map(getRelayTools().map(t=>[t.name,t]));const lines=readline.createInterface({input});
  const send=(value:unknown)=>output.write(JSON.stringify(value)+'\n');
  lines.on('line',async(line:string)=>{
    let msg:any;try{msg=JSON.parse(line);}catch{send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});return;}
    if(msg.id===undefined)return;
    try {
      let result:any;
      if(msg.method==='initialize')result={protocolVersion:['2024-11-05','2025-03-26','2025-06-18'].includes(msg.params?.protocolVersion)?msg.params.protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'agent-relay-codex',version:pluginManifest.version}};
      else if(msg.method==='ping')result={};
      else if(msg.method==='tools/list')result={tools:[...entries.values()].map(t=>({name:t.name,description:t.description,inputSchema:t.parameters}))};
      else if(msg.method==='tools/call'){
        const entry=entries.get(msg.params?.name);if(!entry){send({jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'Unknown tool'}});return;}
        const args=msg.params?.arguments??{};
        const invalid=!args||Array.isArray(args)||typeof args!=='object'||Object.keys(args).some(k=>!Object.hasOwn(entry.parameters.properties,k))
          ||(entry.parameters.required??[]).some(k=>!Object.hasOwn(args,k))
          ||Object.entries(args).some(([k,v])=>entry.parameters.properties[k]?.type==='string'&&(typeof v!=='string'||!v.trim()));
        if(invalid)throw Object.assign(new Error('Invalid tool arguments'),{code:-32602});
        const value=await entry.execute(args);result={content:[{type:'text',text:JSON.stringify(value,null,2)}],isError:value.applied===false||value.found===false};
      }else{send({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'Method not found'}});return;}
      send({jsonrpc:'2.0',id:msg.id,result});
    }catch(error){send({jsonrpc:'2.0',id:msg.id,error:{code:(error as any).code??-32603,message:(error as Error).message}});}
  });return ()=>lines.close();
}
