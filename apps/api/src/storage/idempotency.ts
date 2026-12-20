import {createHash,createHmac} from 'node:crypto';
import type {EmailMessage} from '@mailmesh/core';

export const hashKey=(value:string)=>createHash('sha256').update(value).digest('hex');
/** Preserve digests for deliveries written before rich content was introduced. */
export function deliveryFingerprint({from,to,subject,text,html,replyTo,cc,bcc}:EmailMessage){
  const fields:unknown[]=[from,to,subject,text];
  if(html!==undefined||replyTo!==undefined||cc!==undefined||bcc!==undefined)
    fields.push(html??null,replyTo??null,cc??null,bcc??null);
  return hashKey(JSON.stringify(fields));
}
/** Preserve existing HMAC fingerprints, including jobs whose payload was erased. */
export function queueFingerprint(masterKey:Buffer,m:EmailMessage){
  const key=createHmac('sha256',masterKey).update('mailmesh/queue/fingerprint/v1').digest();
  return createHmac('sha256',key).update(JSON.stringify([m.from,m.to,m.subject,m.text??null,m.html??null,m.replyTo??null,m.cc??null,m.bcc??null])).digest('hex');
}
