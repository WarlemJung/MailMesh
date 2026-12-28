import { keyCheck } from './key-check.js';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { EmailMessage } from '@mailmesh/core';

import {hashKey,deliveryFingerprint,queueFingerprint} from './idempotency.js';

type State = 'queued'|'processing'|'accepted'|'dead'|'uncertain';
type Row = Record<string, unknown>;
// Keep attempts monotonic as the ownership fence, even when a provider
// could not be contacted. Only actual processing attempts count towards DLQ.
export const attemptCount = (row:Row) => Number(row.attempts)-Number(row.deferrals??0);
const metadata = (row:Row) => ({
  jobId:String(row.id), state:String(row.state) as State, attempts:attemptCount(row),
  availableAt:Number(row.available_at), createdAt:Number(row.created_at),
  updatedAt:Number(row.updated_at), error:row.error === null ? null : String(row.error),
  providerMessageId:row.provider_message_id === null ? null : String(row.provider_message_id),
});
const now = () => Math.floor(Date.now()/1000);

/** Single-host durable queue; payload is encrypted and removed on terminal outcomes. */
export function openQueue(path:string, masterKey:Buffer) {
  const db=new DatabaseSync(path);
  const key=createHmac('sha256',masterKey).update('mailmesh/queue/payload/v1').digest();
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;");
    db.exec("CREATE TABLE IF NOT EXISTS email_jobs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scoped_key TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','processing','accepted','dead','uncertain')), payload TEXT, nonce TEXT, tag TEXT, attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT, provider_message_id TEXT, UNIQUE(project_id,scoped_key)); CREATE INDEX IF NOT EXISTS ix_email_jobs_ready ON email_jobs(state,available_at,created_at); CREATE INDEX IF NOT EXISTS ix_email_jobs_project ON email_jobs(project_id,state);");
    if(!db.prepare('PRAGMA table_info(email_jobs)').all().some(c=>c.name==='deferrals'))
      db.exec('ALTER TABLE email_jobs ADD COLUMN deferrals INTEGER NOT NULL DEFAULT 0');
  } catch(error) {db.close();throw error;}
  const aad=(projectId:string,id:string)=>Buffer.from(JSON.stringify([projectId,id]));
  return {
    masterCheck: keyCheck(db,masterKey,'ledger'),
    verifyLegacyPayloads() {
      let verified=false;
      for(const row of db.prepare('SELECT * FROM email_jobs WHERE payload IS NOT NULL').iterate()){
        this.decrypt(row);
        verified=true;
      }
      return verified;
    },
    enqueue(projectId:string,message:EmailMessage) {
      const fingerprint=queueFingerprint(masterKey,message);
      db.exec('BEGIN IMMEDIATE');
      try {
        const deliveryTable=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get();
        const delivery=deliveryTable?db.prepare('SELECT fingerprint,state,provider_id FROM deliveries WHERE key=?').get(hashKey(message.idempotencyKey)):undefined;
        if(delivery&&delivery.fingerprint!==deliveryFingerprint(message)){
          db.exec('COMMIT');return {kind:'conflict'} as const;
        }
        const existing=db.prepare('SELECT * FROM email_jobs WHERE project_id=? AND scoped_key=?').get(projectId,message.idempotencyKey);
        if(existing) {
          db.exec('COMMIT');
          return existing.fingerprint===fingerprint ? {kind:'ok',job:metadata(existing),replayed:true} as const : {kind:'conflict'} as const;
        }
        if(delivery&&delivery.state!=='accepted'){db.exec('COMMIT');return {kind:'pending'} as const;}
        if(delivery?.state==='accepted'){
          // Materialize only terminal metadata for a synchronous accepted replay.
          const id=randomUUID(),timestamp=now();
          db.prepare("INSERT INTO email_jobs(id,project_id,scoped_key,fingerprint,state,available_at,created_at,updated_at,provider_message_id) VALUES(?,?,?,?,'accepted',?,?,?,?)")
            .run(id,projectId,message.idempotencyKey,fingerprint,timestamp,timestamp,timestamp,delivery.provider_id!);
          const row=db.prepare('SELECT * FROM email_jobs WHERE id=?').get(id)!;
          db.exec('COMMIT');return {kind:'ok',job:metadata(row),replayed:true} as const;
        }
        const total=Number(db.prepare("SELECT count(*) AS n FROM email_jobs WHERE state IN ('queued','processing')").get()!.n);
        const scoped=Number(db.prepare("SELECT count(*) AS n FROM email_jobs WHERE project_id=? AND state IN ('queued','processing')").get(projectId)!.n);
        if(total>=1000||scoped>=100) {db.exec('COMMIT');return {kind:'full'} as const;}
        const id=randomUUID(), timestamp=now(), nonce=randomBytes(12);
        const cipher=createCipheriv('aes-256-gcm',key,nonce);
        cipher.setAAD(aad(projectId,id));
        const encrypted=Buffer.concat([cipher.update(JSON.stringify(message),'utf8'),cipher.final()]);
        db.prepare("INSERT INTO email_jobs(id,project_id,scoped_key,fingerprint,state,payload,nonce,tag,available_at,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?,?,?,?)")
          .run(id,projectId,message.idempotencyKey,fingerprint,encrypted.toString('base64'),nonce.toString('base64'),cipher.getAuthTag().toString('base64'),timestamp,timestamp,timestamp);
        const row=db.prepare('SELECT * FROM email_jobs WHERE id=?').get(id)!;
        db.exec('COMMIT');
        return {kind:'ok',job:metadata(row),replayed:false} as const;
      } catch(error) {db.exec('ROLLBACK');throw error;}
    },
    status(projectId:string,id:string) {
      const row=db.prepare('SELECT * FROM email_jobs WHERE project_id=? AND id=?').get(projectId,id);
      return row?metadata(row):null;
    },
    list(projectId:string) {
      return db.prepare('SELECT * FROM email_jobs WHERE project_id=? ORDER BY created_at DESC,id LIMIT 100').all(projectId).map(metadata);
    },
    take() {
      const timestamp=now();
      return db.prepare("UPDATE email_jobs SET state='processing',attempts=attempts+1,updated_at=? WHERE id=(SELECT id FROM email_jobs WHERE state='queued' AND available_at<=? ORDER BY available_at,created_at,id LIMIT 1) AND state='queued' RETURNING *").get(timestamp,timestamp);
    },
    decrypt(row:Row):EmailMessage {
      const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(String(row.nonce),'base64'));
      decipher.setAAD(aad(String(row.project_id),String(row.id)));
      decipher.setAuthTag(Buffer.from(String(row.tag),'base64'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(String(row.payload),'base64')),decipher.final()]).toString('utf8')) as EmailMessage;
    },
    defer(row:Row,error:string,delay:number) {
      const timestamp=now();
      const result=db.prepare(`UPDATE email_jobs SET state='queued',deferrals=deferrals+1,
        error=?,available_at=?,updated_at=? WHERE id=? AND state='processing' AND attempts=?`)
        .run(error,timestamp+delay,timestamp,String(row.id),Number(row.attempts));
      if(Number(result.changes)!==1) throw new Error('Queue reservation ownership lost');
    },
    quarantineUnreadable(row:Row) {
      // No network call was made. Preserve all ciphertext for offline repair.
      const result=db.prepare(`UPDATE email_jobs SET state='uncertain',error='payload_unreadable',
        updated_at=? WHERE id=? AND state='processing' AND attempts=?`)
        .run(now(),String(row.id),Number(row.attempts));
      if(Number(result.changes)!==1) throw new Error('Queue reservation ownership lost');
    },
    finish(row:Row,state:Exclude<State,'processing'>,error:string|null=null,providerMessageId:string|null=null,delay=0) {
      const timestamp=now();
      const result=db.prepare("UPDATE email_jobs SET state=?,error=?,provider_message_id=?,available_at=?,updated_at=?,payload=CASE WHEN ?='queued' THEN payload ELSE NULL END,nonce=CASE WHEN ?='queued' THEN nonce ELSE NULL END,tag=CASE WHEN ?='queued' THEN tag ELSE NULL END WHERE id=? AND state='processing' AND attempts=?")
        .run(state,error,providerMessageId,timestamp+delay,timestamp,state,state,state,String(row.id),Number(row.attempts));
      if(Number(result.changes)!==1) throw new Error('Queue reservation ownership lost');
    },
    cancelProject(projectId:string) {
      db.prepare("UPDATE email_jobs SET state='dead',error='project_deactivated',payload=NULL,nonce=NULL,tag=NULL,updated_at=? WHERE project_id=? AND state='queued'").run(now(),projectId);
    },
    ready(){return Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get('email_jobs'));},
    close(){db.close();},
  };
}

