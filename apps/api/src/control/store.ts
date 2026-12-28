import { keyCheck } from '../storage/key-check.js';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';

import { providerKinds, type ProviderKind } from './registry.js';
export type { ProviderKind } from './registry.js';
export type ProviderConfig = { id: string; kind: ProviderKind; priority: number; token: string; weight: number; credentialId:string; accountId: string; perMinute: number; daily: number; monthly:number|null };
const str = (v: unknown) => String(v ?? '');

export function openControl(path: string, masterKey: Buffer) {
  if (masterKey.length !== 32) throw new Error('MAILMESH_MASTER_KEY must decode to exactly 32 bytes');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS project_keys (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, revoked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      kind TEXT NOT NULL CHECK(kind IN ('resend','brevo')), priority INTEGER NOT NULL,
      encrypted_token TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS provider_accounts (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
      per_minute INTEGER NOT NULL CHECK(per_minute>0),
      daily INTEGER NOT NULL CHECK(daily>0)
    );

    CREATE INDEX IF NOT EXISTS ix_keys_project ON project_keys(project_id);
    CREATE INDEX IF NOT EXISTS ix_providers_project ON providers(project_id, priority);`);
  for(const kind of providerKinds) db.prepare('INSERT OR IGNORE INTO provider_accounts(id,kind,name,per_minute,daily) VALUES (?,?,?,?,?)').run(kind+':default',kind,kind+' default',60,1000);
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(providers)').all();
    if (!columns.some(c=>c.name==='credential_id')) {
      // Preserve project binding IDs and the original ciphertext on upgrade.
      db.exec(`
        CREATE TABLE provider_credentials (
          id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES provider_accounts(id),
          encrypted_token TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        INSERT INTO provider_credentials(id,account_id,encrypted_token,nonce,tag,enabled,created_at)
          SELECT id,kind || ':default',encrypted_token,nonce,tag,enabled,created_at FROM providers;
        CREATE TABLE provider_bindings (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
          credential_id TEXT NOT NULL REFERENCES provider_credentials(id),
          priority INTEGER NOT NULL, weight INTEGER NOT NULL DEFAULT 1 CHECK(weight BETWEEN 1 AND 100),
          enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          UNIQUE(project_id,credential_id)
        );
        INSERT INTO provider_bindings(id,project_id,credential_id,priority,enabled,created_at)
          SELECT id,project_id,id,priority,enabled,created_at FROM providers;
        DROP TABLE providers;
        ALTER TABLE provider_bindings RENAME TO providers;
        CREATE INDEX ix_providers_project ON providers(project_id,priority);
      `);
    }
    const credentialColumns=db.prepare('PRAGMA table_info(provider_credentials)').all();
    if(!credentialColumns.some(c=>c.name==='cipher_version'))
      db.exec('ALTER TABLE provider_credentials ADD COLUMN cipher_version INTEGER NOT NULL DEFAULT 0 CHECK(cipher_version IN (0,1))');
    if(!db.prepare('PRAGMA table_info(provider_accounts)').all().some(c=>c.name==='monthly'))
      db.exec('ALTER TABLE provider_accounts ADD COLUMN monthly INTEGER CHECK(monthly IS NULL OR monthly>0)');
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK'); db.close(); throw error;}
  const hash = (value: string) => createHmac('sha256', masterKey).update(value).digest('hex');
  const encryptionKey=Buffer.from(hkdfSync('sha256',masterKey,Buffer.alloc(0),'mailmesh/credential-encryption/v1',32));
  const aad=(id:string, accountId:string)=>Buffer.from(JSON.stringify(['mailmesh',id,accountId]));
  const encrypt = (plaintext: string,id:string,accountId:string) => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce);
    cipher.setAAD(aad(id,accountId));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { encrypted: ciphertext.toString('base64'), nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  };
  const decrypt = (encrypted: string, nonce: string, tag: string,version:number,id:string,accountId:string) => {
    const decipher = createDecipheriv('aes-256-gcm', version===0?masterKey:encryptionKey, Buffer.from(nonce, 'base64'));
    if(version===1) decipher.setAAD(aad(id,accountId));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]).toString('utf8');
  };
  db.exec(`CREATE TABLE IF NOT EXISTS webhook_secrets (
    account_id TEXT PRIMARY KEY REFERENCES provider_accounts(id),
    encrypted_token TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL
  )`);
  const exists = (id: string) => Boolean(db.prepare('SELECT id FROM projects WHERE id=? AND active=1').get(id));
  return {
    masterCheck: keyCheck(db,masterKey,'control'),
    verifyLegacySecrets(queueVerified:boolean,projectToken?:string) {
      let verified=false;
      for(const row of db.prepare('SELECT * FROM provider_credentials').iterate()) {
        decrypt(str(row.encrypted_token),str(row.nonce),str(row.tag),Number(row.cipher_version),str(row.id),str(row.account_id));
        verified=true;
      }
      for(const row of db.prepare('SELECT * FROM webhook_secrets').iterate()) {
        decrypt(str(row.encrypted_token),str(row.nonce),str(row.tag),1,'webhook:'+row.account_id,str(row.account_id));
        verified=true;
      }
      if(verified || queueVerified || !db.prepare('SELECT 1 FROM project_keys LIMIT 1').get()) return;
      if(!projectToken || !db.prepare('SELECT 1 FROM project_keys WHERE digest=?').get(hash(projectToken)))
        throw Error('Legacy database requires MAILMESH_UPGRADE_PROJECT_KEY to verify the master key');
    },
    setWebhookSecret(accountId:string,secret:string) {
      if(!db.prepare('SELECT id FROM provider_accounts WHERE id=?').get(accountId)) return false;
      const encrypted=encrypt(secret,'webhook:'+accountId,accountId);
      db.prepare('INSERT INTO webhook_secrets(account_id,encrypted_token,nonce,tag) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET encrypted_token=excluded.encrypted_token,nonce=excluded.nonce,tag=excluded.tag')
        .run(accountId,encrypted.encrypted,encrypted.nonce,encrypted.tag);
      return true;
    },
    webhookSecret(accountId:string,kind:ProviderKind) {
      const row=db.prepare('SELECT w.encrypted_token,w.nonce,w.tag FROM webhook_secrets w JOIN provider_accounts a ON a.id=w.account_id WHERE w.account_id=? AND a.kind=?').get(accountId,kind);
      return row?decrypt(str(row.encrypted_token),str(row.nonce),str(row.tag),1,'webhook:'+accountId,accountId):null;
    },
    deleteWebhookSecret(accountId:string) {
      return Number(db.prepare('DELETE FROM webhook_secrets WHERE account_id=?').run(accountId).changes)===1;
    },
    close: () => db.close(),
    addProject(name: string) {
      const id = randomUUID();
      db.prepare('INSERT INTO projects(id,name) VALUES (?,?)').run(id, name);
      return { id, name };
    },
    projects() {
      return db.prepare('SELECT id,name,active,created_at FROM projects ORDER BY created_at,id').all();
    },
    projectExists(id: string): boolean {
      // Inactive projects remain inspectable for audit; missing IDs must return 404.
      return Boolean(db.prepare('SELECT 1 FROM projects WHERE id=?').get(id));
    },
    renameProject(projectId: string, name: string) {
      const row=db.prepare('UPDATE projects SET name=? WHERE id=? AND active=1 RETURNING id,name,active')
        .get(name,projectId);
      return row ? {id:str(row.id),name:str(row.name),active:Number(row.active)} : null;
    },
    deactivateProject(projectId: string) {
      // Soft deactivation preserves audit/delivery history but immediately invalidates all project keys.
      return db.prepare('UPDATE projects SET active=0 WHERE id=? AND active=1').run(projectId).changes===1;
    },
    issueKey(projectId: string, name: string) {
      if (!exists(projectId)) return null;
      const id = randomUUID();
      const token = 'mm_' + randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO project_keys(id,project_id,name,digest) VALUES (?,?,?,?)')
        .run(id, projectId, name, hash(token));
      return { id, name, token }; // The token is shown only once; never stored in plaintext.
    },
    keys(projectId: string) {
      return db.prepare('SELECT id,name,revoked,created_at FROM project_keys WHERE project_id=? ORDER BY created_at,id').all(projectId);
    },
    revokeKey(projectId: string, id: string) {
      return db.prepare('UPDATE project_keys SET revoked=1 WHERE project_id=? AND id=? AND revoked=0').run(projectId, id).changes === 1;
    },
    resolveKey(token: string) {
      if (!token.startsWith('mm_') || token.length > 128) return null;
      const row = db.prepare(`SELECT p.id, p.name FROM project_keys k JOIN projects p ON k.project_id=p.id
        WHERE k.digest=? AND k.revoked=0 AND p.active=1`).get(hash(token));
      return row ? { id: str(row.id), name: str(row.name) } : null;
    },
    accounts() {
      return db.prepare('SELECT a.id,a.kind,a.name,a.per_minute,a.daily,a.monthly, EXISTS(SELECT 1 FROM webhook_secrets w WHERE w.account_id=a.id) AS webhookConfigured FROM provider_accounts a ORDER BY kind,name,id').all();
    },
    addAccount(kind:ProviderKind,name:string,perMinute:number,daily:number,monthly:number|null=null) {
      const id=randomUUID();
      db.prepare('INSERT INTO provider_accounts(id,kind,name,per_minute,daily,monthly) VALUES (?,?,?,?,?,?)').run(id,kind,name,perMinute,daily,monthly);
      return {id,kind,name,per_minute:perMinute,daily,monthly};
    },
    updateAccount(id:string,perMinute:number,daily:number,monthly?:number|null,name?:string) {
      return db.prepare('UPDATE provider_accounts SET per_minute=?,daily=?,monthly=CASE WHEN ? THEN ? ELSE monthly END,name=COALESCE(?,name) WHERE id=? RETURNING id,kind,name,per_minute,daily,monthly')
        .get(perMinute,daily,monthly!==undefined?1:0,monthly??null,name??null,id) ?? null;
    },
    deleteUnusedAccount(id:string) {
      // Never delete default accounts or any account with credential/webhook history.
      if(!db.prepare('SELECT 1 FROM provider_accounts WHERE id=?').get(id))return 'missing';
      if(id.endsWith(':default'))return 'in_use';
      const result=db.prepare('DELETE FROM provider_accounts WHERE id=? AND NOT EXISTS(SELECT 1 FROM provider_credentials WHERE account_id=?) AND NOT EXISTS(SELECT 1 FROM webhook_secrets WHERE account_id=?)').run(id,id,id);
      return result.changes===1?'deleted':'in_use';
    },
    accountMatches(id:string,kind:ProviderKind) {
      return Boolean(db.prepare('SELECT 1 FROM provider_accounts WHERE id=? AND kind=?').get(id,kind));
    },
    credentials() {
      return db.prepare(`SELECT c.id,c.account_id AS accountId,a.kind,c.enabled,c.created_at
        FROM provider_credentials c JOIN provider_accounts a ON a.id=c.account_id ORDER BY c.created_at,c.id`).all();
    },
    addCredential(accountId:string,token:string) {
      if(!db.prepare('SELECT id FROM provider_accounts WHERE id=?').get(accountId)) return null;
      const id=randomUUID(), secret=encrypt(token,id,accountId);
      db.prepare('INSERT INTO provider_credentials(id,account_id,encrypted_token,nonce,tag,cipher_version) VALUES (?,?,?,?,?,1)')
        .run(id,accountId,secret.encrypted,secret.nonce,secret.tag);
      return {id,accountId,enabled:true};
    },
    credentialBindings(id:string) {
      return db.prepare('SELECT id FROM providers WHERE credential_id=?').all(id).map(row=>str(row.id));
    },
    disableCredential(id:string) {
      return db.prepare('UPDATE provider_credentials SET enabled=0 WHERE id=? AND enabled=1').run(id).changes===1;
    },
    attachCredential(projectId:string,credentialId:string,priority:number,weight=1) {
      if(!exists(projectId)) return null;
      const credential=db.prepare(`SELECT c.account_id,a.kind FROM provider_credentials c
        JOIN provider_accounts a ON a.id=c.account_id WHERE c.id=? AND c.enabled=1`).get(credentialId);
      if(!credential) return null;
      const id=randomUUID();
      // UPSERT only a disabled link; eligibility is checked within the same SQL statement.
      const linked=db.prepare(`INSERT INTO providers(id,project_id,credential_id,priority,weight)
        SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM projects WHERE id=? AND active=1)
        AND EXISTS (SELECT 1 FROM provider_credentials WHERE id=? AND enabled=1)
        ON CONFLICT(project_id,credential_id) DO UPDATE SET enabled=1,priority=excluded.priority,weight=excluded.weight
        WHERE providers.enabled=0 RETURNING id`).get(id,projectId,credentialId,priority,weight,projectId,credentialId);
      if(!linked)return null;
      return {id:str(linked.id),kind:str(credential.kind),priority,weight,enabled:true,accountId:str(credential.account_id),credentialId};
    },
    addProvider(projectId: string, kind: ProviderKind, priority: number, token: string, accountId = kind+':default', weight=1) {
      if (!exists(projectId)) return null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const credential=this.addCredential(accountId,token);
        if(!credential) {db.exec('ROLLBACK');return null;}
        const binding=this.attachCredential(projectId,credential.id,priority,weight);
        if(!binding) {db.exec('ROLLBACK');return null;}
        db.exec('COMMIT');return binding;
      } catch(error) {db.exec('ROLLBACK');throw error;}
    },
    providers(projectId: string) {
      return db.prepare(`SELECT p.id,a.kind,p.priority,(p.enabled AND c.enabled) AS enabled,p.created_at,c.account_id AS accountId,p.weight,p.credential_id AS credentialId
        FROM providers p JOIN provider_credentials c ON c.id=p.credential_id JOIN provider_accounts a ON a.id=c.account_id
        WHERE p.project_id=? ORDER BY p.priority,p.id`).all(projectId);
    },
    updateProviderPriority(projectId: string, id: string, priority: number, weight?:number) {
      const row = db.prepare('UPDATE providers SET priority=?, weight=COALESCE(?,weight) WHERE project_id=? AND id=? AND enabled=1 ' +
        'AND EXISTS (SELECT 1 FROM projects WHERE projects.id=providers.project_id AND active=1) ' +
        'AND EXISTS (SELECT 1 FROM provider_credentials WHERE id=providers.credential_id AND enabled=1) ' +
        'RETURNING id').get(priority, weight??null, projectId, id);
      return row ? this.providers(projectId).find(p=>p.id===id)??null : null;
    },
    disableProvider(projectId: string, id: string) {
      return db.prepare('UPDATE providers SET enabled=0 WHERE project_id=? AND id=? AND enabled=1').run(projectId, id).changes === 1;
    },
    activeProviders(projectId: string): ProviderConfig[] {
      const rows = db.prepare(`SELECT p.id,a.kind,p.priority,c.encrypted_token,c.nonce,c.tag,c.cipher_version,c.account_id,p.weight,a.per_minute,a.daily,a.monthly,p.credential_id
        FROM providers p JOIN provider_credentials c ON c.id=p.credential_id JOIN provider_accounts a ON a.id=c.account_id
        JOIN projects pr ON pr.id=p.project_id
        WHERE p.project_id=? AND p.enabled=1 AND c.enabled=1 AND pr.active=1 ORDER BY p.priority,p.id`).all(projectId);
      return rows.map(row => ({
        id: str(row.id), kind: str(row.kind) as ProviderKind, priority: Number(row.priority),
        accountId:str(row.account_id), credentialId:str(row.credential_id), weight:Number(row.weight), perMinute:Number(row.per_minute), daily:Number(row.daily), monthly:row.monthly===null?null:Number(row.monthly),
        token: decrypt(str(row.encrypted_token), str(row.nonce), str(row.tag), Number(row.cipher_version), str(row.credential_id), str(row.account_id)),
      }));
    },
  };
}
