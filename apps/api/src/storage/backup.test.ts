import {describe,it,expect,vi,afterEach} from 'vitest';
import {renameSync,mkdtempSync,rmSync,readFileSync,writeFileSync,readdirSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {buildApp} from '../http/app.js';
import {attachManagedRoutes} from '../http/managed.js';
import {createBackupManager,verifySnapshot,restoreSnapshot,assertRestoreReviewed,parseBackupConfig} from './backup.js';
const dirs:string[]=[],apps:ReturnType<typeof buildApp>[]=[];
const admin='test-admin-key-not-for-production-backup';
const headers={authorization:'Bearer '+admin};
afterEach(async()=>{for(const app of apps.splice(0))await app.close();vi.useRealTimers();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
async function setup(enable=true){
  const dir=mkdtempSync(join(tmpdir(),'mm-backup-'));dirs.push(dir);
  const backup={directory:join(dir,'backup'),retain:2,intervalSeconds:60};
  const options={controlDb:join(dir,'control.sqlite'),ledgerDb:join(dir,'ledger.sqlite'),masterKey:randomBytes(32).toString('base64url'),adminKey:admin};
  const send=vi.fn(async()=>({accepted:true,providerMessageId:'fake-provider-id'}));
  const app=buildApp();apps.push(app);attachManagedRoutes(app,{...options,...(enable?{backup}:{}),adapterFactory:()=>({id:'stub',send})});
  await app.ready();
  return {dir,backup,options,app,send};
}
describe('verified backup and offline restoration',()=>{
  it('creates on startup and on demand, rotates complete pairs, restores keys and quarantines queued jobs',async()=>{
    const s=await setup();
    const list=()=>s.app.inject({url:'/v1/admin/backups',headers});
    expect((await list()).json().snapshots).toHaveLength(1);
    expect((await s.app.inject('/v1/admin/backups')).statusCode).toBe(401);
    const project=(await s.app.inject({method:'POST',url:'/v1/admin/projects',headers,payload:{name:'restored-project'}})).json();
    const key=(await s.app.inject({method:'POST',url:'/v1/admin/projects/'+project.id+'/keys',headers,payload:{name:'restore-test'}})).json().token;
    await s.app.inject({method:'POST',url:'/v1/admin/projects/'+project.id+'/providers',headers,payload:{kind:'resend',priority:0,token:'private-test-provider-token'}});
    const payload={from:'sender@example.org',to:['recipient@example.org'],subject:'test',text:'safe',idempotencyKey:'queued-at-backup'};
    const queued=await s.app.inject({method:'POST',url:'/v1/email-jobs',headers:{authorization:'Bearer '+key},payload});
    expect(queued.statusCode).toBe(202);
    const db=new DatabaseSync(s.options.ledgerDb);
    db.prepare('UPDATE email_jobs SET available_at=unixepoch()+3600 WHERE id=?').run(queued.json().jobId);db.close();
    const backup=await s.app.inject({method:'POST',url:'/v1/admin/backups',headers});
    expect(backup.statusCode).toBe(201);const latest=backup.json();
    const snapshot=join(s.backup.directory,latest.id);
    expect(verifySnapshot(snapshot).id).toBe(latest.id);
    expect(JSON.stringify(latest)).not.toContain(s.dir);expect(JSON.stringify(latest)).not.toContain(s.options.masterKey);
    if(process.platform!=='win32')expect(statSync(join(snapshot,'ledger.sqlite')).mode&0o777).toBe(0o600);
    const target=join(s.dir,'restored');
    expect(restoreSnapshot(snapshot,target)).toMatchObject({quarantined:1,reviewRequired:true});
    expect(()=>restoreSnapshot(snapshot,target)).toThrow();
    expect(()=>assertRestoreReviewed({controlDb:join(target,'control.sqlite'),ledgerDb:join(target,'ledger.sqlite')})).toThrow();
    const restored=new DatabaseSync(join(target,'ledger.sqlite'),{readOnly:true});
    expect(restored.prepare('SELECT state,error,payload FROM email_jobs').get()).toMatchObject({state:'uncertain',error:'restore_review_required',payload:null});restored.close();
    rmSync(join(target,'RESTORE_REVIEW_REQUIRED')); // explicit review in isolated test fixture
    const app=buildApp();apps.push(app);attachManagedRoutes(app,{...s.options,controlDb:join(target,'control.sqlite'),ledgerDb:join(target,'ledger.sqlite'),adapterFactory:()=>({id:'stub',send:s.send})});
    const status=await app.inject({url:'/v1/email-jobs/'+queued.json().jobId,headers:{authorization:'Bearer '+key}});
    expect(status.statusCode).toBe(200);expect(status.json().state).toBe('uncertain');
    const duplicate=await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key},payload});
    expect(duplicate.statusCode).toBe(409);expect(s.send).not.toHaveBeenCalled();
    const third=await s.app.inject({method:'POST',url:'/v1/admin/backups',headers});expect(third.statusCode).toBe(201);
    expect((await list()).json().snapshots).toHaveLength(2);
    expect(readdirSync(s.backup.directory).filter(n=>n.startsWith('snapshot-'))).toHaveLength(2);
  });
  it('refuses tampered snapshots and leaves no partially restored directory',async()=>{
    const s=await setup();const snapshot=(await s.app.inject({url:'/v1/admin/backups',headers})).json().snapshots[0];
    const path=join(s.backup.directory,snapshot.id),file=join(path,'ledger.sqlite');
    const bytes=readFileSync(file);bytes[100]=((bytes[100]??0)+1)%256;writeFileSync(file,bytes);
    expect(()=>verifySnapshot(path)).toThrow('checksum');const target=join(s.dir,'bad-restore');
    expect(()=>restoreSnapshot(path,target)).toThrow();expect(existsSync(target)).toBe(false);
  });
  it('keeps previous backups when a new snapshot fails and does not leave partial directories',async()=>{
    const s=await setup();await s.app.close();apps.splice(apps.indexOf(s.app),1);
    const manager=createBackupManager(s.backup,s.options);
    rmSync(s.options.ledgerDb);expect(()=>manager.create()).toThrow();
    expect(manager.metrics()).toMatchObject({alert:false,consecutiveFailures:1});
    expect(()=>manager.create()).toThrow();
    expect(manager.metrics()).toMatchObject({alert:true,consecutiveFailures:2});
    expect(manager.status().snapshots).toHaveLength(1);expect(manager.status().lastError).toBe('backup_failed');
    expect(readdirSync(s.backup.directory).some(n=>n.startsWith('.partial-'))).toBe(false);
  });
  it('schedules another snapshot after the configured interval and skips when current',async()=>{
    vi.useFakeTimers({toFake:['Date','setInterval','clearInterval']});
    const s=await setup();
    await vi.advanceTimersByTimeAsync(59999);
    expect(readdirSync(s.backup.directory).filter(n=>n.startsWith('snapshot-'))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(readdirSync(s.backup.directory).filter(n=>n.startsWith('snapshot-'))).toHaveLength(2);
  });
  it('reports disabled configuration and validates retention/interval',async()=>{
    const s=await setup(false);
    expect((await s.app.inject({url:'/v1/admin/backups',headers})).json()).toEqual({enabled:false,snapshots:[]});
    expect((await s.app.inject({method:'POST',url:'/v1/admin/backups',headers})).statusCode).toBe(409);
    expect(parseBackupConfig({})).toBeUndefined();
    expect(()=>parseBackupConfig({MAILMESH_BACKUP_DIR:s.dir,MAILMESH_BACKUP_RETAIN:'0'})).toThrow();
    expect(()=>parseBackupConfig({MAILMESH_BACKUP_DIR:s.dir,MAILMESH_BACKUP_INTERVAL_SECONDS:'5'})).toThrow();
  });
  it('reports stale snapshots and consecutive failures independently of readiness',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const s=await setup();
    const metrics=async()=>(await s.app.inject({url:'/v1/admin/metrics',headers})).json().backup;
    expect(await metrics()).toMatchObject({enabled:true,ageSeconds:0,alert:false});
    vi.setSystemTime(Date.now()+121000);
    expect(await metrics()).toMatchObject({stale:true,ageSeconds:121,alert:true});
    const create=()=>s.app.inject({method:'POST',url:'/v1/admin/backups',headers});
    expect((await create()).statusCode).toBe(201);
    renameSync(s.backup.directory,s.backup.directory+'-offline');
    for(let n=1;n<=2;n++){
      expect((await create()).statusCode).toBe(503);
      expect(await metrics()).toMatchObject({consecutiveFailures:n,alert:true,stale:true});
    }
    expect((await s.app.inject('/ready')).statusCode).toBe(200);
    renameSync(s.backup.directory+'-offline',s.backup.directory);
    expect((await create()).statusCode).toBe(201);
    expect(await metrics()).toMatchObject({consecutiveFailures:0,stale:false,alert:false});
  });
});
