import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import http from 'node:http';
import https from 'node:https';

export function readConfig(home:string) {
  const configPath=path.join(home,'config.toml');
  const config=fs.existsSync(configPath)?parse(fs.readFileSync(configPath,'utf8')):{};
  const provider=String(config.model_provider??'openai');
  const providers=config.model_providers as Record<string,any>|undefined;
  return {config,provider,model:String(config.model??'gpt-6-luna'),effort:String(config.model_reasoning_effort??'low'),baseUrl:providers?.[provider]?.base_url as string|undefined};
}
/** A pipeline shares one isolated home; every partial setup has an explicit cleanup path. */
export async function prepareCodexEnvironment(primaryHome:string,isolate:boolean,reuseManagedHome=false){
  const defaults=readConfig(primaryHome);
  let home=primaryHome;let bridge:Awaited<ReturnType<typeof startLocalHttpsBridge>>=null;
  try{
    if(isolate||reuseManagedHome){
      if(isolate)home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-relay-codex-home-'));
      const config={...defaults.config};delete config.mcp_servers;delete config.notify;delete config.marketplaces;
      if(defaults.baseUrl?.startsWith('https://')){
        bridge=await startLocalHttpsBridge(defaults.baseUrl);
        if(bridge)(config.model_providers as Record<string,any>)[defaults.provider].base_url=bridge.localBaseUrl;
      }
      fs.writeFileSync(path.join(home,'config.toml'),stringify(config));
      if(isolate)for(const file of ['auth.json'])if(fs.existsSync(path.join(primaryHome,file)))fs.copyFileSync(path.join(primaryHome,file),path.join(home,file));
    }
  }catch(error){bridge?.server.close();if(home!==primaryHome)fs.rmSync(home,{recursive:true,force:true});throw error;}
  return {home,defaults,async close(remove:boolean){
    if(bridge&&fs.existsSync(path.join(home,'config.toml'))){
      const retained=parse(fs.readFileSync(path.join(home,'config.toml'),'utf8'));
      (retained.model_providers as Record<string,any>)[defaults.provider].base_url=defaults.baseUrl;
      fs.writeFileSync(path.join(home,'config.toml'),stringify(retained));
    }
    if(bridge){bridge.server.closeAllConnections();await new Promise<void>(resolve=>bridge!.server.close(()=>resolve()));}
    if(remove&&home!==primaryHome)fs.rmSync(home,{recursive:true,force:true});
  }};
}

export function executionPolicyFromConfig(config:Record<string,any>,cwd:string){
  const sandbox=config.sandbox_mode??'workspace-write';const workspace=config.sandbox_workspace_write??{};
  let executionSandboxPolicy:Record<string,unknown>;
  if(sandbox==='read-only')executionSandboxPolicy={type:'readOnly',networkAccess:false};
  else if(sandbox==='danger-full-access')executionSandboxPolicy={type:'dangerFullAccess'};
  else if(sandbox==='workspace-write')executionSandboxPolicy={type:'workspaceWrite',writableRoots:[cwd,...(workspace.writable_roots??[]).map((p:string)=>path.resolve(cwd,p))],networkAccess:workspace.network_access??false,excludeTmpdirEnvVar:workspace.exclude_tmpdir_env_var??false,excludeSlashTmp:workspace.exclude_slash_tmp??false};
  else throw new Error('Unsupported configured sandbox mode: '+sandbox);
  return {executionSandboxPolicy,...(config.approval_policy?{approvalPolicy:String(config.approval_policy)}:{})};
}

export async function startLocalHttpsBridge(upstreamUrlStr: string): Promise<{ server: http.Server; localBaseUrl: string } | null> {
  try {
    const parsed = new URL(upstreamUrlStr);
    if (parsed.protocol !== 'https:') return null;
    const upstreamHost = parsed.hostname;
    const upstreamPort = parsed.port ? Number(parsed.port) : 443;

    const server = http.createServer((req, res) => {
      const headers = { ...req.headers, host: parsed.host };
      const proxyReq = https.request(
        {
          hostname: upstreamHost,
          port: upstreamPort,
          method: req.method,
          path: req.url,
          headers
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        }
        res.end(`Agent Relay TLS bridge error: ${err.message}`);
      });
      req.pipe(proxyReq);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    server.unref();

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      return null;
    }
    const basePath = parsed.pathname.replace(/\/$/, '');
    return {
      server,
      localBaseUrl: `http://127.0.0.1:${addr.port}${basePath}`
    };
  } catch {
    return null;
  }
}


export function getCodexHome(): string {return path.resolve(process.env.CODEX_HOME?.trim() || path.join(os.homedir(),'.codex'));}
export function readCodexConfigDefaults(home=getCodexHome()){const {config,...defaults}=readConfig(home);return defaults;}
