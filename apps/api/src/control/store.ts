import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';

export type ProviderKind = 'resend' | 'brevo';
export type ProviderConfig = { id: string; kind: ProviderKind; priority: number; token: string };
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
    CREATE INDEX IF NOT EXISTS ix_keys_project ON project_keys(project_id);
    CREATE INDEX IF NOT EXISTS ix_providers_project ON providers(project_id, priority);`);
  const hash = (value: string) => createHmac('sha256', masterKey).update(value).digest('hex');
  const encrypt = (plaintext: string) => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', masterKey, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { encrypted: ciphertext.toString('base64'), nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  };
  const decrypt = (encrypted: string, nonce: string, tag: string) => {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(nonce, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]).toString('utf8');
  };
  const exists = (id: string) => Boolean(db.prepare('SELECT id FROM projects WHERE id=? AND active=1').get(id));
  return {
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
    addProvider(projectId: string, kind: ProviderKind, priority: number, token: string) {
      if (!exists(projectId)) return null;
      const id = randomUUID();
      const secret = encrypt(token);
      db.prepare(`INSERT INTO providers(id,project_id,kind,priority,encrypted_token,nonce,tag)
        VALUES (?,?,?,?,?,?,?)`).run(id, projectId, kind, priority, secret.encrypted, secret.nonce, secret.tag);
      return { id, kind, priority, enabled: true };
    },
    providers(projectId: string) {
      return db.prepare(`SELECT id,kind,priority,enabled,created_at FROM providers
        WHERE project_id=? ORDER BY priority,id`).all(projectId);
    },
    updateProviderPriority(projectId: string, id: string, priority: number) {
      const row = db.prepare('UPDATE providers SET priority=? WHERE project_id=? AND id=? AND enabled=1 ' +
        'AND EXISTS (SELECT 1 FROM projects WHERE projects.id=providers.project_id AND active=1) ' +
        'RETURNING id,kind,priority,enabled').get(priority, projectId, id);
      return row ? {id:str(row.id),kind:str(row.kind),priority:Number(row.priority),enabled:Number(row.enabled)} : null;
    },
    disableProvider(projectId: string, id: string) {
      return db.prepare('UPDATE providers SET enabled=0 WHERE project_id=? AND id=? AND enabled=1').run(projectId, id).changes === 1;
    },
    activeProviders(projectId: string): ProviderConfig[] {
      const rows = db.prepare(`SELECT id,kind,priority,encrypted_token,nonce,tag FROM providers
        WHERE project_id=? AND enabled=1 ORDER BY priority,id`).all(projectId);
      return rows.map(row => ({
        id: str(row.id), kind: str(row.kind) as ProviderKind, priority: Number(row.priority),
        token: decrypt(str(row.encrypted_token), str(row.nonce), str(row.tag)),
      }));
    },
  };
}
