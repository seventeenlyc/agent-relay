import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { executionPolicyFromConfig, prepareCodexEnvironment } from '../../packages/adapters/codex/src/environment.ts';

test('environment: preserves configured sandbox, approval, network and additional roots', () => {
  const cwd = path.resolve('workspace');
  assert.deepEqual(executionPolicyFromConfig({sandbox_mode:'read-only',approval_policy:'on-request'},cwd),{
    executionSandboxPolicy:{type:'readOnly',networkAccess:false},approvalPolicy:'on-request'
  });
  const result = executionPolicyFromConfig({sandbox_mode:'workspace-write',sandbox_workspace_write:{writable_roots:['../shared'],network_access:false,exclude_tmpdir_env_var:true}},cwd);
  assert.deepEqual(result.executionSandboxPolicy,{type:'workspaceWrite',writableRoots:[cwd,path.resolve(cwd,'../shared')],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:false});
  assert.deepEqual(executionPolicyFromConfig({sandbox_mode:'danger-full-access'},cwd).executionSandboxPolicy,{type:'dangerFullAccess'});
  assert.throws(()=>executionPolicyFromConfig({sandbox_mode:'unknown'},cwd),/Unsupported/);
});

test('environment: retained HTTPS home restores upstream and recreates bridge on restart', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-env-test-'));
  let retained:string|undefined;
  try {
    fs.writeFileSync(path.join(root,'config.toml'),'model_provider = "test"\n[model_providers.test]\nbase_url = "https://example.com/v1"\n');
    const first=await prepareCodexEnvironment(root,true);retained=first.home;
    const base=()=>((parse(fs.readFileSync(path.join(retained!,'config.toml'),'utf8')).model_providers as any).test.base_url);
    const oldBridge=base();assert.match(oldBridge,/^http:\/\/127\.0\.0\.1:/);
    await first.close(false);assert.equal(base(),'https://example.com/v1');
    const restarted=await prepareCodexEnvironment(retained,false,true);
    assert.match(base(),/^http:\/\/127\.0\.0\.1:/);assert.notEqual(base(),oldBridge);
    await restarted.close(false);assert.equal(base(),'https://example.com/v1');
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
    if(retained)fs.rmSync(retained,{recursive:true,force:true});
  }
});
