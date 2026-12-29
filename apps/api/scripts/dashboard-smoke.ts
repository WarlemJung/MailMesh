/** Real Chromium smoke through the Chrome DevTools Protocol, no browser package
 * dependency. Requires Chrome/Chromium on PATH or MAILMESH_CHROME. Uses test data only. */
import {spawn,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {buildApp} from '../src/http/app.js';
import {attachManagedRoutes} from '../src/http/managed.js';
import {registerDashboard} from '../src/http/dashboard-routes.js';
const chrome=process.env.MAILMESH_CHROME??['google-chrome','chromium','chromium-browser'].find(command=>spawnSync(command,['--version'],{stdio:'ignore'}).status===0);
if(!chrome)throw Error('Chrome/Chromium is required for dashboard smoke');
const dir=mkdtempSync(join(tmpdir(),'mm-browser-')),app=buildApp(),admin=randomBytes(32).toString('base64url');
let sends=0;
attachManagedRoutes(app,{adminKey:admin,masterKey:randomBytes(32).toString('base64url'),controlDb:join(dir,'control.sqlite'),ledgerDb:join(dir,'ledger.sqlite'),backup:{directory:join(dir,'backups'),retain:3,intervalSeconds:86400},adapterFactory:()=>({id:'stub',async send(message){sends++;if(message.subject==='uncertain')throw Error('simulated network uncertainty');return {accepted:true,providerMessageId:'stub-'+sends};}})});
registerDashboard(app);
const base=await app.listen({host:'127.0.0.1',port:0});
const profile=join(dir,'chrome'),browser=spawn(chrome,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
let socket:WebSocket|undefined;
let next=0;
type Response={id?:number;method?:string;params?:Record<string,unknown>;result?:unknown;error?:unknown};
const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();
const errors:string[]=[];
async function command<T=unknown>(method:string,params:Record<string,unknown>={}):Promise<T>{
  const id=++next;
  return new Promise<T>((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method));},10000);
    pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value as T);},reject:error=>{clearTimeout(timer);reject(error);}});
    socket!.send(JSON.stringify({id,method,params}));
  });
}
async function evaluate<T=unknown>(expression:string):Promise<T>{
  const response=await command<{result:{value:T};exceptionDetails?:unknown}>('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
  if(response.exceptionDetails)throw Error('Dashboard evaluation failed: '+expression+' '+JSON.stringify(response.exceptionDetails));
  return response.result.value;
}
async function waitFor(predicate:()=>Promise<boolean>,label:string){
  for(let i=0;i<150;i++){if(await predicate())return;await sleep(100);}
  throw Error('Dashboard condition failed: '+label);
}
const click=(selector:string)=>evaluate('document.querySelector('+JSON.stringify(selector)+').click()');
const fill=(selector:string,value:string)=>evaluate('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');e.value='+JSON.stringify(value)+';e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));})()');
const submit=(id:string)=>click('#'+id+' button[type=submit]');
const visible=(id:string)=>waitFor(()=>evaluate<boolean>('!!document.querySelector("#'+id+'")?.getClientRects().length'),id+' visible');
const contains=(selector:string,text:string)=>waitFor(()=>evaluate<boolean>('document.querySelector('+JSON.stringify(selector)+')?.textContent.includes('+JSON.stringify(text)+')'),selector+' contains '+text);
const tab=async(name:string)=>{if(await evaluate<boolean>('getComputedStyle(document.querySelector("#workspace-nav")).display==="none"'))await click('#menu-toggle');await click('[data-view-target="'+name+'"]');await visible('view-'+name);};
const confirm=async()=>{await visible('confirm-dialog');await click('#confirm-accept');};
try{
  const portPath=join(profile,'DevToolsActivePort');
  await waitFor(async()=>existsSync(portPath),'Chrome debugging port');
  const port=Number(readFileSync(portPath,'utf8').split('\n')[0]);
  const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json() as {type:string;webSocketDebuggerUrl:string}[];
  const target=targets.find(t=>t.type==='page');if(!target)throw Error('Chrome page not found');
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve,reject)=>{socket!.addEventListener('open',()=>resolve(),{once:true});socket!.addEventListener('error',()=>reject(Error('Chrome socket failed')),{once:true});});
  socket.addEventListener('message',event=>{
    const response=JSON.parse(String(event.data)) as Response;
    if(response.id!==undefined){const handler=pending.get(response.id);pending.delete(response.id);if(response.error)handler?.reject(Error(JSON.stringify(response.error)));else handler?.resolve(response.result);}
    if(response.method==='Runtime.exceptionThrown')errors.push('Uncaught JavaScript exception: '+JSON.stringify(response.params));
    if(response.method==='Log.entryAdded'){
      const entry=response.params?.entry as {source?:string;level?:string;text?:string}|undefined;
      if(entry?.level==='error'&&entry.source!=='network')errors.push(entry.text??'Browser error');
    }
    if(response.method==='Page.javascriptDialogOpening')void command('Page.handleJavaScriptDialog',{accept:true});
  });
  await command('Runtime.enable');await command('Page.enable');await command('Log.enable');
  await command('Page.navigate',{url:base+'/dashboard'});
  await waitFor(()=>evaluate<boolean>('document.readyState==="complete" && !!document.querySelector("#login-form")'),'dashboard loaded');
  await fill('#admin-key',admin);await submit('login-form');await visible('app');
  await tab('accounts');await contains('#account-list','resend default');
  await evaluate('document.querySelector("#new-account").closest("details").open=true');await fill('#account-kind','resend');await fill('#account-name','Browser test account');await submit('new-account');await contains('#account-list','Browser test account');
  const account=await evaluate<string>('Array.from(document.querySelector("#credential-account").options).find(o=>o.textContent.includes("Browser test account")).value');
  await evaluate('document.querySelector("#new-credential").closest("details").open=true');await fill('#credential-account',account);await fill('#credential-token','isolated-stub-credential');await submit('new-credential');await contains('#credential-list','Browser test account');
  const webhookSelector='#webhook-'+account;
  await evaluate('document.querySelector('+JSON.stringify(webhookSelector)+').closest("details").open=true');
  await fill(webhookSelector,'whsec_'+Buffer.alloc(32,1).toString('base64'));
  await click(webhookSelector+'');await evaluate('document.querySelector('+JSON.stringify(webhookSelector)+').closest("form").requestSubmit()');
  await contains('#account-list','Webhook · Configurado');
  await tab('projects');await fill('#project-name','Browser test project');await submit('new-project');await visible('view-providers');
  await evaluate('document.querySelector("#link-credential").closest("details").open=true');
  await waitFor(()=>evaluate<boolean>('!document.querySelector("#link-select").disabled && !!document.querySelector("#link-select").value'),'credential link available');
  await fill('#link-weight','3');await submit('link-credential');await contains('#providers-list','Peso: 3');
  await click('#providers-list .priority-toggle');await fill('#providers-list .priority-editor input:nth-of-type(2)','5');await click('#providers-list .priority-editor button[type=submit]');await contains('#providers-list','Peso: 5');
  await tab('keys');await evaluate('document.querySelector("#key-setup").open=true');await fill('#key-name','revoke test');await submit('new-key');await visible('secret-result');await contains('#keys-list','revoke test');
  await click('#keys-list .danger');await visible('confirm-dialog');await click('#confirm-dialog button[value=cancel]');await waitFor(()=>evaluate<boolean>('!document.querySelector("#confirm-dialog").open && !document.querySelector("#confirm-message").textContent'),'cancelled confirmation');await visible('secret-result');
  await click('#keys-list .danger');await confirm();await waitFor(()=>evaluate<boolean>('document.querySelector("#secret-result").hidden && !document.querySelector("#generated-key").textContent'),'revoked secret removed');await contains('#keys-list','Revogada');
  await evaluate('document.querySelector("#key-setup").open=true');await fill('#key-name','send test');await submit('new-key');await visible('secret-result');await contains('#keys-list','send test');
  const token=await evaluate<string>('document.querySelector("#generated-key").textContent');
  await tab('send');await fill('#send-key',token);await fill('#send-from','sender@example.invalid');await fill('#send-to','receiver@example.invalid');await fill('#send-mode','queue');await click('#send-test-submit');await confirm();await contains('#send-receipt','Job:');
  const receipt=await evaluate<string>('document.querySelector("#send-receipt").textContent'),key=receipt.split('Chave de idempotência: ')[1]!.split(' · ')[0]!;
  await tab('queue');
  const projectId=await evaluate<string>('document.querySelector("#audit-project").value');
  await waitFor(async()=>{
    const response=await fetch(base+'/v1/admin/projects/'+encodeURIComponent(projectId)+'/deliveries/inspect',{method:'POST',headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:JSON.stringify({idempotencyKey:key})});
    return response.ok&&(await response.json() as {phase:string}).phase==='accepted';
  },'ledger accepted queued delivery');
  await click('#refresh-history');await contains('#job-list','Aceito');
  await tab('deliveries');await contains('#attempt-list','Aceito');await fill('#inspect-key',key);await submit('inspect-delivery');await contains('#inspect-result','Aceito');
  // A refresh must not invalidate an inspection for the same project and key.
  await evaluate('(()=>{const original=window.fetch;let release;const gate=new Promise(r=>release=r);window.__releaseMetrics=release;window.fetch=async (...args)=>{if(String(args[0]).endsWith("/deliveries/attempts"))await gate;return original(...args);};window.__restoreFetch=()=>{window.fetch=original;};})()');
  await click('#refresh-history');
  await fill('#inspect-key',key);await submit('inspect-delivery');await contains('#inspect-result','Aceito');
  await evaluate('window.__oldAttempt=document.querySelector("#attempt-list .record");window.__releaseMetrics();window.__restoreFetch()');
  await waitFor(()=>evaluate<boolean>('!!document.querySelector("#attempt-list .record") && document.querySelector("#attempt-list .record")!==window.__oldAttempt'),'history refresh rendered');
  await contains('#inspect-result','Aceito');
  await tab('backups');await contains('#backup-list','snapshot-');await click('#backup-create');await confirm();await waitFor(()=>evaluate<boolean>('document.querySelectorAll("#backup-list .record").length===2'),'manual snapshot');
  const fake=await fetch(base+'/v1/emails',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({from:'sender@example.invalid',to:['recipient@example.invalid'],subject:'uncertain',text:'stub',idempotencyKey:'browser-uncertain'})});
  if(fake.status!==502)throw Error('Expected simulated uncertain response');
  await tab('deliveries');await fill('#inspect-key','browser-uncertain');await submit('inspect-delivery');await visible('reconcile-delivery');
  await fill('#reconcile-decision','not_accepted');await click('#reconcile-confirm');await submit('reconcile-delivery');await confirm();await contains('#reconciliation-list','Não aceito');
  await tab('operations');await contains('#metrics-list','Aceites');await contains('#metrics-updated','Atualizado');
  await tab('queue');await contains('#job-list','Aceito');await fill('#job-filter','dead');await contains('#job-list','Nenhum registro');await fill('#job-filter','');
  await fill('[aria-label="Pesquisar job-list"]','nonexistent');await contains('#job-list','Nenhum registro');await fill('[aria-label="Pesquisar job-list"]','');await contains('#job-list','Aceito');
  await tab('overview');await contains('#routing-preview','100.0%');
  const widths=[320,360,390,600,768,1366,1920],views=['overview','projects','accounts','providers','keys','send','operations','queue','deliveries','backups'];
  for(const width of widths){
    await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    if(width<900){await click('#menu-toggle');await waitFor(()=>evaluate<boolean>('getComputedStyle(document.querySelector("#workspace-nav")).display!=="none"'),'mobile menu open');if(await evaluate<number>('document.documentElement.scrollWidth')>width+1)throw Error('Menu overflow '+width);await click('#menu-toggle');}
    for(const view of views){await tab(view);await sleep(100);const actual=await evaluate<number>('document.documentElement.scrollWidth');if(actual>width+1)throw Error('Horizontal overflow '+view+' at '+width+': '+actual);}
  }
  await click('#logout');await visible('gate');
  const clean=await evaluate<boolean>('!document.querySelector("#generated-key").textContent && !document.querySelector("#send-key").value && !document.querySelector("#credential-token").value && document.querySelector("#send-subject").value===document.querySelector("#send-subject").defaultValue && localStorage.length+sessionStorage.length===0');
  if(!clean||errors.length||sends!==2)throw Error('Dashboard invariant failed: '+JSON.stringify({clean,errors,sends}));
  console.log(JSON.stringify({views:views.length,widths,layoutChecks:views.length*widths.length,consoleErrors:errors.length,account:true,credential:true,webhook:true,weightedLink:true,keyRevocation:true,queue:true,reconciliation:true,backup:true,logout:true,realEmails:0}));
}finally{
  socket?.close();browser.kill('SIGTERM');await new Promise<void>(resolve=>{if(browser.exitCode!==null||browser.signalCode!==null)resolve();else browser.once('exit',()=>resolve());});
  await app.close();rmSync(dir,{recursive:true,force:true});
}
