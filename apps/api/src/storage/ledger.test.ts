import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openLedger } from './ledger.js';

const message={from:'a@example.org',to:['b@example.org'],subject:'Hi',text:'Hello',idempotencyKey:'legacy'};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
describe('delivery ledger migration and fencing',()=>{
  it('preserves old accepted replays and treats legacy pending records as uncertain',()=>{
    const dir=mkdtempSync(join(tmpdir(),'mm-ledger-'));
    const path=join(dir,'ledger.sqlite');
    try {
      const old=new DatabaseSync(path);
      old.exec('CREATE TABLE deliveries(key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,provider_id TEXT,created_at INTEGER NOT NULL DEFAULT (unixepoch()))');
      const fp=hash(JSON.stringify([message.from,message.to,message.subject,message.text]));
      old.prepare('INSERT INTO deliveries(key,fingerprint,provider_id) VALUES (?,?,?)').run(hash('legacy'),fp,'old-id');
      old.prepare('INSERT INTO deliveries(key,fingerprint) VALUES (?,?)').run(hash('pending'),fp);
      old.close();
      const ledger=openLedger(path);
      try {
        expect(ledger.lookup(message)).toEqual({state:'accepted',id:'old-id'});
        expect(ledger.inspect('pending')).toMatchObject({status:'pending',phase:'uncertain'});
        expect(ledger.reconcilePending('p','pending','not_accepted')).toBe(true);
      }finally {ledger.close();}
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('fences stale callbacks and requires explicit offline recovery for interrupted processing',()=>{
    const dir=mkdtempSync(join(tmpdir(),'mm-ledger-'));
    const path=join(dir,'ledger.sqlite');
    try {
      const ledger=openLedger(path);
      const claim=ledger.claim(message,60,100,'p');
      expect(claim.state).toBe('new');
      if(claim.state!=='new')throw new Error('not reserved');
      expect(ledger.reconcilePending('p','legacy','not_accepted')).toBe(false);
      claim.uncertain();
      expect(ledger.reconcilePending('p','legacy','not_accepted')).toBe(true);
      const next=ledger.claim(message,60,100,'p');
      expect(next.state).toBe('new');
      expect(()=>claim.accept('stale-id')).toThrow('ownership lost');
      expect(()=>claim.reject()).toThrow('ownership lost');
      ledger.close();
      const reopened=openLedger(path);
      expect(reopened.inspect('legacy')).toMatchObject({phase:'processing'});
      expect(reopened.reconcilePending('p','legacy','not_accepted')).toBe(false);
      expect(reopened.recoverInterrupted()).toBe(1);
      expect(reopened.inspect('legacy')).toMatchObject({phase:'uncertain'});
      expect(reopened.reconcilePending('p','legacy','accepted','manual-id')).toBe(true);
      expect(reopened.lookup(message)).toEqual({state:'accepted',id:'manual-id'});
      reopened.close();
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});
