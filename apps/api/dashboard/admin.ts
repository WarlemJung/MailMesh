import {confirmAction} from './dialog.js';
type Project={id:string;name:string;active:number};
type Account={id:string;kind:string;name:string;per_minute:number;daily:number;monthly:number|null;webhookConfigured:number};
type Credential={id:string;accountId:string;kind:string;enabled:number};
type Usage={accountId:string;attempts:number;recipients:number;monthly:number};
type Circuit={id:string;failures:number;open:boolean};
type Job={jobId:string;state:string;attempts:number;error:string|null;providerMessageId:string|null;availableAt:number;createdAt:number;updatedAt:number};
type Attempt={id:string;provider_id:string;account_id:string;state:string;upstream_status:number|null;upstream_message_id:string|null;started_at:number};
type Reconciliation={id:string;decision:string;provider_id:string|null;created_at:number;dispatch_id:string|null;job_id:string|null};
type Event={type:string;recipientRef:string|null;occurredAt:number;receivedAt:number};
type Inspection={status:string;phase:string;providerMessageId:string|null;createdAt:number;events:Event[]};
type BackupStatus={enabled:boolean;intervalSeconds?:number;retain?:number;lastError?:string|null;snapshots:{id:string;createdAt:string;files:Record<string,{size:number;sha256:string}>}[]};
type Json=<T>(path:string,init?:RequestInit)=>Promise<T>;
type Run=(fn:()=>Promise<void>)=>Promise<void>;
const el=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const val=(id:string)=>el<HTMLInputElement>(id).value;
const node=<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
const body=(method:string,value:unknown):RequestInit=>({method,body:JSON.stringify(value)});
const time=(value:number)=>new Date(value*1000).toLocaleString('pt-BR');
const endpoint=(id:string)=>'/v1/admin/provider-accounts/'+encodeURIComponent(id);
const projectPath=(id:string)=>'/v1/admin/projects/'+encodeURIComponent(id);
const states:Record<string,string>={queued:'Na fila',processing:'Processando',accepted:'Aceito',dead:'Encerrado (DLQ)',uncertain:'Incerto',rejected:'Rejeitado',not_accepted:'Não aceito'};
const eventLabels:Record<string,string>={sent:'Enviado',delivered:'Entregue',delayed:'Adiado',bounced:'Rejeitado (bounce)',complained:'Reclamação',failed:'Falhou',suppressed:'Suprimido'};
const empty=(text:string)=>{const e=node('p',text);e.className='muted';return e;};
function fill(id:string,items:{id:string;label:string}[]){
  const select=el<HTMLSelectElement>(id),previous=select.value;select.replaceChildren();
  if(!items.length){const op=node('option','Nenhum disponível');op.value='';select.append(op);}
  for(const item of items){const op=node('option',item.label);op.value=item.id;select.append(op);}
  if(items.some(i=>i.id===previous))select.value=previous;
  select.disabled=!items.length;
}
function listRow(title:string,detail:string){
  const row=node('div'),inside=node('div');row.className='record audit-row';inside.append(node('strong',title),node('small',detail));row.append(inside);return row;
}
function action(label:string,onClick:()=>void,danger=false){
  const button=node('button',label);button.type='button';button.className='ghost'+(danger?' danger':'');button.addEventListener('click',onClick);return button;
}
function field(form:HTMLElement,label:string,id:string,type:string,value:string,min?:number,max?:number){
  const wrapper=node('div'),caption=node('label',label),input=node('input');caption.htmlFor=id;input.id=id;input.type=type;input.value=value;
  if(min!==undefined)input.min=String(min);if(max!==undefined)input.max=String(max);
  wrapper.append(caption,input);form.append(wrapper);return input;
}
function submit(form:HTMLFormElement,label:string,run:Run,fn:()=>Promise<void>){
  const button=node('button',label);button.type='submit';form.append(button);
  form.addEventListener('submit',event=>{event.preventDefault();if(button.disabled)return;button.disabled=true;void run(async()=>{try{await fn();}finally{button.disabled=false;}});});
}
function renderRows(id:string,rows:HTMLElement[],message='Nenhum registro.'){el(id).replaceChildren(...(rows.length?rows:[empty(message)]));}
function meter(label:string,used:number,limit:number|null){
  const row=node('div');row.className='quota-meter';
  row.append(node('span',label+' · '+used.toLocaleString('pt-BR')+' / '+(limit===null?'sem limite':limit.toLocaleString('pt-BR'))));
  if(limit!==null&&limit>0){const progress=node('progress');progress.max=limit;progress.value=Math.min(used,limit);progress.setAttribute('aria-label',label);row.append(progress);}
  return row;
}
/** Client-side pagination over the explicitly bounded server history. */
function historyList(id:string){
  const list=el(id),toolbar=node('div');toolbar.className='history-toolbar';
  const input=node('input');input.type='search';input.placeholder='Pesquisar registros';input.setAttribute('aria-label','Pesquisar '+id);
  const previous=action('Anterior',()=>{page--;render();}),next=action('Próxima',()=>{page++;render();}),status=node('span');status.setAttribute('aria-live','polite');
  toolbar.append(input,previous,next,status);list.before(toolbar);
  let rows:HTMLElement[]=[],page=0;
  function render(){
    const q=input.value.trim().toLocaleLowerCase('pt-BR'),matches=rows.filter(r=>(r.textContent??'').toLocaleLowerCase('pt-BR').includes(q));
    const pages=Math.max(1,Math.ceil(matches.length/10));page=Math.max(0,Math.min(page,pages-1));
    renderRows(id,matches.slice(page*10,page*10+10));previous.disabled=page===0;next.disabled=page+1>=pages;
    status.textContent=matches.length+' registro(s) · '+(page+1)+'/'+pages;
  }
  input.addEventListener('input',()=>{page=0;render();});
  return {set(nextRows:HTMLElement[]){rows=nextRows;render();},clear(){input.value='';page=0;rows=[];render();}};
}

