import path from 'node:path';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { computeSha256 } from '../../../protocol/src/index.ts';
import type { WorkspaceFingerprint } from '../../../protocol/src/types.ts';

export class WorkspaceSentinel {
  private workingDir: string;
  private excludedPaths:string[];

  constructor(workingDir: string,options:{excludedPaths?:string[]}={}) {
    this.workingDir = path.resolve(workingDir);
    this.excludedPaths=(options.excludedPaths??[]).map(p=>path.resolve(p));
  }

  public captureFingerprint(): WorkspaceFingerprint {
    let commitHash = 'UNKNOWN_COMMIT';
    try {
      commitHash = execSync('git rev-parse HEAD', {
        cwd: this.workingDir,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore']
      }).trim();
    } catch {
      // Non-git directory fallback
    }

    const untrackedFiles: string[] = [];
    const dirtyFiles: string[] = [];
    try {
      const statusOutput = execSync('git status --porcelain', {
        cwd: this.workingDir,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore']
      });

      const statusLines = statusOutput
        .split(/\r?\n/)
        .filter((l) => l.length >= 3);

      for (const line of statusLines) {
        const code = line.slice(0, 2);
        let file = line.slice(3).trim();
        if (file.startsWith('"') && file.endsWith('"')) {
          file = file.slice(1, -1);
        }
        if (code === '??') {
          untrackedFiles.push(file);
        } else {
          dirtyFiles.push(file);
        }
      }
    } catch {
      // Fallback
    }

    dirtyFiles.sort();
    untrackedFiles.sort();

    let files:string[];
    if(commitHash!=='UNKNOWN_COMMIT'){
      files=execSync('git ls-files -z --cached --others --exclude-standard',{cwd:this.workingDir,encoding:'utf8',stdio:['pipe','pipe','ignore']}).split('\0').filter(Boolean);
    }else{
      const walk=(dir:string):string[]=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>{
        if(['.git','.agent-relay','node_modules'].includes(e.name))return [];
        const file=path.join(dir,e.name);return e.isDirectory()?walk(file):[path.relative(this.workingDir,file).replaceAll('\\','/')];
      });
      files=walk(this.workingDir);
    }
    const contents=[...new Set(files)].filter(file=>!this.excludedPaths.some(excluded=>{
      const relative=path.relative(excluded,path.resolve(this.workingDir,file));return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));
    })).sort().map(file=>{
      const absolute=path.join(this.workingDir,file);
      if(!fs.existsSync(absolute))return [file,'DELETED'];
      const stat=fs.lstatSync(absolute);
      return [file,stat.isSymbolicLink()?computeSha256(fs.readlinkSync(absolute)):stat.isFile()?computeSha256(fs.readFileSync(absolute)): 'DIRECTORY'];
    });
    const treeHash = computeSha256(JSON.stringify({commitHash,contents}));
    return {
      commitHash,
      untrackedFiles,
      dirtyFiles,
      treeHash
    };
  }

  public captureBaseline(): WorkspaceFingerprint {
    return this.captureFingerprint();
  }

  public verifyIntegrity(expectedTreeHash: string): boolean {
    const current = this.captureFingerprint();
    return current.treeHash === expectedTreeHash;
  }

  public protectUntrackedChanges(baselineUntracked: string[] | WorkspaceFingerprint): boolean {
    const baseline = Array.isArray(baselineUntracked)
      ? baselineUntracked
      : baselineUntracked.untrackedFiles;
    const current = this.captureFingerprint();
    const currentSet = new Set(current.untrackedFiles);
    return baseline.every((file) => currentSet.has(file));
  }
}
