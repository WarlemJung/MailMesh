import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {chmodSync,closeSync,copyFileSync,existsSync,fsyncSync,lstatSync,mkdirSync,mkdtempSync,openSync,readFileSync,readSync,readdirSync,realpathSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';

const files=['control.sqlite','ledger.sqlite'] as const;
const snapshotPattern=/^snapshot-\d{13}-[a-f0-9-]{36}$/;
type FileName=typeof files[number];
type FileInfo={size:number;sha256:string};
export type Snapshot={version:1;id:string;createdAt:string;files:Record<FileName,FileInfo>};
export type BackupConfig={directory:string;intervalSeconds:number;retain:number};
type Sources={controlDb:string;ledgerDb:string};

export function parseBackupConfig(env:NodeJS.ProcessEnv):BackupConfig|undefined{
  const directory=env.MAILMESH_BACKUP_DIR?.trim();
  if(!directory)return undefined;
  const intervalSeconds=Number(env.MAILMESH_BACKUP_INTERVAL_SECONDS??86400),retain=Number(env.MAILMESH_BACKUP_RETAIN??7);
  validateConfig({directory,intervalSeconds,retain});
  return {directory,intervalSeconds,retain};
}
function validateConfig(config:BackupConfig){
  if(!config.directory.trim()||!Number.isSafeInteger(config.intervalSeconds)||config.intervalSeconds<60||config.intervalSeconds>604800||
    !Number.isSafeInteger(config.retain)||config.retain<2||config.retain>90)throw Error('Invalid backup configuration');
}
function fsync(path:string){const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
function syncDirectory(path:string){if(process.platform!=='win32')fsync(path);}
function secureDir(path:string){
  mkdirSync(path,{recursive:true,mode:0o700});
  const info=lstatSync(path);
  if(!info.isDirectory()||info.isSymbolicLink()||(process.platform!=='win32'&&(info.mode&0o077)!==0))throw Error('Backup directory must be private (0700) and not a symlink');
}
function fileInfo(path:string):FileInfo{
  const info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink())throw Error('Not a regular backup file');
  const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(65536),fd=openSync(path,'r');
  try{let n;while((n=readSync(fd,buffer,0,buffer.length,null))>0)hash.update(buffer.subarray(0,n));}finally{closeSync(fd);}
  return {size:info.size,sha256:hash.digest('hex')};
}
function integrity(path:string,expected:FileName){
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const results=db.prepare('PRAGMA integrity_check').all();
    if(results.length!==1||results[0]?.integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)
      throw Error('SQLite integrity or foreign key check failed');
    const tables=expected==='control.sqlite'?['projects','project_keys','provider_accounts','providers','provider_credentials','webhook_secrets']:['deliveries','email_jobs','provider_attempts','webhook_events','reconciliation_audit'];
    if(tables.some(table=>!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)))throw Error('Unexpected database schema');
  }finally{db.close();}
}
function snapshotFile(source:string,target:string,expected:FileName){
  if(!statSync(source).isFile())throw Error('Source database is missing');
  const db=new DatabaseSync(source,{readOnly:true});
  try{db.exec('PRAGMA busy_timeout=3000');db.prepare('VACUUM INTO ?').run(target);}finally{db.close();}
  chmodSync(target,0o600);integrity(target,expected);fsync(target);
  return fileInfo(target);
}
function loadManifest(directory:string):Snapshot{
  if(!lstatSync(directory).isDirectory()||lstatSync(directory).isSymbolicLink())throw Error('Invalid snapshot directory');
  const path=join(directory,'manifest.json'),info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink()||info.size>4096)throw Error('Invalid manifest');
  const m=JSON.parse(readFileSync(path,'utf8')) as Snapshot;
  if(m.version!==1||!snapshotPattern.test(m.id)||!Number.isFinite(Date.parse(m.createdAt)))throw Error('Invalid manifest');
  for(const file of files){const f=m.files?.[file];if(!f||!Number.isSafeInteger(f.size)||f.size<=0||!/^[a-f0-9]{64}$/.test(f.sha256))throw Error('Invalid manifest file entry');}
  return m;
}
export function verifySnapshot(directory:string):Snapshot{
  const manifest=loadManifest(directory);
  for(const file of files){
    const path=join(directory,file),info=fileInfo(path),expected=manifest.files[file];
    if(info.size!==expected.size||info.sha256!==expected.sha256)throw Error('Backup checksum mismatch');
    integrity(path,file);
  }
  return manifest;
}

/** Single-process only: both VACUUM snapshots run synchronously without JS
 * interleaving writes. They capture any in-flight dispatch as uncertain on restore.
 * No raw WAL/main-file copying, exposed download or master key in the backup. */
