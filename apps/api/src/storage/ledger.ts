import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { ProviderConfig } from '../control/store.js';
import type { EmailMessage } from '@mailmesh/core';

import {hashKey as hash,deliveryFingerprint as fingerprint,queueFingerprint} from './idempotency.js';

export function openLedger(path: string,masterKey?:Buffer) {
  const db = new DatabaseSync(path);
  try { db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS usage_scopes (
      scope TEXT PRIMARY KEY, minute INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, day INTEGER NOT NULL DEFAULT 0,
      recipients INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS account_monthly_usage (
      scope TEXT PRIMARY KEY, month TEXT NOT NULL, recipients INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_attempts (
      id TEXT PRIMARY KEY, claim_id TEXT NOT NULL, project_id TEXT NOT NULL,
      provider_id TEXT NOT NULL, account_id TEXT NOT NULL, credential_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('processing','accepted','rejected','uncertain')),
      upstream_status INTEGER, upstream_message_id TEXT,
      started_at INTEGER NOT NULL DEFAULT (unixepoch()), finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ix_attempts_project ON provider_attempts(project_id,started_at);
    CREATE TABLE IF NOT EXISTS provider_usage (
      id TEXT PRIMARY KEY, day INTEGER NOT NULL, recipients INTEGER NOT NULL,
      attempts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      provider_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS reconciliation_audit (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, key_hash TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('accepted','not_accepted')),
      provider_id TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS ix_reconciliation_project ON reconciliation_audit(project_id, created_at);
  `);
    // Atomic, backwards-compatible migration. Pre-upgrade pending rows are uncertain,
    // never automatically released or retried.
    db.exec('BEGIN IMMEDIATE');
    try {
      const columns = db.prepare('PRAGMA table_info(deliveries)').all();
      if (!columns.some(c => c.name === 'attempt_id'))
        db.exec('ALTER TABLE deliveries ADD COLUMN attempt_id TEXT');
      if (!columns.some(c => c.name === 'state')) {
        db.exec("ALTER TABLE deliveries ADD COLUMN state TEXT NOT NULL DEFAULT 'uncertain'");
        db.exec("UPDATE deliveries SET state='accepted' WHERE provider_id IS NOT NULL");
      }
      if(!columns.some(c=>c.name==='job_id'))db.exec('ALTER TABLE deliveries ADD COLUMN job_id TEXT');
      const auditColumns=db.prepare('PRAGMA table_info(reconciliation_audit)').all();
      if(!auditColumns.some(c=>c.name==='dispatch_id'))db.exec('ALTER TABLE reconciliation_audit ADD COLUMN dispatch_id TEXT');
      if(!auditColumns.some(c=>c.name==='job_id'))db.exec('ALTER TABLE reconciliation_audit ADD COLUMN job_id TEXT');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  catch (error) {
    try { db.close(); } catch { /* Preserve original initialization failure. */ }
    throw error;
  }
  const insert = db.prepare('INSERT OR IGNORE INTO deliveries(key, fingerprint, attempt_id, state, job_id) VALUES (?, ?, ?, \'processing\', ?)');
  const read = db.prepare('SELECT fingerprint, provider_id, state, attempt_id, job_id FROM deliveries WHERE key = ?');
  const finish = db.prepare("UPDATE deliveries SET provider_id=?, state='accepted' WHERE key=? AND attempt_id=? AND state='processing'");
  const release = db.prepare("DELETE FROM deliveries WHERE key=? AND attempt_id=? AND state='processing'");
  const uncertain = db.prepare("UPDATE deliveries SET state='uncertain' WHERE key=? AND attempt_id=? AND state='processing'");
  const requireOwner = (result: {changes: number | bigint}) => {
    if (Number(result.changes) !== 1) throw new Error('Delivery reservation ownership lost');
  };

  const attemptFinish=db.prepare("UPDATE provider_attempts SET state=?,upstream_status=?,upstream_message_id=?,finished_at=unixepoch() WHERE id=? AND claim_id=? AND state='processing'");
  const finishAttempt=(attemptId:string,dispatchId:string,state:'accepted'|'rejected'|'uncertain',status?:number,messageId?:string)=>
    requireOwner(attemptFinish.run(state,status??null,messageId??null,dispatchId,attemptId));
  const atomic=(action:()=>void)=>{
    db.exec('BEGIN IMMEDIATE');
    try {action();db.exec('COMMIT');} catch (error){db.exec('ROLLBACK');throw error;}
  };
  // Queue and ledger use separate connections to the same SQLite file. Inspect
  // job ownership inside the ledger write transaction, not only in the HTTP handler.
  const jobTable=()=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_jobs'").get());
  const queueConflict=(message:EmailMessage,projectId:string,jobId?:string)=>{
    if(!masterKey||!jobTable())return null;
    const job=db.prepare('SELECT id,fingerprint,state FROM email_jobs WHERE project_id=? AND scoped_key=?').get(projectId,message.idempotencyKey);
    if(!job)return jobId?'pending':null;
    if(job.fingerprint!==queueFingerprint(masterKey,message))return 'conflict';
    if(jobId===job.id&&job.state==='processing')return null;
    return job.state==='dead'?'closed':'pending';
  };
  const scopeInit = db.prepare('INSERT OR IGNORE INTO usage_scopes(scope) VALUES (?)');
  const scopeRead = db.prepare('SELECT minute,attempts,day,recipients FROM usage_scopes WHERE scope=?');
  const scopeUpdate = db.prepare('UPDATE usage_scopes SET minute=?,attempts=?,day=?,recipients=? WHERE scope=?');

  return {
    acceptedClaimId(key:string) {
      const row=read.get(hash(key));
      return row?.state==='accepted'&&typeof row.attempt_id==='string'?row.attempt_id:null;
    },
    inspect(key: string) {
      const row=db.prepare('SELECT provider_id,created_at,state FROM deliveries WHERE key=?').get(hash(key));
      if(!row) return null;
      return {status:typeof row.provider_id==='string'?'accepted':'pending',
        phase: String(row.state),
        providerMessageId:typeof row.provider_id==='string'?row.provider_id:null,
        createdAt:Number(row.created_at)};
    },
    /**
     * Read-only idempotency lookup. Never reserves, sends or consumes quota.
     * Call before checking provider availability so accepted replays work offline.
     */
    lookup(message: EmailMessage,projectId?:string,jobId?:string) {
      const row = read.get(hash(message.idempotencyKey));
      if (!row) {
        const blocked=projectId?queueConflict(message,projectId,jobId):null;
        return {state:blocked??'missing'} as const;
      }
      if (row.fingerprint !== fingerprint(message)) return { state: 'conflict' } as const;
      return typeof row.provider_id === 'string'
        ? { state: 'accepted', id: row.provider_id } as const
        : { state: 'pending' } as const;
    },
    reconciliations(projectId: string) {
      return db.prepare('SELECT id,decision,provider_id,created_at,key_hash,dispatch_id,job_id FROM reconciliation_audit WHERE project_id=? ORDER BY created_at DESC LIMIT 100').all(projectId);
    },
    reconcilePending(projectId:string,key:string,decision:'accepted'|'not_accepted',providerId?:string) {
      if(decision==='accepted'&&!providerId) throw new Error('Provider id required');
      const keyHash=hash(key);
      db.exec('BEGIN IMMEDIATE');
      try {
        const row=read.get(keyHash);
        if(!row || row.state!=='uncertain' || row.provider_id!==null) {db.exec('ROLLBACK');return false;}
        const attempts=typeof row.attempt_id==='string'?db.prepare("SELECT id FROM provider_attempts WHERE claim_id=? AND project_id=? AND state='uncertain'").all(row.attempt_id,projectId):[];
        // More than one possible upstream attempt is not safe to associate.
        if(attempts.length>1){db.exec('ROLLBACK');return false;}
        const dispatchId=attempts[0]?.id??null;
        let jobId:unknown=null;
        if(jobTable()){
          if(typeof row.job_id!=='string'&&db.prepare("SELECT 1 FROM email_jobs WHERE project_id=? AND scoped_key=? AND state='processing'").get(projectId,key)){db.exec('ROLLBACK');return false;}
          const job=typeof row.job_id==='string'
            ?db.prepare('SELECT id,state FROM email_jobs WHERE id=? AND project_id=? AND scoped_key=?').get(row.job_id,projectId,key)
            // Pre-upgrade jobs with definitive evidence of a dispatch uncertainty.
            :dispatchId!==null?db.prepare("SELECT id,state FROM email_jobs WHERE project_id=? AND scoped_key=? AND state='uncertain' AND error IN ('delivery_uncertain','provider_timeout')").get(projectId,key):undefined;
          if(typeof row.job_id==='string'&&!job){db.exec('ROLLBACK');return false;}
          if(job){
            if(job.state!=='uncertain'){db.exec('ROLLBACK');return false;}
            jobId=job.id;
            db.prepare("UPDATE email_jobs SET state=?,error=?,provider_message_id=?,payload=NULL,nonce=NULL,tag=NULL,updated_at=unixepoch() WHERE id=? AND state='uncertain'")
              .run(decision==='accepted'?'accepted':'dead',decision==='accepted'?null:'reconciled_not_accepted',decision==='accepted'?providerId!:null,jobId as string);
          }
        }
        if(dispatchId!==null)
          requireOwner(db.prepare("UPDATE provider_attempts SET state=?,upstream_message_id=? WHERE id=? AND claim_id=? AND project_id=? AND state='uncertain'")
            .run(decision==='accepted'?'accepted':'rejected',decision==='accepted'?providerId!:null,dispatchId,row.attempt_id!,projectId));
        if(decision==='accepted')
          requireOwner(db.prepare("UPDATE deliveries SET provider_id=?,state='accepted' WHERE key=? AND state='uncertain'").run(providerId!,keyHash));
        else requireOwner(db.prepare("DELETE FROM deliveries WHERE key=? AND state='uncertain'").run(keyHash));
        db.prepare('INSERT INTO reconciliation_audit(id,project_id,key_hash,decision,provider_id,dispatch_id,job_id) VALUES(?,?,?,?,?,?,?)')
          .run(randomUUID(),projectId,keyHash,decision,providerId??null,dispatchId,jobId as string|null);
        db.exec('COMMIT');
        return true;
      } catch(e) {db.exec('ROLLBACK');throw e;}
    },
    /** Seconds until all local account quotas can permit this message. */
    accountRetry(provider:ProviderConfig,recipients:number) {
      const now=Math.floor(Date.now()/1000),date=new Date(now*1000);
      const row=scopeRead.get('provider-account:'+provider.accountId);
      const monthlyRow=db.prepare('SELECT month,recipients FROM account_monthly_usage WHERE scope=?').get('provider-account:'+provider.accountId);
      const attempts=row?.minute===Math.floor(now/60)?Number(row.attempts):0;
      const daily=row?.day===Math.floor(now/86400)?Number(row.recipients):0;
      const monthly=monthlyRow?.month===date.toISOString().slice(0,7)?Number(monthlyRow.recipients):0;
      return Math.max(attempts>=provider.perMinute?60-now%60:0,
        daily+recipients>provider.daily?86400-now%86400:0,
        provider.monthly!==null&&monthly+recipients>provider.monthly?Math.floor(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,1)/1000)-now:0);
    },
    /** Atomically rank eligible credentials and reserve an account-level dispatch.
     * Lower priority is preferred. Within a tier, balance daily recipients by weight.
     * Definite rejections also consume an attempt; do not optimistically refund quota.
     */
    reserveProvider(candidates: readonly ProviderConfig[], recipients:number,claimId:string,projectId:string) {
      const now=Math.floor(Date.now()/1000), day=Math.floor(now/86400), minute=Math.floor(now/60);
      const date=new Date(now*1000), month=date.toISOString().slice(0,7);
      const nextMonth=Math.floor(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,1)/1000);
      const readMonthly=db.prepare('SELECT month,recipients FROM account_monthly_usage WHERE scope=?');
      const readProvider=db.prepare('SELECT day,recipients FROM provider_usage WHERE id=?');
      db.exec('BEGIN IMMEDIATE');
      try {
        const ranked=candidates.map(provider=>{
          const usage=readProvider.get(provider.id);
          return {provider, used:usage?.day===day ? Number(usage.recipients) : 0};
        }).sort((a,b)=>a.provider.priority-b.provider.priority ||
          a.used/a.provider.weight-b.used/b.provider.weight || a.provider.id.localeCompare(b.provider.id));
        let retry=nextMonth-now;
        for (const {provider,used} of ranked) {
          const scope='provider-account:'+provider.accountId;
          scopeInit.run(scope);
          const row=scopeRead.get(scope)!;
          const attempts=row.minute===minute ? Number(row.attempts):0;
          const consumed=row.day===day ? Number(row.recipients):0;
          const monthlyRow=readMonthly.get(scope);
          const monthly=monthlyRow?.month===month?Number(monthlyRow.recipients):0;
          if (attempts>=provider.perMinute || consumed+recipients>provider.daily || (provider.monthly!==null && monthly+recipients>provider.monthly)) {
            const reset=Math.max(attempts>=provider.perMinute?60-now%60:0,consumed+recipients>provider.daily?86400-now%86400:0,
              provider.monthly!==null && monthly+recipients>provider.monthly?nextMonth-now:0);
            retry=Math.min(retry,reset);
            continue;
          }
          scopeUpdate.run(minute,attempts+1,day,consumed+recipients,scope);
          db.prepare('INSERT INTO account_monthly_usage(scope,month,recipients) VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET month=excluded.month,recipients=excluded.recipients')
            .run(scope,month,monthly+recipients);
          db.prepare(`INSERT INTO provider_usage(id,day,recipients,attempts) VALUES(?,?,?,1)
            ON CONFLICT(id) DO UPDATE SET day=excluded.day,recipients=excluded.recipients,
            attempts=CASE WHEN provider_usage.day=excluded.day THEN provider_usage.attempts+1 ELSE 1 END`)
            .run(provider.id,day,used+recipients);
          const dispatchId=randomUUID();
          db.prepare("INSERT INTO provider_attempts(id,claim_id,project_id,provider_id,account_id,credential_id,state) VALUES (?,?,?,?,?,?,'processing')")
            .run(dispatchId,claimId,projectId,provider.id,provider.accountId,provider.credentialId);
          db.exec('COMMIT');
          return {provider,dispatchId} as const;
        }
        db.exec('COMMIT');
        return {retry} as const;
      } catch(error) {db.exec('ROLLBACK'); throw error;}
    },
    accountHasHistory(id:string){
      return Boolean(db.prepare('SELECT 1 FROM provider_attempts WHERE account_id=? LIMIT 1').get(id)||db.prepare('SELECT 1 FROM webhook_events WHERE account_id=? LIMIT 1').get(id)||db.prepare('SELECT 1 FROM usage_scopes WHERE scope=?').get('provider-account:'+id));
    },
    accountUsage() {
      const now=Math.floor(Date.now()/1000);
      return db.prepare("SELECT u.scope,CASE WHEN minute=? THEN attempts ELSE 0 END AS attempts,CASE WHEN day=? THEN u.recipients ELSE 0 END AS recipients,CASE WHEN m.month=? THEN m.recipients ELSE 0 END AS monthly FROM usage_scopes u LEFT JOIN account_monthly_usage m ON m.scope=u.scope WHERE u.scope LIKE 'provider-account:%'")
        .all(Math.floor(now/60),Math.floor(now/86400),new Date(now*1000).toISOString().slice(0,7)).map(row=>({accountId:String(row.scope).slice('provider-account:'.length),attempts:Number(row.attempts),recipients:Number(row.recipients),monthly:Number(row.monthly)}));
    },
    attempts(projectId:string) {
      return db.prepare('SELECT id,claim_id,provider_id,account_id,credential_id,state,upstream_status,upstream_message_id,started_at,finished_at FROM provider_attempts WHERE project_id=? ORDER BY started_at DESC,rowid DESC LIMIT 100').all(projectId);
    },
    /** Offline maintenance only: all API processes MUST be stopped first. */
    recoverInterrupted() {
      let changes=0;
      atomic(()=>{
        changes=Number(db.prepare("UPDATE deliveries SET state='uncertain' WHERE state='processing'").run().changes);
        db.prepare("UPDATE provider_attempts SET state='uncertain',finished_at=unixepoch() WHERE state='processing'").run();
      });
      return changes;
    },
    ready() {
      try {
        return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get());
      } catch {
        return false;
      }
    },
    close: () => db.close(),
    claim(message: EmailMessage, perMinute: number, daily: number, scope: string,jobId?:string) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = reserve();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }

      function reserve() {
        const key = hash(message.idempotencyKey);
        const messageFingerprint = fingerprint(message);
        const attemptId = randomUUID();
        const recipientCount = message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);
        // Commit before network I/O. A crash must never silently authorize another send.
        const existing=read.get(key);
        if(!existing){
          const blocked=queueConflict(message,scope,jobId);
          if(blocked)return {state:blocked} as const;
        }
        if (insert.run(key, messageFingerprint, attemptId,jobId??null).changes === 1) {
          const now = Math.floor(Date.now() / 1000);
          const minute = Math.floor(now / 60);
          const day = Math.floor(now / 86400);
          scopeInit.run(scope);
          const row = scopeRead.get(scope)!;
          const attempts = row.minute === minute ? Number(row.attempts) : 0;
          const recipients = row.day === day ? Number(row.recipients) : 0;
          if (recipients + recipientCount > daily || attempts >= perMinute) {
            release.run(key, attemptId);
            const exhausted = recipients + recipientCount > daily;
            const period = exhausted ? 86400 : 60;
            return {
              state: 'limited',
              reason: exhausted ? 'daily_quota' : 'rate_limit',
              retry: period - now % period,
            } as const;
          }
          scopeUpdate.run(minute, attempts + 1, day, recipients + recipientCount, scope);
          return {
            state: 'new',
            attemptId,
            accept: (id: string,dispatchId?:string) => atomic(()=>{
              requireOwner(finish.run(id,key,attemptId));
              if(dispatchId)finishAttempt(attemptId,dispatchId,'accepted',undefined,id);
            }),
            reject: () => requireOwner(release.run(key, attemptId)),
            rejectedAttempt:(dispatchId:string,status?:number)=>finishAttempt(attemptId,dispatchId,'rejected',status),
            uncertain: (dispatchId?:string,status?:number) => atomic(()=>{
              requireOwner(uncertain.run(key,attemptId));
              if(dispatchId)finishAttempt(attemptId,dispatchId,'uncertain',status);
            }),
          } as const;
        }
        const row = read.get(key);
        if (row && row.fingerprint !== messageFingerprint) return { state: 'conflict' } as const;
        if (typeof row?.provider_id === 'string') {
          return { state: 'accepted', id: row.provider_id } as const;
        }
        return { state: 'pending' } as const;
      }
    },
  };
}
