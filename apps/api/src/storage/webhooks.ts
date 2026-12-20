import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import type { ProviderKind } from '../control/store.js';

export type DeliveryEventType='sent'|'delivered'|'delayed'|'bounced'|'complained'|'failed'|'suppressed';
export type DeliveryEvent={eventId:string;messageId:string;recipient:string|null;type:DeliveryEventType;occurredAt:number};
export function normalizeMessageId(id:string){return id.trim().replace(/^<([^<>]+)>$/,'$1');}

export function openWebhookEvents(path:string,master:Buffer){
  const db=new DatabaseSync(path);
  const key=createHmac('sha256',master).update('mailmesh/webhook-events/v1').digest();
  const hash=(...parts:string[])=>createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex');
  try{
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
    db.exec("CREATE TABLE IF NOT EXISTS webhook_events (account_id TEXT NOT NULL, event_key TEXT NOT NULL, message_hash TEXT NOT NULL, recipient_hash TEXT, type TEXT NOT NULL, occurred_at INTEGER NOT NULL, received_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(account_id,event_key)); CREATE INDEX IF NOT EXISTS ix_webhook_message ON webhook_events(account_id,message_hash,occurred_at); CREATE INDEX IF NOT EXISTS ix_attempts_webhook ON provider_attempts(account_id,upstream_message_id) WHERE state='accepted';");
  }catch(e){db.close();throw e;}
  return {
    record(accountId:string,kind:ProviderKind,events:DeliveryEvent[]){
      db.exec('BEGIN IMMEDIATE');
      try{
        const insert=db.prepare('INSERT OR IGNORE INTO webhook_events(account_id,event_key,message_hash,recipient_hash,type,occurred_at) VALUES(?,?,?,?,?,?)');
        let inserted=0;
        for(const e of events){
          const message=normalizeMessageId(e.messageId);
          const recipient=e.recipient===null?null:hash('recipient',accountId,e.recipient);
          inserted+=Number(insert.run(accountId,hash('event',kind,e.eventId),hash('message',accountId,message),recipient,e.type,e.occurredAt).changes);
        }
        db.exec('COMMIT');return inserted;
      }catch(e){db.exec('ROLLBACK');throw e;}
    },
    eventsForAttempt(projectId:string,claimId:string){
      const rows=db.prepare("SELECT account_id,upstream_message_id FROM provider_attempts WHERE project_id=? AND claim_id=? AND state='accepted' AND upstream_message_id IS NOT NULL").all(projectId,claimId);
      if(rows.length!==1)return [];
      const row=rows[0]!, account=String(row.account_id), id=normalizeMessageId(String(row.upstream_message_id));
      // Refuse to associate ambiguous upstream IDs, including across projects.
      const count=db.prepare("SELECT count(*) AS n FROM provider_attempts WHERE account_id=? AND state='accepted' AND (upstream_message_id=? OR upstream_message_id=?)").get(account,id,'<'+id+'>');
      if(Number(count?.n)!==1)return [];
      return db.prepare('SELECT type,recipient_hash AS recipientRef,occurred_at AS occurredAt,received_at AS receivedAt FROM webhook_events WHERE account_id=? AND message_hash=? ORDER BY occurred_at DESC,received_at DESC,event_key LIMIT 100').all(account,hash('message',account,id));
    },
    close(){db.close();},
  };
}
