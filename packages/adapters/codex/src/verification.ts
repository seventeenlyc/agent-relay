import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputLedger } from '../../../controller/src/inputs/ledger.ts';
import { TaskGraph } from '../../../controller/src/tasks/graph.ts';
import { WorkspaceSentinel } from '../../../controller/src/workspace/sentinel.ts';
import { computeSha256 } from '../../../protocol/src/index.ts';

export function verifyStoredHandoff(dbPath:string,runId:string,handoffId:string){
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try{
    const run=db.prepare('SELECT workspace_path FROM runs WHERE run_id=?').get(runId) as any;
    const handoff=db.prepare('SELECT manifest_path,manifest_hash FROM handoffs WHERE run_id=? AND handoff_id=?').get(runId,handoffId) as any;
    if(!run||!handoff?.manifest_path)throw new Error('Published handoff not found');
    const bytes=fs.readFileSync(handoff.manifest_path,'utf8');if(computeSha256(bytes)!==handoff.manifest_hash)throw new Error('Manifest hash mismatch');
    const manifest=JSON.parse(bytes);
    const records=db.prepare('SELECT * FROM input_ledger WHERE run_id=? ORDER BY seq').all(runId).map((r:any)=>({inputId:r.input_id,source:r.source,timestamp:r.created_at,rawContent:r.raw_content,sha256Hash:r.sha256_hash,supersedesId:r.supersedes_id??undefined,metadata:r.metadata?JSON.parse(r.metadata):undefined}));
    const ledger=new InputLedger();ledger.restoreFrom(records as any);
    const snapshot=db.prepare('SELECT snapshot_json,snapshot_hash FROM task_snapshots WHERE run_id=? ORDER BY seq DESC LIMIT 1').get(runId) as any;
    const graph=new TaskGraph();graph.restoreFrom(JSON.parse(snapshot.snapshot_json));
    const dataDir=path.dirname(dbPath);const sameDataRoot=path.resolve(dataDir)===path.resolve(run.workspace_path);
    const sentinel=new WorkspaceSentinel(run.workspace_path,{excludedPaths:sameDataRoot?[dbPath,dbPath+'-wal',dbPath+'-shm',path.join(dataDir,runId)]:[dataDir]});
    const hashes={verifiedInputHeadHash:ledger.getHeadHash(),verifiedTaskSnapshotHash:graph.computeSnapshotHash(),verifiedWorkspaceHash:sentinel.captureFingerprint().treeHash};
    if(hashes.verifiedInputHeadHash!==manifest.inputLedgerHeadHash||hashes.verifiedTaskSnapshotHash!==manifest.taskSnapshotHash||hashes.verifiedWorkspaceHash!==manifest.workspaceFingerprint.treeHash)throw new Error('Handoff contents changed; execution must remain read-only');
    return hashes;
  }finally{db.close();}
}
