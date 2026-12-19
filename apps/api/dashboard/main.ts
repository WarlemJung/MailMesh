type Project = { id: string; name: string; active: number };
type Provider = { id: string; kind: string; priority: number; enabled: number };
type ProjectKey = { id: string; name: string; revoked: number };
type SendResult = { accepted: boolean; provider?: string; providerMessageId: string; replayed?: boolean };
let adminKey = '';
let projects: Project[] = [];
let selectedProject = '';
const byId = <T extends HTMLElement>(name: string): T => {
  const el = document.getElementById(name);
  if (!el) throw new Error('Missing UI element: ' + name);
  return el as T;
};
const value = (name: string) => byId<HTMLInputElement>(name).value;
function notice(message: string, error = false) {
  const el = byId<HTMLParagraphElement>('notice');
  el.textContent = message;
  el.dataset.error = String(error);
  el.hidden = false;
}
async function json<T>(path: string, init: RequestInit = {}, key = adminKey): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + key);
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, { ...init, headers });
  const data: unknown = await response.json().catch(() => ({}));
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
function record(name: string, meta: string, action: string, onClick: () => void): HTMLElement {
  const row = document.createElement('div');
  row.className = 'record';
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
  button.addEventListener('click', onClick);
  row.append(details, button);
  return row;
}
async function loadProjects() {
  projects = (await json<{projects: Project[]}>('/v1/admin/projects')).projects;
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
  byId('projects-count').textContent = String(projects.length);
  byId('project-panels').hidden = !selectedProject;
  if (selectedProject) await loadDetails();
}
async function loadDetails() {
  if (!selectedProject) return;
  const projectId = encodeURIComponent(selectedProject);
  const [providerData, keyData] = await Promise.all([
    json<{providers: Provider[]}>(`/v1/admin/projects/${projectId}/providers`),
    json<{keys: ProjectKey[]}>(`/v1/admin/projects/${projectId}/keys`),
  ]);
  const providers = byId('providers-list');
  providers.replaceChildren();
  for (const p of providerData.providers) {
    providers.appendChild(record(p.kind.toUpperCase(), `Priority: ${p.priority} • ${p.enabled ? 'Active' : 'Disabled'}`,
      p.enabled ? 'Disable' : 'Disabled', () => {
        if (!p.enabled) return;
        void execute(async () => {
          await json(`/v1/admin/projects/${projectId}/providers/${encodeURIComponent(p.id)}`,{method:'DELETE'});
          await loadDetails();
          notice('Provider disabled.');
        });
      }));
  }
  if (!providerData.providers.length) providers.appendChild(label('No providers configured yet.'));
  const keys = byId('keys-list');
  keys.replaceChildren();
  for (const k of keyData.keys) {
    keys.appendChild(record(k.name, k.revoked ? 'Revoked' : 'Active', k.revoked ? 'Revoked' : 'Revoke', () => {
      if (k.revoked) return;
      void execute(async () => {
        await json(`/v1/admin/projects/${projectId}/keys/${encodeURIComponent(k.id)}`,{method:'DELETE'});
        await loadDetails();
        notice('Project key revoked.');
      });
    }));
  }
  if (!keyData.keys.length) keys.appendChild(label('No project keys created yet.'));
  byId('providers-count').textContent = String(providerData.providers.filter(p=>p.enabled).length);
  byId('keys-count').textContent = String(keyData.keys.filter(k=>!k.revoked).length);
}
async function execute(fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (err) { notice(err instanceof Error ? err.message : 'Unexpected error', true); }
}
byId<HTMLFormElement>('login-form').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async () => {
    const entered = value('admin-key').trim();
    if (!entered) return;
    adminKey = entered;
    try { await loadProjects(); }
    catch (err) { adminKey = ''; throw err; }
    byId<HTMLInputElement>('admin-key').value = '';
    byId('gate').hidden = true;
    byId('app').hidden = false;
    byId('logout').hidden = false;
    notice('Connected. Admin secret is held only in this tab’s memory.');
  });
});
byId('logout').addEventListener('click', () => {
  adminKey = ''; selectedProject = ''; projects = [];
  byId('gate').hidden = false;
  byId('app').hidden = true;
  byId('logout').hidden = true;
  byId('secret-result').hidden = true;
  byId('generated-key').textContent = '';
  byId<HTMLInputElement>('send-key').value = '';
  notice('Console locked.');
});
byId<HTMLSelectElement>('projects').addEventListener('change', event => {
  selectedProject = (event.target as HTMLSelectElement).value;
  byId('secret-result').hidden = true;
  byId('generated-key').textContent = '';
  void execute(loadDetails);
});
byId<HTMLFormElement>('new-project').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const p = await json<{id:string}>('/v1/admin/projects',{method:'POST',body:JSON.stringify({name:value('project-name')})});
    selectedProject = p.id;
    byId<HTMLInputElement>('project-name').value = '';
    await loadProjects();
    notice('Project created.');
  });
});
byId<HTMLFormElement>('new-provider').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const token = value('provider-token');
    await json(`/v1/admin/projects/${encodeURIComponent(selectedProject)}/providers`,{
      method:'POST',
      body:JSON.stringify({kind:value('provider-type'),priority:Number(value('provider-priority')),token}),
    });
    byId<HTMLInputElement>('provider-token').value='';
    await loadDetails();
    notice('Provider added; credential encrypted at rest.');
  });
});
byId<HTMLFormElement>('new-key').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const result = await json<{token:string}>(`/v1/admin/projects/${encodeURIComponent(selectedProject)}/keys`,{
      method:'POST',body:JSON.stringify({name:value('key-name')}),
    });
    byId<HTMLInputElement>('key-name').value='';
    byId('generated-key').textContent=result.token;
    byId('secret-result').hidden=false;
    await loadDetails();
    notice('Project key generated. Copy it now; it will not be displayed again.');
  });
});
byId('copy-key').addEventListener('click', () => {
  void execute(async()=>{
    await navigator.clipboard.writeText(byId('generated-key').textContent ?? '');
    notice('Key copied. Store it in your secret manager.');
  });
});
byId<HTMLFormElement>('send-test').addEventListener('submit', event => {
  event.preventDefault();
  void execute(async()=>{
    const confirmation = window.confirm('Send a real email to the specified recipient?');
    if (!confirmation) return;
    const projectKey = value('send-key');
    const payload = { from:value('send-from'),to:[value('send-to')],subject:value('send-subject'),
      text:byId<HTMLTextAreaElement>('send-text').value,idempotencyKey:crypto.randomUUID() };
    const result = await json<SendResult>('/v1/emails',{method:'POST',body:JSON.stringify(payload)},projectKey);
    notice(`Provider accepted the message (${result.provider ?? 'unknown'}), id: ${result.providerMessageId}. Final delivery not confirmed.`);
  });
});