/** Offline only: caller must stop all MailMesh processes before invoking. */
export function recoverQueue(path:string) {
  const db=new DatabaseSync(path);
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_jobs'").get()) return 0;
    db.exec('BEGIN IMMEDIATE');
    try{
      // Crash after acceptance was persisted but before the queue's terminal update:
      // only an explicitly linked delivery can resolve the job without another send.
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get()&&
        db.prepare('PRAGMA table_info(deliveries)').all().some(c=>c.name==='job_id')){
        db.prepare(`UPDATE email_jobs SET state='accepted',error=NULL,payload=NULL,nonce=NULL,tag=NULL,
          provider_message_id=(SELECT provider_id FROM deliveries WHERE job_id=email_jobs.id AND state='accepted'),
          updated_at=? WHERE state='processing' AND EXISTS
          (SELECT 1 FROM deliveries WHERE job_id=email_jobs.id AND state='accepted' AND provider_id IS NOT NULL)`).run(now());
      }
      const uncertain=Number(db.prepare("UPDATE email_jobs SET state='uncertain',error='interrupted',payload=NULL,nonce=NULL,tag=NULL,updated_at=? WHERE state='processing'").run(now()).changes);
      db.exec('COMMIT');return uncertain;
    }catch(e){db.exec('ROLLBACK');throw e;}
  } finally {db.close();}
}
