import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { EmailMessage } from '@mailmesh/core';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function openLedger(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=1000;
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

  return {
    close: () => db.close(),
    claim({ idempotencyKey, from, to, subject, text }: EmailMessage) {
      const key = hash(idempotencyKey);
      const fingerprint = hash(JSON.stringify([from, to, subject, text]));
      // Commit before network I/O. A crash must never silently authorize another send.
      if (insert.run(key, fingerprint).changes === 1) {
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
    },
  };
}
