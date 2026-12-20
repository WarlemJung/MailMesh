import { isIP } from 'node:net';

/** Fail closed: no wildcard, arbitrary hostnames, or unrestricted proxy networks. */
export function parseTrustedProxies(value?:string):false|string[] {
  if(!value?.trim())return false;
  const entries=value.split(',').map(entry=>entry.trim());
  for(const entry of entries){
    const [address,prefix,...rest]=entry.split('/');
    const version=isIP(address??'');
    if(!version||rest.length|| (prefix!==undefined&&(!/^\d{1,3}$/.test(prefix)||Number(prefix)<1||Number(prefix)>(version===4?32:128))))
      throw new Error('MAILMESH_TRUSTED_PROXIES must contain specific IPs or nonzero CIDRs');
  }
  return entries;
}
export function parseBacklog(value?:string):number {
  const backlog=Number(value??1024);
  if(!Number.isSafeInteger(backlog)||backlog<128||backlog>4096)
    throw new Error('MAILMESH_LISTEN_BACKLOG must be an integer between 128 and 4096');
  return backlog;
}