export function createAdminUI(json:Json,run:Run,notice:(message:string,error?:boolean)=>void,selected:()=>string,refreshProject:()=>Promise<void>){
  let accountSeq=0,operationSeq=0,historySeq=0,inspectionSeq=0,backupSeq=0,jobs:Job[]=[];
  const jobHistory=historyList('job-list'),attemptHistory=historyList('attempt-list'),reconciliationHistory=historyList('reconciliation-list');
  let inspected:{projectId:string;key:string}|undefined;
  const resetInspection=()=>{inspectionSeq++;inspected=undefined;el('inspect-result').replaceChildren();el('reconcile-delivery').hidden=true;el<HTMLFormElement>('reconcile-delivery').reset();};
  const renderJobs=()=>jobHistory.set(jobs.filter(job=>!val('job-filter')||job.state===val('job-filter')).map(job=>
    listRow((states[job.state]??job.state)+' · '+job.jobId,
      'Tentativas: '+job.attempts+' · Atualizado: '+time(job.updatedAt)+(job.state==='queued'?' · Disponível: '+time(job.availableAt):'')+(job.error?' · '+job.error:'')+(job.providerMessageId?' · ID externo: '+job.providerMessageId:''))));
  function syncCredentialLinks(credentials:Credential[],accounts:Account[],linkedIds:string[]){
    const enabled=credentials.filter(c=>Boolean(c.enabled)&&!linkedIds.includes(c.id));
    fill('link-select',enabled.map(c=>({id:c.id,label:(accounts.find(a=>a.id===c.accountId)?.name??c.kind)+' · '+c.id.slice(0,8)})));
  }
  async function loadAccounts(){
    const seq=++accountSeq;
    const [accountData,credentialData,kindData]=await Promise.all([
      json<{accounts:Account[];usage:Usage[]}>('/v1/admin/provider-accounts'),
      json<{credentials:Credential[]}>('/v1/admin/provider-credentials'),
      json<{kinds:string[]}>('/v1/admin/provider-kinds')]);
    if(seq!==accountSeq)return;
    const {accounts,usage}=accountData,{credentials}=credentialData;
    fill('account-kind',kindData.kinds.map(k=>({id:k,label:k.toUpperCase()})));
    fill('credential-account',accounts.map(a=>({id:a.id,label:a.kind.toUpperCase()+' · '+a.name})));
    renderRows('account-list',accounts.map(a=>{
      const card=node('section');card.className='card account-card';
      const u=usage.find(u=>u.accountId===a.id);
      card.append(node('h2',a.name),empty(a.kind.toUpperCase()+' · '+a.id),meter('Tentativas/min UTC',u?.attempts??0,a.per_minute),meter('Destinatários/dia UTC',u?.recipients??0,a.daily),meter('Destinatários/mês UTC',u?.monthly??0,a.monthly));
      const form=node('form');form.className='form-grid';
      const name=field(form,'Nome','account-name-'+a.id,'text',a.name);name.required=true;name.maxLength=100;
      const minute=field(form,'Tentativas/minuto','account-minute-'+a.id,'number',String(a.per_minute),1,1000000);minute.required=true;
      const daily=field(form,'Destinatários/dia','account-daily-'+a.id,'number',String(a.daily),1,1000000000);daily.required=true;
      const monthly=field(form,'Destinatários/mês','account-monthly-'+a.id,'number',a.monthly===null?'':String(a.monthly),1,1000000000);
      submit(form,'Salvar conta',run,async()=>{await json(endpoint(a.id),body('PATCH',{name:name.value,perMinute:Number(minute.value),daily:Number(daily.value),monthly:monthly.value?Number(monthly.value):null}));await loadAccounts();await refreshProject();notice('Conta atualizada.');});
      const edit=node('details');edit.className='disclosure';edit.append(node('summary','Editar conta e cotas'),form);card.append(edit);
      const webhook=node('details');webhook.className='disclosure';webhook.append(node('summary','Webhook · '+(a.webhookConfigured?'Configurado':'Não configurado')));
      const url=node('code',location.origin+'/v1/webhooks/'+encodeURIComponent(a.kind)+'/'+encodeURIComponent(a.id));
      webhook.append(url,empty(a.kind==='resend'?'Use o segredo de assinatura whsec_ fornecido pelo Resend.':'Configure Authorization: Bearer no provedor, com o mesmo segredo.'));
      const secretForm=node('form'),secret=field(secretForm,'Novo segredo do webhook','webhook-'+a.id,'password','');secret.required=true;secret.autocomplete='off';secret.minLength=16;secret.maxLength=256;
      submit(secretForm,'Salvar segredo',run,async()=>{try{await json(endpoint(a.id)+'/webhook',body('PUT',{kind:a.kind,secret:secret.value}));}finally{secret.value='';}await loadAccounts();notice('Webhook configurado.');});
      webhook.append(secretForm);
      if(a.webhookConfigured)webhook.append(action('Remover webhook',()=>{void run(async()=>{if(!await confirmAction('Remover o segredo? Novos callbacks serão rejeitados.'))return;await json(endpoint(a.id)+'/webhook',{method:'DELETE'});await loadAccounts();notice('Webhook removido.');});},true));
      card.append(webhook);
      if(!a.id.endsWith(':default')&&!credentials.some(c=>c.accountId===a.id)&&!a.webhookConfigured)
        card.append(action('Excluir conta sem uso',()=>{void run(async()=>{if(!await confirmAction('Excluir esta conta sem credenciais ou webhook?'))return;await json(endpoint(a.id),{method:'DELETE'});await loadAccounts();await refreshProject();notice('Conta excluída.');});},true));
      return card;
    }));
    renderRows('credential-list',credentials.map(c=>{
      const row=listRow((accounts.find(a=>a.id===c.accountId)?.name??c.kind)+' · '+c.id.slice(0,8),c.id+' · '+(c.enabled?'Ativa':'Desativada'));
      if(c.enabled)row.append(action('Desativar',()=>{void run(async()=>{if(!await confirmAction('Desativar esta credencial em TODOS os projetos vinculados?'))return;await json('/v1/admin/provider-credentials/'+encodeURIComponent(c.id),{method:'DELETE'});await loadAccounts();await refreshProject();notice('Credencial desativada.');});},true));
      return row;
    }));
  }
  async function loadHistory(){
    const seq=++historySeq,id=val('audit-project');
    if(!id){jobHistory.clear();attemptHistory.clear();reconciliationHistory.clear();el('traffic-list').replaceChildren();return;}
    const prefix=projectPath(id);
    const [queue,attempts,reconciliations]=await Promise.all([json<{jobs:Job[]}>(prefix+'/email-jobs'),json<{attempts:Attempt[]}>(prefix+'/deliveries/attempts'),json<{reconciliations:Reconciliation[]}>(prefix+'/deliveries/reconciliations')]);
    if(seq!==historySeq||id!==val('audit-project'))return;
    jobs=queue.jobs;renderJobs();
    const counts=new Map<string,number>();for(const a of attempts.attempts)counts.set(a.account_id,(counts.get(a.account_id)??0)+1);
    renderRows('traffic-list',Array.from(counts,([account,count])=>meter(account,count,attempts.attempts.length)),'Nenhuma tentativa registrada.');
    attemptHistory.set(attempts.attempts.map(a=>listRow((states[a.state]??a.state)+' · '+a.id,'Conta: '+a.account_id+' · Vínculo: '+a.provider_id+' · '+time(a.started_at)+(a.upstream_status?' · HTTP '+a.upstream_status:'')+(a.upstream_message_id?' · ID externo: '+a.upstream_message_id:''))));
    reconciliationHistory.set(reconciliations.reconciliations.map(r=>listRow((states[r.decision]??r.decision)+' · '+time(r.created_at),'Auditoria: '+r.id+(r.dispatch_id?' · Tentativa: '+r.dispatch_id:'')+(r.job_id?' · Job: '+r.job_id:'')+(r.provider_id?' · ID externo: '+r.provider_id:''))));
  }
  async function loadBackups(){
    const seq=++backupSeq;const data=await json<BackupStatus>('/v1/admin/backups');if(seq!==backupSeq)return;
    el('backup-status').textContent=data.enabled?'Intervalo: '+(data.intervalSeconds! / 3600).toLocaleString('pt-BR')+' h · Retenção: '+data.retain+' snapshots'+(data.lastError?' · Última tentativa falhou':''):'Desativado. Configure MAILMESH_BACKUP_DIR no servidor.';
    el<HTMLButtonElement>('backup-create').disabled=!data.enabled;
    renderRows('backup-list',data.snapshots.map(item=>listRow(new Date(item.createdAt).toLocaleString('pt-BR'),item.id+' · '+(Object.values(item.files).reduce((n,f)=>n+f.size,0)/1024).toFixed(1)+' KiB · Integridade verificada na criação')),'Nenhum snapshot disponível.');
  }
  el('backup-create').addEventListener('click',()=>{void run(async()=>{if(!await confirmAction('Criar snapshot dos bancos agora? O serviço pode pausar brevemente.'))return;const button=el<HTMLButtonElement>('backup-create');button.disabled=true;try{await json('/v1/admin/backups',{method:'POST'});await loadBackups();notice('Backup verificado e salvo.');}finally{if(el('backup-status').textContent?.startsWith('Intervalo:'))button.disabled=false;}});});
  async function loadOperations(){
    const seq=++operationSeq;
    const data=await json<{routing:Record<string,number>;webhooks:Record<string,number>;accounts:Usage[];circuits:Circuit[];accountCircuits:Circuit[]}>('/v1/admin/metrics');
    if(seq!==operationSeq)return;
    const labels:Record<string,string>={accepted:'Aceites',replayed:'Replays',uncertain:'Incertos',failovers:'Failovers',quotaExhausted:'Cotas esgotadas',unknownEvents:'Eventos desconhecidos',authFailures:'Falhas de autenticação',authRateLimited:'Autenticação limitada'};
    renderRows('metrics-list',Object.entries({...data.routing,...data.webhooks}).map(([key,value])=>{const item=node('div');item.className='summary-item';item.append(node('strong',String(value)),node('span',labels[key]??key));return item;}));
    renderRows('circuit-list',[...data.circuits.map(c=>listRow('Vínculo · '+c.id,(c.open?'Aberto / em teste':'Fechado')+' · Falhas: '+c.failures)),...data.accountCircuits.map(c=>listRow('Conta · '+c.id,'Cooldown ativo'))],'Nenhum circuito com falhas ou cooldown.');
    renderRows('overview-metrics',Object.entries(data.routing).map(([key,value])=>{const item=node('div');item.className='summary-item';item.append(node('strong',String(value)),node('span',labels[key]??key));return item;}));
    el('metrics-updated').textContent='Atualizado em '+new Date().toLocaleTimeString('pt-BR');
  }
  function setProjects(projects:Project[]){const previous=val('audit-project');fill('audit-project',projects.map(p=>({id:p.id,label:p.name+(p.active?'':' (desativado)')})));if(previous!==val('audit-project')){historySeq++;jobs=[];resetInspection();jobHistory.clear();attemptHistory.clear();reconciliationHistory.clear();el('traffic-list').replaceChildren();}}
  el('refresh-accounts').addEventListener('click',()=>void run(loadAccounts));
  el('refresh-operations').addEventListener('click',()=>void run(loadOperations));
  el('refresh-history').addEventListener('click',()=>void run(loadHistory));
  el('refresh-backups').addEventListener('click',()=>void run(loadBackups));
  el('audit-project').addEventListener('change',()=>{jobs=[];resetInspection();jobHistory.clear();attemptHistory.clear();reconciliationHistory.clear();el('traffic-list').replaceChildren();void run(loadHistory);});
  el('job-filter').addEventListener('change',renderJobs);
  el('inspect-key').addEventListener('input',resetInspection);
  el('new-account').addEventListener('submit',event=>{event.preventDefault();void run(async()=>{
    await json('/v1/admin/provider-accounts',body('POST',{kind:val('account-kind'),name:val('account-name'),perMinute:Number(val('account-minute')),daily:Number(val('account-daily')),monthly:val('account-monthly')?Number(val('account-monthly')):null}));el<HTMLInputElement>('account-name').value='';await loadAccounts();await refreshProject();notice('Conta criada.');
  });});
  el('new-credential').addEventListener('submit',event=>{event.preventDefault();void run(async()=>{
    try{await json('/v1/admin/provider-credentials',body('POST',{accountId:val('credential-account'),token:val('credential-token')}));}finally{el<HTMLInputElement>('credential-token').value='';}
    await loadAccounts();await refreshProject();notice('Credencial criada.');
  });});
  el('link-credential').addEventListener('submit',event=>{event.preventDefault();void run(async()=>{
    const id=selected();if(!id)return;await json(projectPath(id)+'/provider-links',body('POST',{credentialId:val('link-select'),priority:Number(val('link-priority')),weight:Number(val('link-weight'))}));await refreshProject();notice('Credencial vinculada.');
  });});
  el('inspect-delivery').addEventListener('submit',event=>{event.preventDefault();void run(async()=>{
    resetInspection();const seq=inspectionSeq,projectId=val('audit-project'),key=val('inspect-key');if(!projectId)return;
    const result=await json<Inspection>(projectPath(projectId)+'/deliveries/inspect',body('POST',{idempotencyKey:key}));
    if(seq!==inspectionSeq||projectId!==val('audit-project')||key!==val('inspect-key'))return;
    renderRows('inspect-result',[listRow(states[result.phase]??result.phase,'Criado: '+time(result.createdAt)+(result.providerMessageId?' · ID externo: '+result.providerMessageId:'')),
      ...result.events.map(e=>listRow(eventLabels[e.type]??e.type,time(e.occurredAt)+' · '+(e.recipientRef?'Destinatário anonimizado: '+e.recipientRef.slice(0,12):'Evento da mensagem'))),
      ...(!result.events.length?[empty('Nenhum evento de entrega registrado.')]:[])]);
    if(result.phase==='uncertain'){inspected={projectId,key};el('reconcile-delivery').hidden=false;}
  });});
  el('reconcile-delivery').addEventListener('submit',event=>{event.preventDefault();void run(async()=>{
    if(!inspected||inspected.projectId!==val('audit-project')||inspected.key!==val('inspect-key')||!el<HTMLInputElement>('reconcile-confirm').checked)return;
    const decision=val('reconcile-decision'),providerMessageId=val('reconcile-message').trim();
    if(decision==='accepted'&&!providerMessageId){notice('Informe o ID externo verificado.',true);return;}
    const before=inspected;
    if(!await confirmAction('Registrar a decisão de reconciliação? Esta ação não envia e-mail.')||inspected!==before)return;
    await json(projectPath(inspected.projectId)+'/deliveries/reconcile',body('POST',{idempotencyKey:inspected.key,decision,confirmation:'I_HAVE_CHECKED_PROVIDER_RECORDS',...(decision==='accepted'?{providerMessageId}:{})}));resetInspection();await loadHistory();notice('Reconciliação registrada.');
  });});
  function clear(){accountSeq++;operationSeq++;historySeq++;backupSeq++;resetInspection();jobs=[];jobHistory.clear();attemptHistory.clear();reconciliationHistory.clear();
    for(const id of ['account-list','credential-list','metrics-list','circuit-list','job-list','attempt-list','reconciliation-list','credential-account','link-select','audit-project','account-kind','backup-list','backup-status','traffic-list','overview-metrics','metrics-updated'])el(id).replaceChildren();
    el<HTMLButtonElement>('backup-create').disabled=true;
    for(const id of ['new-account','new-credential','link-credential','inspect-delivery'])el<HTMLFormElement>(id).reset();
  }
  return {loadAccounts,loadOperations,loadHistory,loadBackups,setProjects,syncCredentialLinks,clear};
}
