import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncSessionToPrimaryHome } from '../../packages/adapters/codex/src/session-sync.ts';
function setup() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-sync-unit-'));
  const source=path.join(root,'source'),primary=path.join(root,'primary');
  fs.mkdirSync(path.join(source,'sessions'),{recursive:true});fs.mkdirSync(primary);
  const file=path.join(source,'sessions','rollout-thread-one.jsonl');
  fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:'thread-one'}})+'\n');
  return {root,source,primary,file};
}
test('session sync: stale existing history cannot authorize source cleanup',()=>{
  const x=setup();try {
    for(const home of [x.source,x.primary]) {
      let db=new DatabaseSync(path.join(home,'state_5.sqlite'));
      db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT);INSERT INTO threads VALUES('thread-one','source');");db.close();
      db=new DatabaseSync(path.join(home,'thread_history_1.sqlite'));
      db.exec("CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT,PRIMARY KEY(thread_id,turn_id))");
      db.prepare('INSERT INTO thread_turns VALUES(?,?,?)').run('thread-one','turn-one',home===x.source?'completed':'inProgress');db.close();
    }
    const result=syncSessionToPrimaryHome(x.source,x.primary,'thread-one');
    assert.equal(result.visibilityVerified,false);assert.equal(result.retainedHome,x.source);
    assert.ok(result.errors.some(e=>e.includes('differs')));assert.ok(fs.existsSync(x.file));
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('session sync: publishes a verified copy but retains metadata not imported into the host',()=>{
  const x=setup();try {
    const result=syncSessionToPrimaryHome(x.source,x.primary,'thread-one');
    assert.equal(result.durableCopyVerified,true);assert.equal(result.visibilityVerified,false);
    assert.equal(result.retainedHome,x.source);assert.equal(fs.readFileSync(result.sessionFilePath!,'utf8'),fs.readFileSync(x.file,'utf8'));
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('session sync: incomplete JSONL never replaces a valid destination',()=>{
  const x=setup();try {
    fs.mkdirSync(path.join(x.primary,'sessions'));const dest=path.join(x.primary,'sessions',path.basename(x.file));fs.writeFileSync(dest,'original');
    fs.appendFileSync(x.file,'{"type":');
    const result=syncSessionToPrimaryHome(x.source,x.primary,'thread-one');
    assert.equal(result.durableCopyVerified,false);assert.equal(fs.readFileSync(dest,'utf8'),'original');assert.equal(result.retainedHome,x.source);
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
test('session sync: schema mismatch is explicit and does not lose the source row',()=>{
  const x=setup();try {
    let db=new DatabaseSync(path.join(x.source,'state_5.sqlite'));db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT);INSERT INTO threads VALUES('thread-one','source');");db.close();
    db=new DatabaseSync(path.join(x.primary,'state_5.sqlite'));db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,required_new_column TEXT NOT NULL)');db.close();
    const result=syncSessionToPrimaryHome(x.source,x.primary,'thread-one');assert.equal(result.durableCopyVerified,true);assert.equal(result.visibilityVerified,false);assert.equal(result.retainedHome,x.source);assert.ok(result.errors.some(e=>e.includes('NOT NULL')));
    assert.ok(fs.existsSync(x.file));
  }finally{fs.rmSync(x.root,{recursive:true,force:true});}
});