export function createBackupManager(config:BackupConfig,sources:Sources){
  validateConfig(config);
  const root=resolve(config.directory);
  secureDir(root);
  if(realpathSync(sources.controlDb)===realpathSync(sources.ledgerDb))throw Error('Backup requires separate control and ledger files');
  const list=()=>readdirSync(root).filter(name=>snapshotPattern.test(name)).sort().reverse().flatMap(name=>{
    try{const manifest=loadManifest(join(root,name));return manifest.id===name?[manifest]:[];}catch{return [];}
  });
  let failure:string|null=null,lastAttempt:string|null=null;
  let consecutiveFailures=0;
  let lastVerified:Snapshot|undefined;
  // Verify the most recent usable backup on boot. Metrics reads should never
  // scan a whole SQLite database on the request thread.
  for(const snapshot of list()){
    try {lastVerified=verifySnapshot(join(root,snapshot.id));break;}
    catch {continue;}
  }
  function present(){
    return lastVerified && [...files,'manifest.json'].every(file=>existsSync(join(root,lastVerified!.id,file)));
  }
  function metrics(){
    const ageSeconds=lastVerified ? Math.max(0,Math.floor((Date.now()-Date.parse(lastVerified.createdAt))/1000)) : null;
    const stale=!present() || ageSeconds===null || ageSeconds>config.intervalSeconds+60;
    return {enabled:true,ageSeconds,consecutiveFailures,stale,alert:stale||consecutiveFailures>=2};
  }
  function create(){
    lastAttempt=new Date().toISOString();
    const id='snapshot-'+String(Date.now()).padStart(13,'0')+'-'+randomUUID();
    const destination=join(root,id);
    let temporary:string|undefined;
    try{
      temporary=mkdtempSync(join(root,'.partial-'));
      const manifest:Snapshot={version:1,id,createdAt:lastAttempt,files:{
        'control.sqlite':snapshotFile(sources.controlDb,join(temporary,'control.sqlite'),'control.sqlite'),
        'ledger.sqlite':snapshotFile(sources.ledgerDb,join(temporary,'ledger.sqlite'),'ledger.sqlite'),
      }};
      const path=join(temporary,'manifest.json');writeFileSync(path,JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});
      fsync(path);syncDirectory(temporary);renameSync(temporary,destination);syncDirectory(root);
      // Only rotate completed, structurally valid snapshots that we created.
      for(const snapshot of list().slice(config.retain)){
        // Do not follow symlinks or touch directories with unexpected contents.
        const dir=join(root,snapshot.id);
        if(readdirSync(dir).sort().join(',')==='control.sqlite,ledger.sqlite,manifest.json')rmSync(dir,{recursive:true});
      }
      syncDirectory(root);
      lastVerified=manifest;
      consecutiveFailures=0;
      failure=null;
      return manifest;
    }catch(error){
      failure='backup_failed';
      consecutiveFailures++;
      if(temporary)rmSync(temporary,{recursive:true,force:true});
      throw error;
    }
  }
  return {create,metrics,due:()=>!lastVerified||!present()||Date.now()-Date.parse(lastVerified.createdAt)>=config.intervalSeconds*1000,
    status:()=>({...metrics(),intervalSeconds:config.intervalSeconds,retain:config.retain,lastAttempt,lastError:failure,snapshots:list()})};
}

/** Restore only to a NEW private directory. Never replace live DBs. All queued
 * jobs are quarantined: a job queued at snapshot time may have sent afterwards. */
export function restoreSnapshot(snapshotDir:string,targetDir:string){
  const manifest=verifySnapshot(snapshotDir),target=resolve(targetDir);
  mkdirSync(target,{mode:0o700}); // deliberately not recursive: existing target fails
  try{
    writeFileSync(join(target,'RESTORE_REVIEW_REQUIRED'),'Review provider records and revoked credentials before starting MailMesh.\n',{mode:0o600,flag:'wx'});
    for(const file of files){
      const destination=join(target,file);copyFileSync(join(snapshotDir,file),destination);chmodSync(destination,0o600);
      const info=fileInfo(destination);
      if(info.sha256!==manifest.files[file].sha256||info.size!==manifest.files[file].size)throw Error('Restored copy failed checksum');
    }
    const ledger=new DatabaseSync(join(target,'ledger.sqlite'));
    let quarantined=0;
    try{
      ledger.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE;');
      ledger.exec("UPDATE deliveries SET state='uncertain' WHERE state='processing'; UPDATE provider_attempts SET state='uncertain',finished_at=unixepoch() WHERE state='processing';");
      // A persisted accepted dispatch proves acceptance even if the queue update did not finish.
      ledger.exec("UPDATE email_jobs SET state='accepted',error=NULL,payload=NULL,nonce=NULL,tag=NULL,provider_message_id=(SELECT provider_id FROM deliveries WHERE job_id=email_jobs.id AND state='accepted'),updated_at=unixepoch() WHERE state='processing' AND EXISTS(SELECT 1 FROM deliveries WHERE job_id=email_jobs.id AND state='accepted' AND provider_id IS NOT NULL)");
      quarantined=Number(ledger.prepare("UPDATE email_jobs SET state='uncertain',error='restore_review_required',payload=NULL,nonce=NULL,tag=NULL,updated_at=unixepoch() WHERE state IN ('queued','processing')").run().changes);
      ledger.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE);');
    }catch(error){try{ledger.exec('ROLLBACK');}catch{}throw error;}finally{ledger.close();}
    for(const file of files){integrity(join(target,file),file);fsync(join(target,file));}
    fsync(join(target,'RESTORE_REVIEW_REQUIRED'));syncDirectory(target);syncDirectory(dirname(target));
    return {snapshotId:manifest.id,quarantined,reviewRequired:true};
  }catch(error){rmSync(target,{recursive:true,force:true});throw error;}
}
export function assertRestoreReviewed(sources:Sources){
  for(const path of [sources.controlDb,sources.ledgerDb])if(existsSync(join(dirname(resolve(path)),'RESTORE_REVIEW_REQUIRED')))throw Error('Restored database requires offline review before startup');
}
