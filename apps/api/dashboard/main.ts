import {confirmAction,dismissConfirmation} from './dialog.js';
import {createAdminUI} from './admin.js';
import { createTestSendTracker } from './send-idempotency.js';
import { projectCountLabel } from './ux-state.js';

const testSend = createTestSendTracker();
let noticeTimer: number | undefined;
let testSendBusy = false;
let loginBusy=false;
type Project = { id: string; name: string; active: number };
type Provider = { credentialId:string; id: string; kind: string; priority: number; enabled: number; weight:number; accountId:string };
type ProviderAccount = {id:string;kind:string;name:string;per_minute:number;daily:number;monthly:number|null;webhookConfigured:number};
let providerAccounts:ProviderAccount[]=[];
type ProjectKey = { id: string; name: string; revoked: number };
type SendResult = { accepted: boolean; provider?: string; providerMessageId: string; replayed?: boolean };
let adminKey = '';
let generatedKeyId = '';
let sessionEpoch=0;
let projects: Project[] = [];
let selectedProject = '';
let currentProviders: Provider[] = [];
const byId = <T extends HTMLElement>(name: string): T => {
  const el = document.getElementById(name);
  if (!el) throw new Error('Missing UI element: ' + name);
  return el as T;
};
const value = (name: string) => byId<HTMLInputElement>(name).value;
function notice(message: string, error = false) {
  const el = byId<HTMLParagraphElement>('notice');
  const translations: Record<string,string> = {
    unauthorized:'Chave inválida ou acesso não autorizado.',
    auth_rate_limited:'Muitas tentativas de acesso. Tente novamente após o intervalo indicado.',
    account_in_use:'A conta está em uso ou possui histórico. Desative as credenciais para interromper novos envios.',
    backup_failed:'Não foi possível criar ou consultar backups. Verifique o armazenamento do servidor.',
    backup_disabled:'Backup desativado no servidor.',
    credential_link_unavailable:'Credencial indisponível ou já vinculada.',
    no_provider:'Este projeto não possui provedor ativo.',
    provider_configuration:'Credencial do provedor rejeitada. Confira o token e o remetente verificado.',
    provider_rate_limit:'O provedor atingiu o limite de envio.',
    provider_timeout:'Tempo de resposta do provedor excedido. Verifique o estado antes de repetir.',
    provider_validation:'O provedor rejeitou os dados da mensagem.',
    delivery_uncertain:'Resultado incerto: consulte o histórico do provedor antes de reenviar.',
    delivery_state_unconfirmed:'O aceite ocorreu, mas não foi possível confirmar o registro local.',
    all_provider_circuits_open:'Os provedores estão temporariamente indisponíveis.',
    idempotency_closed:'Envio encerrado. A chave não pode ser reutilizada.',
    idempotency_pending:'Envio pendente: verifique o provedor antes de tentar novamente.',
    idempotency_conflict:'Esta chave de idempotência já foi usada com outra mensagem.',
    rate_limit:'Limite de mensagens por minuto atingido.',
    daily_quota:'Cota diária de destinatários atingida.',
    storage_unavailable:'Armazenamento indisponível. Verifique o serviço.',
    not_found:'Registro não encontrado ou indisponível.',
  };
  byId('notice-message').textContent = translations[message] ?? message;
  el.dataset.error = String(error);
  el.hidden = false;
  if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { el.hidden = true; }, error ? 10000 : 6500);
}
async function json<T>(path: string, init: RequestInit = {}, key = adminKey): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + key);
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const epoch=sessionEpoch;
  const response = await fetch(path, { ...init, headers, cache:'no-store' });
  if(epoch!==sessionEpoch)throw new Error('Sessão encerrada.');
  if(response.status===401 && path.startsWith('/v1/admin/')){lockDashboard();throw new Error('unauthorized');}
  const data: unknown = await response.json().catch(() => ({}));
  if(epoch!==sessionEpoch && response.status!==401)throw new Error('Sessão encerrada.');
  if (!response.ok) {
    const code = data && typeof data === 'object' && 'error' in data ? String(data.error) : 'HTTP ' + response.status;
    throw new Error(code);
  }
  return data as T;
}
function label(text: string): HTMLElement {
  const span = document.createElement('span');
  span.textContent = text;
  return span;
}
function record(name: string, meta: string, action: string, onClick: () => void, disabled = false): HTMLElement {
  const row = document.createElement('div');
  row.className = 'record';
  row.setAttribute('role','listitem');
  const details = document.createElement('div');
  const title = document.createElement('strong');
  title.textContent = name;
  const subtitle = document.createElement('small');
  subtitle.textContent = meta;
  details.append(title, subtitle);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost danger';
  button.textContent = action;
  button.disabled = disabled;
  button.setAttribute('aria-label',action + ': ' + name);
  button.addEventListener('click', onClick);
  row.append(details, button);
  return row;
}
type ViewName = 'overview' | 'projects' | 'providers' | 'keys' | 'send' | 'accounts' | 'operations' | 'queue' | 'deliveries' | 'backups';
const globalView=(view:ViewName)=>!['providers','keys','send'].includes(view);
let activeView: ViewName = 'overview';
function menu(open:boolean){
  byId('workspace-nav').classList.toggle('is-open',open);
  byId('menu-toggle').setAttribute('aria-expanded',String(open));
}
byId('menu-toggle').addEventListener('click',()=>menu(byId('menu-toggle').getAttribute('aria-expanded')!=='true'));
function showView(next: ViewName) {
  activeView = selectedProject || globalView(next) ? next : 'overview';
  document.querySelectorAll<HTMLButtonElement>('[data-view-target]').forEach(button => {
    const view = button.dataset.viewTarget as ViewName;
    const active = view === activeView;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.disabled = !globalView(view) && !selectedProject;
  });
  document.querySelectorAll<HTMLElement>('[data-view]').forEach(panel => {
    panel.hidden = panel.dataset.view !== activeView;
  });
  byId('history-context').hidden=!['queue','deliveries'].includes(activeView);
}
function refreshView(view:ViewName){
  if(view==='accounts')void execute(adminUI.loadAccounts);
  if(view==='overview'||view==='operations')void execute(adminUI.loadOperations);
  if(view==='queue'||view==='deliveries')void execute(adminUI.loadHistory);
  if(view==='backups')void execute(adminUI.loadBackups);
}
document.querySelectorAll<HTMLButtonElement>('[data-view-target]').forEach(button => {
  button.addEventListener('click', () => {
    const view=button.dataset.viewTarget as ViewName;showView(view);menu(false);refreshView(activeView);
    if(matchMedia('(max-width:899px)').matches)byId('menu-toggle').focus();
  });
});
window.setInterval(()=>{
  if(activeView==='operations'&&!document.hidden&&!byId('app').hidden&&byId<HTMLInputElement>('auto-refresh').checked)
    void execute(adminUI.loadOperations);
},30000);
function renderRouting(){
  const list=byId('routing-preview');list.replaceChildren();
  const active=currentProviders.filter(p=>p.enabled);
  if(!active.length){list.textContent='Nenhum vínculo ativo neste projeto.';return;}
  const priority=Math.min(...active.map(p=>p.priority)),primary=active.filter(p=>p.priority===priority);
  const total=primary.reduce((n,p)=>n+p.weight,0);
  for(const p of active){
    const row=document.createElement('div');row.className='quota-meter';
    const name=providerAccounts.find(a=>a.id===p.accountId)?.name??p.kind;
    const title=document.createElement('span');title.textContent=name+' · '+p.kind.toUpperCase()+' · Prioridade '+p.priority;
    row.append(title);
    if(p.priority===priority){
      const meter=document.createElement('progress');meter.max=total;meter.value=p.weight;
      meter.setAttribute('aria-label',name+' peso relativo');
      const value=document.createElement('span');value.textContent=(100*p.weight/total).toFixed(1)+'% do peso primário';
      row.append(meter,value);
    }else{const hint=document.createElement('span');hint.textContent='Contingência';row.append(hint);}
    list.append(row);
  }
}
function syncProjectHeader() {
  const project = projects.find(item => item.id === selectedProject);
  byId('active-project-name').textContent = project?.name ?? 'Nenhum projeto selecionado';
  byId<HTMLInputElement>('rename-project-name').value = project?.name ?? '';
  byId('project-management').hidden = !project;
  byId<HTMLButtonElement>('deactivate-project').disabled = !project;
}
async function loadProjects() {
  const allProjects = (await json<{projects: Project[]}>('/v1/admin/projects')).projects;
  adminUI.setProjects(allProjects);
  projects = allProjects.filter(project=>Boolean(project.active));
  const inactive = allProjects.filter(project=>!project.active);
  byId('archived-projects').hidden = !inactive.length;
  byId('archived-count').textContent = String(inactive.length);
  const archivedList = byId('archived-list');
  archivedList.replaceChildren();
  for(const project of inactive) {
    const name = document.createElement('p');
    name.textContent = project.name + ' · Desativado';
    archivedList.appendChild(name);
  }
  const select = byId<HTMLSelectElement>('projects');
  select.replaceChildren();
  for (const project of projects) {
    const option = document.createElement('option');
    option.value = project.id;
    option.textContent = project.name;
    select.appendChild(option);
  }
  if (!projects.find(project => project.id === selectedProject)) selectedProject = projects[0]?.id ?? '';
  select.value = selectedProject;
  select.disabled = !selectedProject;
  byId('empty-project').hidden = Boolean(selectedProject);
  syncProjectHeader();
  byId('projects-count').textContent = String(projects.length);
  byId('projects-count-label').textContent = projectCountLabel(projects.length);
  byId('project-panels').hidden = !selectedProject;
  if (selectedProject) await loadDetails();
  else { currentProviders = []; renderRouting(); byId('providers-count').textContent = '0'; byId('keys-count').textContent = '0'; }
  showView(activeView);
}
function syncAccountSelect() {
  const select=byId<HTMLSelectElement>('provider-account');
  const kind=value('provider-type');
  select.replaceChildren();
  for(const account of providerAccounts.filter(a=>a.kind===kind)){
    const option=document.createElement('option');
    option.value=account.id;option.textContent=account.name;
    select.append(option);
  }
}
byId('provider-type').addEventListener('change',syncAccountSelect);
function makeProviderRow(p: Provider, projectId: string): HTMLElement {
  const row = record(p.kind.toUpperCase()+' · '+(providerAccounts.find(a=>a.id===p.accountId)?.name??p.accountId),
    'Prioridade: ' + p.priority + ' • Peso: '+p.weight+' • ' + (p.enabled ? 'Ativo' : 'Desativado'),
    p.enabled ? 'Desativar' : 'Desativado', () => {
      if (!p.enabled) return;
      void execute(async () => {
        if(!await confirmAction('Desativar este provedor? Novos envios deixarão de utilizá-lo.')||selectedProject!==decodeURIComponent(projectId))return;
        await json('/v1/admin/projects/' + projectId + '/providers/' + encodeURIComponent(p.id), {method:'DELETE'});
        await loadDetails();
        notice('Provedor desativado.');
      });
    }, !p.enabled);
  row.classList.add('provider-record');
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'ghost priority-toggle';
  edit.textContent = 'Editar roteamento';
  edit.disabled = !p.enabled;
  edit.setAttribute('aria-label','Editar roteamento de ' + p.kind.toUpperCase());
  const editor = document.createElement('form');
  editor.id = 'priority-editor-' + p.id;
  editor.className = 'priority-editor';
  editor.hidden = true;
  const inputId = 'priority-edit-' + p.id;
  const labelElement = document.createElement('label');
  labelElement.htmlFor = inputId;
  labelElement.textContent = 'Nova prioridade (0–10000)';
  const inputElement = document.createElement('input');
  inputElement.id = inputId;
  inputElement.type = 'number';
  inputElement.min = '0'; inputElement.max = '10000'; inputElement.step = '1';
  inputElement.required = true;
  inputElement.value = String(p.priority);
  const save = document.createElement('button');
  save.type = 'submit'; save.textContent = 'Salvar roteamento';
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.className = 'ghost'; cancel.textContent = 'Cancelar';
  cancel.addEventListener('click', () => {editor.hidden = true; edit.setAttribute('aria-expanded','false');});
  edit.setAttribute('aria-expanded','false');
  edit.setAttribute('aria-controls', editor.id);
  edit.addEventListener('click', () => {
    editor.hidden = !editor.hidden;
    edit.setAttribute('aria-expanded', String(!editor.hidden));
    if (!editor.hidden) inputElement.focus();
  });
  const weightLabel=document.createElement('label');weightLabel.htmlFor='weight-'+p.id;weightLabel.textContent='Peso (1–100)';
  const weight=document.createElement('input');weight.id=weightLabel.htmlFor;weight.type='number';weight.min='1';weight.max='100';weight.step='1';weight.required=true;weight.value=String(p.weight);
  editor.append(labelElement,inputElement,weightLabel,weight,save,cancel);
  editor.addEventListener('submit', event => {
    event.preventDefault();
    const priority = Number(inputElement.value);
    if (!Number.isSafeInteger(priority) || priority < 0 || priority > 10000) {
      notice('A prioridade deve ser um inteiro entre 0 e 10000.',true); return;
    }
    void execute(async () => {
      if (selectedProject !== decodeURIComponent(projectId)) return;
      save.disabled = true;
      try {
        await json('/v1/admin/projects/' + projectId + '/providers/' + encodeURIComponent(p.id),
          {method:'PATCH',body:JSON.stringify({priority,weight:Number(weight.value)})});
        await loadDetails();
        notice('Roteamento atualizado. A nova prioridade e peso valem para os próximos envios.');
      } finally {save.disabled = false;}
    });
  });
  const destructive = row.lastElementChild;
  if (destructive) row.insertBefore(edit, destructive);
  row.appendChild(editor);
  return row;
}
async function loadDetails() {
  if (!selectedProject) return;
  const expectedProject = selectedProject;
  const projectId = encodeURIComponent(selectedProject);
  const [providerData, keyData, accountData, kindData, credentialData] = await Promise.all([
    json<{providers: Provider[]}>(`/v1/admin/projects/${projectId}/providers`),
    json<{keys: ProjectKey[]}>(`/v1/admin/projects/${projectId}/keys`),
    json<{accounts:ProviderAccount[]}>('/v1/admin/provider-accounts'),
    json<{kinds:string[]}>('/v1/admin/provider-kinds'),
    json<{credentials:{id:string;accountId:string;kind:string;enabled:number}[]}>('/v1/admin/provider-credentials'),
  ]);
  if (selectedProject !== expectedProject) return;
  const providers = byId('providers-list');
  providers.replaceChildren();
  currentProviders = providerData.providers;
  providerAccounts=accountData.accounts;
  const kindSelect=byId<HTMLSelectElement>('provider-type');
  const previousKind=kindSelect.value;kindSelect.replaceChildren();
  for(const kind of kindData.kinds) {
    const option=document.createElement('option');option.value=kind;option.textContent=kind[0]!.toUpperCase()+kind.slice(1);kindSelect.append(option);
  }
  if(kindData.kinds.includes(previousKind))kindSelect.value=previousKind;
  syncAccountSelect();
  adminUI.syncCredentialLinks(credentialData.credentials,providerAccounts,currentProviders.filter(p=>p.enabled).map(p=>p.credentialId));
  for (const p of currentProviders) providers.appendChild(makeProviderRow(p,projectId));
  const enabled = currentProviders.filter(p=>p.enabled);
  const suggested = enabled.length ? Math.min(...enabled.map(p=>p.priority)) : 0;
  byId<HTMLInputElement>('provider-priority').value = String(suggested);
  byId('provider-priority-hint').textContent = 'Sugestão: ' + suggested + ' (mesma faixa para distribuir carga).';
  const duplicates = enabled.filter((p,i)=>enabled.some((other,j)=>j!==i && other.priority===p.priority));
  const warning = byId('provider-tie-warning');
  warning.hidden = duplicates.length===0;
  warning.textContent = duplicates.length ? 'Provedores com a mesma prioridade dividem a carga conforme seus pesos.' : '';
  if (!providerData.providers.length) {
    const empty = label('Nenhum provedor cadastrado. Abra “Adicionar provedor” para começar.');
    empty.className = 'empty-list';
    providers.appendChild(empty);
    byId<HTMLDetailsElement>('provider-setup').open = true;
  }
  const keys = byId('keys-list');
  keys.replaceChildren();
  for (const k of keyData.keys) {
    keys.appendChild(record(k.name, k.revoked ? 'Revogada' : 'Ativa', k.revoked ? 'Revogada' : 'Revogar', () => {
      if (k.revoked) return;
      void execute(async () => {
        if(!await confirmAction('Revogar esta chave? A aplicação que utiliza essa chave perderá o acesso.')||selectedProject!==decodeURIComponent(projectId))return;
        await json(`/v1/admin/projects/${projectId}/keys/${encodeURIComponent(k.id)}`,{method:'DELETE'});
        if(generatedKeyId===k.id)clearGeneratedKey();
        await loadDetails();
        notice('Chave API revogada.');
      });
    }, Boolean(k.revoked)));
  }
  if (!keyData.keys.length) {
    const empty = label('Nenhuma chave criada. Abra “Gerar nova chave” para começar.');
    empty.className = 'empty-list';
    keys.appendChild(empty);
    byId<HTMLDetailsElement>('key-setup').open = true;
  }
  renderRouting();
  byId('providers-count').textContent = String(providerData.providers.filter(p=>p.enabled).length);
  const activeKeys = keyData.keys.filter(k=>!k.revoked).length;
  byId('keys-count').textContent = String(activeKeys);
  byId('keys-count-label').textContent = activeKeys===1 ? 'Chave ativa do projeto' : 'Chaves ativas do projeto';
  const activeProviders = providerData.providers.filter(p=>p.enabled).length;
  byId('providers-count-label').textContent = activeProviders===1 ? 'Provedor ativo do projeto' : 'Provedores ativos do projeto';
}
async function execute(fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (err) { notice(err instanceof Error ? err.message : 'Unexpected error', true); }
}
byId<HTMLFormElement>('login-form').addEventListener('submit', event => {
  event.preventDefault();
  if(loginBusy)return;loginBusy=true;
  void execute(async () => {
    try{
    const entered = value('admin-key').trim();
    sessionEpoch++;
    if (!entered) return;
    adminKey = entered;
    try { await loadProjects(); }
    catch (err) { adminKey = ''; throw err; }
    byId<HTMLInputElement>('admin-key').value = '';
    byId('gate').hidden = true;
    byId('app').hidden = false;
    byId('logout').hidden = false;
    byId('welcome-intro').hidden = true;
    showView('overview');refreshView('overview');
    notice('Painel desbloqueado. A chave administrativa permanece apenas na memória desta aba.');
    }finally{loginBusy=false;}
  });
});
function clearGeneratedKey(){
  generatedKeyId='';byId('secret-result').hidden=true;byId('generated-key').textContent='';
}
function lockDashboard(){
  sessionEpoch++;dismissConfirmation();clearGeneratedKey();adminUI.clear();menu(false);byId<HTMLInputElement>('auto-refresh').checked=false;
  adminKey = ''; selectedProject = ''; projects = []; currentProviders = []; providerAccounts=[];
  byId('gate').hidden = false;
  byId('app').hidden = true;
  byId('logout').hidden = true;
  clearGeneratedKey();
  byId<HTMLInputElement>('send-key').value = '';
  testSend.clear();
  byId<HTMLInputElement>('provider-token').value = '';
  byId('welcome-intro').hidden = false;
  for(const id of ['send-from','send-to','rename-project-name',
    'project-name','key-name','admin-key','send-reply','send-cc','send-bcc','send-html']) byId<HTMLInputElement>(id).value = '';
  byId<HTMLSelectElement>('send-mode').value='sync';byId('send-receipt').textContent='';
  byId<HTMLInputElement>('send-subject').value=byId<HTMLInputElement>('send-subject').defaultValue;
  byId<HTMLTextAreaElement>('send-text').value=byId<HTMLTextAreaElement>('send-text').defaultValue;
  document.querySelectorAll<HTMLDetailsElement>('details').forEach(details=>{details.open=false;});
  for(const id of ['providers-list','keys-list','archived-list']) byId(id).replaceChildren();
  byId<HTMLSelectElement>('projects').replaceChildren();
  byId('active-project-name').textContent = 'Escolha um projeto';
  for(const id of ['projects-count','providers-count','keys-count','archived-count']) byId(id).textContent = '0';
  byId('keys-count-label').textContent = 'Chaves ativas do projeto';
  byId('providers-count-label').textContent = 'Provedores ativos do projeto';
  byId('projects-count-label').textContent = 'Projetos';
  byId('routing-preview').replaceChildren();
  byId('project-management').hidden = true;
  byId('archived-projects').hidden = true;
  byId('provider-tie-warning').hidden = true;
  byId('provider-tie-warning').textContent = '';
  byId('project-panels').hidden = true;
  showView('overview');
  notice('Painel bloqueado.');
}
byId('logout').addEventListener('click',lockDashboard);
byId('dismiss-notice').addEventListener('click',()=>{byId('notice').hidden=true;window.clearTimeout(noticeTimer);});
byId<HTMLSelectElement>('projects').addEventListener('change', event => {
  selectedProject = (event.target as HTMLSelectElement).value;
  currentProviders=[];renderRouting();byId('providers-list').replaceChildren();byId('keys-list').replaceChildren();byId('providers-count').textContent='—';byId('keys-count').textContent='—';
  syncProjectHeader();
  clearGeneratedKey();
  byId<HTMLInputElement>('send-key').value = '';
  testSend.clear();byId('send-receipt').textContent='';
  void execute(loadDetails);
});
byId<HTMLFormElement>('rename-project').addEventListener('submit',event=>{
  event.preventDefault();
  void execute(async()=>{
    if (!selectedProject) return;
    const name = value('rename-project-name').trim();
    if (!name) { notice('Informe um nome válido.',true); return; }
    await json('/v1/admin/projects/'+encodeURIComponent(selectedProject),
      {method:'PATCH',body:JSON.stringify({name})});
    await loadProjects();
    notice('Projeto renomeado. As chaves e provedores foram preservados.');
  });
});
byId<HTMLButtonElement>('deactivate-project').addEventListener('click',()=>{
  if (!selectedProject) return;
  const current = projects.find(p=>p.id===selectedProject);
  if (!current) return;
  void execute(async()=>{
    if(!await confirmAction('A desativação interrompe todas as chaves deste projeto e não pode ser revertida pelo painel.',current.name)||selectedProject!==current.id)return;
    const id=current.id;
    await json('/v1/admin/projects/'+encodeURIComponent(id),{method:'DELETE'});
    selectedProject = '';
    testSend.clear();
    clearGeneratedKey();
    byId<HTMLInputElement>('send-key').value = '';
    await loadProjects();
    showView('overview');
    notice('Projeto desativado. As chaves não autenticam mais; os dados foram preservados.');
  });
});
byId<HTMLFormElement>('new-project').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const name = value('project-name').trim();
    if (!name) { notice('Informe um nome de projeto válido.',true); return; }
    const p = await json<{id:string}>('/v1/admin/projects',{method:'POST',body:JSON.stringify({name})});
    selectedProject = p.id;
    byId<HTMLInputElement>('project-name').value = '';
    await loadProjects();
    showView('providers');
    notice('Projeto criado. Agora cadastre o provedor de e-mail.');
  });
});
byId<HTMLFormElement>('new-provider').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const token = value('provider-token');
    await json(`/v1/admin/projects/${encodeURIComponent(selectedProject)}/providers`,{
      method:'POST',
      body:JSON.stringify({kind:value('provider-type'),priority:Number(value('provider-priority')),weight:Number(value('provider-weight')),accountId:value('provider-account'),token}),
    });
    byId<HTMLInputElement>('provider-token').value='';
    await loadDetails();
    byId<HTMLDetailsElement>('provider-setup').open = false;
    notice('Provedor cadastrado. A credencial foi criptografada no servidor.');
  });
});
byId<HTMLFormElement>('new-key').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const result = await json<{id:string;token:string}>(`/v1/admin/projects/${encodeURIComponent(selectedProject)}/keys`,{
      method:'POST',body:JSON.stringify({name:value('key-name')}),
    });
    byId<HTMLInputElement>('key-name').value='';
    generatedKeyId=result.id;
    byId('generated-key').textContent=result.token;
    byId('secret-result').hidden=false;
    await loadDetails();
    byId<HTMLDetailsElement>('key-setup').open = false;
    notice('Chave API gerada. Copie agora, pois ela não será exibida novamente.');
  });
});
byId('copy-key').addEventListener('click', () => {
  void execute(async()=>{
    await navigator.clipboard.writeText(byId('generated-key').textContent ?? '');
    notice('Chave copiada. Guarde-a em um gerenciador de segredos.');
  });
});
byId<HTMLFormElement>('send-test').addEventListener('submit', event => {
  event.preventDefault();
  if (testSendBusy) return;
  void execute(async () => {
    const projectBefore=selectedProject;
    if (!await confirmAction('Enviar um e-mail real para os destinatários informados?')||testSendBusy||selectedProject!==projectBefore) return;
    testSendBusy = true;
    const button = byId<HTMLButtonElement>('send-test-submit');
    button.disabled = true;
    button.textContent = 'Enviando…';
    try {
      const projectKey = value('send-key');
      const epoch=sessionEpoch,projectAtStart=selectedProject;
      const split=(v:string)=>v.split(',').map(s=>s.trim()).filter(Boolean);
      const message = { from: value('send-from'), to: split(value('send-to')),
        subject: value('send-subject'), text: byId<HTMLTextAreaElement>('send-text').value,
        ...(value('send-html')?{html:value('send-html')} : {}),...(value('send-reply')?{replyTo:value('send-reply')} : {}),
        ...(value('send-cc')?{cc:split(value('send-cc'))}:{}),...(value('send-bcc')?{bcc:split(value('send-bcc'))}:{}) };
      const idempotencyKey = await testSend.idempotencyKey(selectedProject, projectKey, message);
      if(epoch!==sessionEpoch||projectAtStart!==selectedProject)return;
      byId('send-receipt').textContent='Chave de idempotência: '+idempotencyKey;
      const queued=value('send-mode')==='queue';
      const result = await json<SendResult & {jobId?:string;state?:string}>(queued?'/v1/email-jobs':'/v1/emails', {
        method: 'POST', body: JSON.stringify({...message, idempotencyKey}),
      }, projectKey);
      if(epoch!==sessionEpoch||projectAtStart!==selectedProject)return;
      testSend.confirmed();
      if(queued){byId('send-receipt').textContent+=' · Job: '+result.jobId+' · Estado: '+result.state;notice('Mensagem registrada na fila. Acompanhe em Fila e DLQ.');return;}
      notice('Mensagem aceita pelo provedor (' + (result.provider ?? 'não informado') +
        '), ID: ' + result.providerMessageId + '. A entrega final ainda não foi confirmada.');
    } finally {
      testSendBusy = false;
      button.disabled = false;
      button.textContent = 'Confirmar e enviar teste';
    }
  });
});

const adminUI=createAdminUI(json,execute,notice,()=>selectedProject,loadDetails);
