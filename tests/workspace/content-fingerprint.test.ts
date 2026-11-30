import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorkspaceSentinel} from '../../packages/controller/src/workspace/sentinel.ts';
test('handoff fingerprint: changing existing file bytes changes the workspace hash outside Git',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-fingerprint-'));
  try{const file=path.join(root,'proof.txt');fs.writeFileSync(file,'first');const sentinel=new WorkspaceSentinel(root);const before=sentinel.captureFingerprint();fs.writeFileSync(file,'second');assert.notEqual(sentinel.captureFingerprint().treeHash,before.treeHash);}finally{fs.rmSync(root,{recursive:true,force:true});}
});
