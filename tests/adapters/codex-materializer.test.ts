import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexSessionMaterializer } from '../../packages/adapters/codex/src/materializer.ts';
const fixture = fileURLToPath(new URL('../fixtures/codex-lifecycle-server.mjs', import.meta.url));
for (const mode of ['timeout','failed','interrupted','early','missing_notification']) {
  test(`materializer: ${mode} produces an explicit turn outcome`, async () => {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'relay-mat-test-'));
    const old=process.env.CODEX_HOME;process.env.CODEX_HOME=home;
    try {
      const materializer=new CodexSessionMaterializer({binPath:process.execPath,extraArgsPrefix:[fixture],env:{MOCK_CODEX_MODE:mode}});
      const result=await materializer.materializeSession({workspacePath:home,title:'test',epoch:1,runId:'test',timeoutMs:mode==='missing_notification'?4000:100});
      assert.equal(result.outcome.status,['early','missing_notification'].includes(mode)?'completed':mode);
    } finally {if(old===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=old;fs.rmSync(home,{recursive:true,force:true});}
  });
}

test('materializer: both copy failures retain the only session original', async () => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'relay-sync-test-'));
  const ws=path.join(home,'workspace');fs.mkdirSync(path.join(ws,'.agent-relay'),{recursive:true});
  fs.writeFileSync(path.join(home,'sessions'),'blocked');fs.writeFileSync(path.join(ws,'.agent-relay','sessions'),'blocked');
  const old=process.env.CODEX_HOME;process.env.CODEX_HOME=home;
  let retained:string|undefined;
  try {
    const materializer=new CodexSessionMaterializer({binPath:process.execPath,extraArgsPrefix:[fixture],env:{MOCK_CODEX_PERSIST:'1'}});
    const result=await materializer.materializeSession({workspacePath:ws,title:'test',epoch:1,runId:'test',timeoutMs:500,isolateCodexHome:true});
    assert.ok(result.sessionFilePath && fs.existsSync(result.sessionFilePath),'returned path must still exist');
    retained=result.sync.retainedHome;
    assert.ok(retained && fs.existsSync(retained));assert.equal(result.sync.durableCopyVerified,false);
  } finally {if(old===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=old;if(retained)fs.rmSync(retained,{recursive:true,force:true});fs.rmSync(home,{recursive:true,force:true});}
});
