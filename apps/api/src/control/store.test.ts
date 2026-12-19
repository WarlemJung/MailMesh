import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openControl } from './store.js';

describe('control migration',()=>{
  it('preserves legacy provider IDs and decryption across restart, supports reusable versioned credentials',()=>{
    const dir=mkdtempSync(join(tmpdir(),'mm-control-')),path=join(dir,'control.sqlite'),key=randomBytes(32);
    try {
      const old=new DatabaseSync(path);
      old.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL DEFAULT (unixepoch()));
        CREATE TABLE providers(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),kind TEXT NOT NULL CHECK(kind IN ('resend','brevo')),priority INTEGER NOT NULL,encrypted_token TEXT NOT NULL,nonce TEXT NOT NULL,tag TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL DEFAULT (unixepoch()));
        INSERT INTO projects(id,name) VALUES('old-project','Old');`);
      const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);
      const encrypted=Buffer.concat([cipher.update('old-secret','utf8'),cipher.final()]);
      old.prepare('INSERT INTO providers(id,project_id,kind,priority,encrypted_token,nonce,tag) VALUES (?,?,?,?,?,?,?)')
        .run('old-provider','old-project','resend',4,encrypted.toString('base64'),nonce.toString('base64'),cipher.getAuthTag().toString('base64'));
      old.close();
      const store=openControl(path,key);
      expect(store.activeProviders('old-project')).toMatchObject([{id:'old-provider',token:'old-secret',priority:4,accountId:'resend:default'}]);
      const project=store.addProject('new');
      const credential=store.addCredential('resend:default','new-secret')!;
      expect(store.attachCredential(project.id,credential.id,0)).not.toBeNull();
      store.close();
      const reopened=openControl(path,key);
      expect(reopened.activeProviders(project.id)).toMatchObject([{token:'new-secret',credentialId:credential.id}]);
      expect(reopened.activeProviders('old-project')).toMatchObject([{token:'old-secret'}]);
      reopened.close();
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
