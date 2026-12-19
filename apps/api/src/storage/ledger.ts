import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { EmailMessage } from '@mailmesh/core';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fingerprint = ({ from, to, subject, text }: EmailMessage) => hash(JSON.stringify([from, to, subject, text]));

export function openLedger(path: string) {
  const db = new DatabaseSync(path);
  try { db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY, minute INTEGER, attempts INTEGER,
      day INTEGER, recipients INTEGER
    );
    INSERT OR IGNORE INTO usage VALUES (1, 0, 0, 0, 0);
    CREATE TABLE IF NOT EXISTS usage_scopes (
      scope TEXT PRIMARY KEY, minute INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, day INTEGER NOT NULL DEFAULT 0,
      recipients INTEGER NOT NULL DEFAULT 0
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
  `); }
  catch (error) {
    try { db.close(); } catch { /* Preserve original initialization failure. */ }
    throw error;
  }
  const insert = db.prepare('INSERT OR IGNORE INTO deliveries(key, fingerprint) VALUES (?, ?)');
  const read = db.prepare('SELECT fingerprint, provider_id FROM deliveries WHERE key = ?');
  const finish = db.prepare('UPDATE deliveries SET provider_id = ? WHERE key = ?');
  const release = db.prepare('DELETE FROM deliveries WHERE key = ? AND provider_id IS NULL');

  const usage = db.prepare('SELECT * FROM usage WHERE id = 1');
  const update = db.prepare('UPDATE usage SET minute=?, attempts=?, day=?, recipients=? WHERE id=1');
  const scopeInit = db.prepare('INSERT OR IGNORE INTO usage_scopes(scope) VALUES (?)');
  const scopeRead = db.prepare('SELECT minute,attempts,day,recipients FROM usage_scopes WHERE scope=?');
  const scopeUpdate = db.prepare('UPDATE usage_scopes SET minute=?,attempts=?,day=?,recipients=? WHERE scope=?');

  return {
    inspect(key: string) {
      const row=db.prepare('SELECT provider_id,created_at FROM deliveries WHERE key=?').get(hash(key));
      if(!row) return null;
      return {status:typeof row.provider_id==='string'?'accepted':'pending',
        providerMessageId:typeof row.provider_id==='string'?row.provider_id:null,
        createdAt:Number(row.created_at)};
    },
    /**
     * Read-only idempotency lookup. Never reserves, sends or consumes quota.
     * Call before checking provider availability so accepted replays work offline.
     */
    lookup(message: EmailMessage) {
      const row = read.get(hash(message.idempotencyKey));
      if (!row) return { state: 'missing' } as const;
      if (row.fingerprint !== fingerprint(message)) return { state: 'conflict' } as const;
      return typeof row.provider_id === 'string'
        ? { state: 'accepted', id: row.provider_id } as const
        : { state: 'pending' } as const;
    },
    reconciliations(projectId: string) {
      return db.prepare('SELECT id,decision,provider_id,created_at,key_hash FROM reconciliation_audit WHERE project_id=? ORDER BY created_at DESC LIMIT 100').all(projectId);
    },
    reconcilePending(projectId:string,key:string,decision:'accepted'|'not_accepted',providerId?:string) {
      if(decision==='accepted'&&!providerId) throw new Error('Provider id required');
      const keyHash=hash(key);
      db.exec('BEGIN IMMEDIATE');
      try {
        const row=read.get(keyHash);
        if(!row || row.provider_id!==null) {db.exec('ROLLBACK');return false;}
        if(decision==='accepted') finish.run(providerId!,keyHash);
        else release.run(keyHash);
        db.prepare('INSERT INTO reconciliation_audit(id,project_id,key_hash,decision,provider_id) VALUES(?,?,?,?,?)')
          .run(randomUUID(),projectId,keyHash,decision,providerId??null);
        db.exec('COMMIT');
        return true;
      } catch(e) {db.exec('ROLLBACK');throw e;}
    },
    ready() {
      try {
        return Boolean(usage.get());
      } catch {
        return false;
      }
    },
    close: () => db.close(),
    claim({ idempotencyKey, from, to, subject, text }: EmailMessage, perMinute: number, daily: number, scope?: string) {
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
        const key = hash(idempotencyKey);
        const messageFingerprint = fingerprint({idempotencyKey, from, to, subject, text});
        // Commit before network I/O. A crash must never silently authorize another send.
        if (insert.run(key, messageFingerprint).changes === 1) {
          const now = Math.floor(Date.now() / 1000);
          const minute = Math.floor(now / 60);
          const day = Math.floor(now / 86400);
          if (scope) scopeInit.run(scope);
          const row = (scope ? scopeRead.get(scope) : usage.get())!;
          const attempts = row.minute === minute ? Number(row.attempts) : 0;
          const recipients = row.day === day ? Number(row.recipients) : 0;
          if (recipients + to.length > daily || attempts >= perMinute) {
            release.run(key);
            const exhausted = recipients + to.length > daily;
            const period = exhausted ? 86400 : 60;
            return {
              state: 'limited',
              reason: exhausted ? 'daily_quota' : 'rate_limit',
              retry: period - now % period,
            } as const;
          }
          if (scope) scopeUpdate.run(minute, attempts + 1, day, recipients + to.length, scope);
          else update.run(minute, attempts + 1, day, recipients + to.length);
          return {
            state: 'new',
            accept: (id: string) => finish.run(id, key),
            reject: () => release.run(key),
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
