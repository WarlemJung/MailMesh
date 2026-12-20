/** Separate client/server process, native HTTP sockets, no real credentials or sends. */
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {Agent,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {buildApp} from '../src/http/app.js';
import {attachManagedRoutes} from '../src/http/managed.js';
import {parseBacklog} from '../src/http/network.js';
const batches=[500,1000];
if(process.argv[2]==='server'){
  const directory=mkdtempSync(join(tmpdir(),'mailmesh-burst-')),app=buildApp(),admin=randomBytes(32).toString('base64url');
  let calls=0;
  attachManagedRoutes(app,{adminKey:admin,masterKey:randomBytes(32).toString('base64url'),controlDb:join(directory,'control.sqlite'),ledgerDb:join(directory,'ledger.sqlite'),
    adapterFactory:()=>({id:'stub',async send(){calls++;return {accepted:true,providerMessageId:'simulated-'+calls};}})});
  const headers={authorization:'Bearer '+admin};
  const project=(await app.inject({method:'POST',url:'/v1/admin/projects',headers,payload:{name:'burst'}})).json().id;
  const token=(await app.inject({method:'POST',url:'/v1/admin/projects/'+project+'/keys',headers,payload:{name:'test'}})).json().token;
  await app.inject({method:'POST',url:'/v1/admin/projects/'+project+'/providers',headers,payload:{kind:'resend',token:'stub-non-production',priority:0}});
  const base=await app.listen({host:'127.0.0.1',port:0,backlog:parseBacklog()});
  process.send!({base,token});
  const stop=async()=>{await app.close();rmSync(directory,{recursive:true,force:true});process.disconnect();};
  process.on('message',message=>{if(message==='report')process.send!({calls});if(message==='stop')void stop();});
  process.once('SIGTERM',()=>void stop());
}else{
  const child=fork(fileURLToPath(import.meta.url),['server'],{stdio:['ignore','inherit','inherit','ipc']});
  const receive=<T>()=>new Promise<T>((resolve,reject)=>{
    const fail=(code:number|null)=>reject(Error('Burst server exited: '+code));
    child.once('exit',fail);
    child.once('message',message=>{child.off('exit',fail);resolve(message as T);});
  });
  try{
    const {base,token}=await receive<{base:string;token:string}>();
    let failures=0;
    for(const count of batches){
      const agent=new Agent({keepAlive:false,maxSockets:count});
      const payload=JSON.stringify({from:'sender@example.invalid',to:['recipient@example.invalid'],subject:'Burst',text:'No real email',idempotencyKey:'burst-'+count});
      const started=performance.now();
      const results=await Promise.all(Array.from({length:count},()=>new Promise<{status:number;ms:number;error?:string}>(resolve=>{
        const start=performance.now();
        const req=request(base+'/v1/emails',{method:'POST',agent,headers:{authorization:'Bearer '+token,'content-type':'application/json','content-length':Buffer.byteLength(payload)}},response=>{
          response.resume();response.on('end',()=>resolve({status:response.statusCode??0,ms:performance.now()-start}));
          response.on('error',error=>resolve({status:0,ms:performance.now()-start,error:error.message}));
        });
        req.setTimeout(30000,()=>req.destroy(Error('timeout')));req.on('error',error=>resolve({status:0,ms:performance.now()-start,error:error.message}));req.end(payload);
      })));
      agent.destroy();
      const errors=results.filter(r=>r.status!==202&&r.status!==409),sorted=results.map(r=>r.ms).sort((a,b)=>a-b);
      failures+=errors.length;
      console.log(JSON.stringify({sockets:count,accepted:results.filter(r=>r.status===202).length,pending:results.filter(r=>r.status===409).length,errors:errors.length,p95Ms:Number(sorted[Math.floor((sorted.length-1)*.95)]!.toFixed(2)),durationMs:Math.round(performance.now()-started)}));
    }
    const pending=receive<{calls:number}>();child.send('report');const {calls}=await pending;
    console.log(JSON.stringify({providerCalls:calls,expectedProviderCalls:batches.length,transportErrors:failures,realEmails:0}));
    if(failures||calls!==batches.length)throw Error('Burst invariants failed on this host');
  }finally{if(child.connected)child.send('stop');await new Promise<void>(resolve=>{if(child.exitCode!==null)resolve();else child.once('exit',()=>resolve());});}
}
