import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// Verify both files before pinning either. Legacy installations can prove
// the key using authenticated ciphertext before their first upgrade.
export function keyCheck(db: DatabaseSync, key: Buffer, role: 'control' | 'ledger') {
  const expected = createHmac('sha256', key).update('mailmesh/master-check/v1/' + role).digest();
  db.exec('CREATE TABLE IF NOT EXISTS master_check (id INTEGER PRIMARY KEY CHECK(id=1), proof BLOB NOT NULL)');
  const read = db.prepare('SELECT proof FROM master_check WHERE id=1');
  function verified() {
    const row = read.get();
    if (!row) return false;
    const proof = row.proof;
    if (!(proof instanceof Uint8Array) || proof.length !== expected.length || !timingSafeEqual(proof, expected)) {
      throw Error('MAILMESH_MASTER_KEY does not match the ' + role + ' database');
    }
    return true;
  }
  return {
    verified,
    pin() {
      db.prepare('INSERT OR IGNORE INTO master_check(id,proof) VALUES(1,?)').run(expected);
      if (!verified()) throw Error('Missing master key check');
    },
  };
}
