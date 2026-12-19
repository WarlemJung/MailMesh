import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { EmailMessage } from '@mailmesh/core';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function openLedger(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY, minute INTEGER, attempts INTEGER,
      day INTEGER, recipients INTEGER
    );
    INSERT OR IGNORE INTO usage VALUES (1, 0, 0, 0, 0);
    CREATE TABLE IF NOT EXISTS deliveries (
      key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      provider_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `);
  const insert = db.prepare('INSERT OR IGNORE INTO deliveries(key, fingerprint) VALUES (?, ?)');
  const read = db.prepare('SELECT fingerprint, provider_id FROM deliveries WHERE key = ?');
  const finish = db.prepare('UPDATE deliveries SET provider_id = ? WHERE key = ?');
  const release = db.prepare('DELETE FROM deliveries WHERE key = ? AND provider_id IS NULL');

  const usage = db.prepare('SELECT * FROM usage WHERE id = 1');
  const update = db.prepare('UPDATE usage SET minute=?, attempts=?, day=?, recipients=? WHERE id=1');

  return {
    ready() {
      try {
        return Boolean(usage.get());
      } catch {
        return false;
      }
    },
    close: () => db.close(),
    claim({ idempotencyKey, from, to, subject, text }: EmailMessage, perMinute: number, daily: number) {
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
        const fingerprint = hash(JSON.stringify([from, to, subject, text]));
        // Commit before network I/O. A crash must never silently authorize another send.
        if (insert.run(key, fingerprint).changes === 1) {
          const now = Math.floor(Date.now() / 1000);
          const minute = Math.floor(now / 60);
          const day = Math.floor(now / 86400);
          const row = usage.get()!;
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
          update.run(minute, attempts + 1, day, recipients + to.length);
          return {
            state: 'new',
            accept: (id: string) => finish.run(id, key),
            reject: () => release.run(key),
          } as const;
        }
        const row = read.get(key);
        if (row && row.fingerprint !== fingerprint) return { state: 'conflict' } as const;
        if (typeof row?.provider_id === 'string') {
          return { state: 'accepted', id: row.provider_id } as const;
        }
        return { state: 'pending' } as const;
      }
    },
  };
}
