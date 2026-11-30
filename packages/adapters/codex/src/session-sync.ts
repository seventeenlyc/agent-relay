import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface SessionSyncResult {
  threadId: string;
  sessionFilePath: string | null;
  sourceHome: string;
  sourceFilePath: string | null;
  durableCopyVerified: boolean;
  visibilityVerified: boolean;
  retainedHome: string | null;
  errors: string[];
}

export function findSessionJsonlFile(root: string, threadId: string): string | null {
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) return full;
    }
  }
  return null;
}

function publishCopy(source: string, dest: string): void {
  const data = fs.readFileSync(source);
  const lines = data.toString('utf8').trim().split(/\r?\n/);
  if (!data.length) throw new Error('empty session rollout');
  for (const line of lines) if (line.trim()) JSON.parse(line);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temporary = dest + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, data);
    const hash = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
    if (hash(fs.readFileSync(temporary)) !== hash(data)) throw new Error('session copy hash mismatch');
    fs.renameSync(temporary, dest);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

// Version-sensitive compatibility is isolated here. Never fabricate a thread row
// or replace the Desktop global-state file. Failed imports retain the source home.
function importDatabases(sourceHome: string, primaryHome: string, threadId: string, rolloutPath: string, title?: string): string[] {
  const errors: string[] = [];
  for (const [file, tables, key] of [
    ['state_5.sqlite', ['threads'], 'id'],
    ['thread_history_1.sqlite', ['thread_turns', 'thread_items', 'thread_history_projection_state', 'thread_realtime_items', 'thread_history_entries', 'thread_history_meta'], 'thread_id']
  ] as const) {
    const srcPath = path.join(sourceHome, file), dstPath = path.join(primaryHome, file);
    if (!fs.existsSync(srcPath)) { if (file === 'state_5.sqlite') errors.push('source thread index unavailable'); continue; }
    if (!fs.existsSync(dstPath)) { errors.push(`primary ${file} unavailable; retained source for host import`); continue; }
    let src: DatabaseSync | undefined, dst: DatabaseSync | undefined;
    try {
      src = new DatabaseSync(srcPath, { readOnly: true });
      dst = new DatabaseSync(dstPath);
      src.exec('PRAGMA busy_timeout=1000'); dst.exec('PRAGMA busy_timeout=1000');
      const backup=path.join(sourceHome,file+'.primary-backup.sqlite');
      if(!fs.existsSync(backup))dst.exec("VACUUM INTO '"+backup.replaceAll("'","''")+"'");
      dst.exec('BEGIN IMMEDIATE');
      for (const table of tables) {
        const sourceCols = src.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[];
        if (!sourceCols.length) continue;
        const destCols = dst.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[];
        if (!destCols.length) throw new Error(`unsupported primary table ${table}`);
        const columns = sourceCols.map(c=>c.name).filter(c=>destCols.some(d=>d.name===c));
        const rows = src.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(threadId);
        if (table==='threads' && !rows.length) throw new Error('source thread row unavailable');
        for (const row of rows) {
          if (table==='threads') {
            row.rollout_path=rolloutPath;
            if (title) {row.title=title;if(columns.includes('name'))row.name=title;}
          }
          const q = (s:string) => '"'+s.replaceAll('"','""')+'"';
          const inserted=dst.prepare(`INSERT INTO ${table} (${columns.map(q).join(',')}) VALUES (${columns.map(()=>'?').join(',')}) ON CONFLICT DO NOTHING`).run(...columns.map(c=>row[c]));
          if(!Number(inserted.changes)){
            const keys=(destCols as Array<{name:string;pk?:number}>).filter(c=>c.pk).map(c=>c.name);
            if(!keys.length||!dst.prepare(`SELECT 1 FROM ${table} WHERE ${keys.map(k=>q(k)+'=?').join(' AND ')}`).get(...keys.map(k=>row[k])))throw new Error(`Thread import skipped without matching primary key: ${table}`);
            const existing=dst.prepare(`SELECT * FROM ${table} WHERE ${keys.map(k=>q(k)+'=?').join(' AND ')}`).get(...keys.map(k=>row[k]))!;
            const compared=table==='threads'?columns.filter(c=>!['title','name'].includes(c)):columns;
            if(compared.some(c=>Buffer.isBuffer(row[c])&&Buffer.isBuffer(existing[c])?!row[c].equals(existing[c]):row[c]!==existing[c]))throw new Error(`Existing primary row differs from finalized source: ${table}; retained original`);
          }
        }
        if(table==='threads'&&!dst.prepare('SELECT id FROM threads WHERE id=?').get(threadId))throw new Error('Primary thread row not imported');
      }
      dst.exec('COMMIT');
    } catch (error) {
      try { dst?.exec('ROLLBACK'); } catch {}
      errors.push(`${file}: ${(error as Error).message}`);
    } finally { src?.close();dst?.close(); }
  }
  return errors;
}

export function syncSessionToPrimaryHome(sourceHome: string, primaryHome: string, threadId: string, workspacePath?: string, title?: string): SessionSyncResult {
  const same = path.resolve(sourceHome)===path.resolve(primaryHome);
  const source = findSessionJsonlFile(path.join(sourceHome,'sessions'),threadId);
  const result: SessionSyncResult = {threadId,sourceHome,sourceFilePath:source,sessionFilePath:source,durableCopyVerified:false,visibilityVerified:false,retainedHome:same?null:sourceHome,errors:[]};
  if (!source) { result.errors.push('session rollout unavailable'); return result; }
  if (same) {
    try {
      const lines=fs.readFileSync(source,'utf8').trim().split(/\r?\n/);if(!lines[0])throw new Error('empty rollout');lines.forEach(line=>JSON.parse(line));
      result.durableCopyVerified=true;
      const dbPath=path.join(primaryHome,'state_5.sqlite');
      if(fs.existsSync(dbPath)) {const db=new DatabaseSync(dbPath,{readOnly:true});try {result.visibilityVerified=Boolean(db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId));}finally{db.close();}}
      if(!result.visibilityVerified)result.errors.push('primary thread index entry unavailable');
    }catch(error){result.errors.push((error as Error).message);}
    return result;
  }
  const rel = path.relative(path.join(sourceHome,'sessions'),source);
  const destinations = [path.join(primaryHome,'sessions',rel)];
  if (workspacePath) destinations.push(path.join(workspacePath,'.agent-relay','sessions',rel));
  let primaryCopy = false;
  for (const dest of destinations) {
    try { publishCopy(source,dest);result.sessionFilePath=dest;result.durableCopyVerified=true;primaryCopy=dest===destinations[0];break; }
    catch(error) { result.errors.push(`${dest}: ${(error as Error).message}`); }
  }
  if (primaryCopy) {
    const indexErrors = importDatabases(sourceHome,primaryHome,threadId,result.sessionFilePath!,title);
    result.errors.push(...indexErrors);result.visibilityVerified=indexErrors.length===0;
    if (result.visibilityVerified && title) {
      try {
        const index=path.join(primaryHome,'session_index.jsonl');
        const indexed=fs.existsSync(index)&&fs.readFileSync(index,'utf8').split(/\r?\n/).filter(Boolean).some(line=>JSON.parse(line).id===threadId);
        if(!indexed)fs.appendFileSync(index,JSON.stringify({id:threadId,thread_name:title,updated_at:new Date().toISOString()})+'\n');
      }
      catch(error) {result.visibilityVerified=false;result.errors.push((error as Error).message);}
    }
  }
  if (result.durableCopyVerified && result.visibilityVerified) result.retainedHome=null;
  return result;
}
