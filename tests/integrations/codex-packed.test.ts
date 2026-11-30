import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const fixture=fileURLToPath(new URL('../fixtures/codex-lifecycle-server.mjs',import.meta.url));
test('packed Codex plugin: no repository dependency, eight MCP tools and authoritative stage outcomes from another cwd',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-packed-'));
  try {
    const npmCli=process.env.npm_execpath??path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
    const pack=spawnSync(process.execPath,[npmCli,'pack','--json','--pack-destination',root],{cwd:path.join(repo,'integrations/codex-package'),encoding:'utf8',windowsHide:true});
    assert.equal(pack.status,0,pack.stderr);const archive=JSON.parse(pack.stdout)[0];
    const unpack=spawnSync('tar',['-xf',path.join(root,archive.filename),'-C',root],{encoding:'utf8',windowsHide:true});assert.equal(unpack.status,0,unpack.stderr);
    const plugin=path.join(root,'package');const entry=path.join(plugin,'lib/index.js');
    const rpc=spawnSync(process.execPath,[entry,'--mcp-stdio'],{cwd:root,input:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})+'\n',encoding:'utf8',windowsHide:true,env:{...process.env,AGENT_RELAY_DATA_DIR:path.join(root,'missing')},timeout:10000});
    assert.equal(rpc.status,0,rpc.stderr);const messages=rpc.stdout.trim().split('\n').map(JSON.parse);assert.equal(messages[0].result.protocolVersion,'2025-03-26');assert.equal(messages[1].result.tools.length,8);
    const manifest=JSON.parse(fs.readFileSync(path.join(plugin,'.mcp.json'),'utf8'));assert.equal(manifest.mcpServers.agent_relay.cwd,'.');
    assert.ok(manifest.mcpServers.agent_relay.env_vars?.includes('AGENT_RELAY_DATA_DIR'), 'pass the configured dispatcher database directory to the MCP server');
    const {CodexRelayDispatcher}=await import(pathToFileURL(path.join(plugin,'lib/pipeline.js')).href);
    for(const mode of ['completed','failed','interrupted','timeout']){
      const workspace=path.join(root,mode);fs.mkdirSync(workspace);
      const dispatcher=new CodexRelayDispatcher(workspace,{dataDir:path.join(root,'data-'+mode),model:'gpt-6-luna',effort:'low',binPath:process.execPath,extraArgsPrefix:[fixture],env:{CODEX_HOME:root,MOCK_CODEX_MODE:mode},timeoutMs:200});
      const result=await dispatcher.runPipeline([{title:'first',prompt:'first'},{title:'second',prompt:'second'}]);
      assert.equal(result.state,mode==='completed'?'COMPLETED':'RECOVERY_REQUIRED');assert.equal(result.stages.length,mode==='completed'?2:1);
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
