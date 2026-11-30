import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {RelayDatabase} from '../../packages/controller/src/run/db.ts';
import {RunStore} from '../../packages/controller/src/run/store.ts';
import {normalizeWorkspaceKey} from '../../packages/controller/src/workspace/key.ts';
test('legacy Codex: constant workspace keys are backed up and migrated without completing old runs',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-legacy-'));const file=path.join(root,'relay.db');
  try{
    let db=new RelayDatabase({dbPath:file});let store=new RunStore(db);store.insertRun({runId:'old',workspaceKey:'ws-relay-codex',workspacePath:root,goal:'old',state:'RUNNING',unitCount:2});db.close();
    db=new RelayDatabase({dbPath:file});store=new RunStore(db);assert.equal(store.getRun('old')!.workspaceKey,normalizeWorkspaceKey(root));assert.equal(store.getRun('old')!.state,'RECOVERY_REQUIRED');assert.ok(fs.readdirSync(root).some(f=>f.includes('.legacy-backup-')));db.close();
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
