import {describe,it,expect} from 'vitest';
import SwaggerParser from '@apidevtools/swagger-parser';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {buildApp} from './http/app.js';
import {attachManagedRoutes} from './http/managed.js';
import {registerDashboard} from './http/dashboard-routes.js';
import {emailSchema} from './http/email-schema.js';

describe('OpenAPI contract',()=>{
  it('validates OpenAPI 3.1, email constraints and complete runtime route coverage',async()=>{
    const spec=await SwaggerParser.validate(fileURLToPath(new URL('../../../docs/openapi.yaml',import.meta.url)),{resolve:{external:false}});
    const paths=spec.paths!;
    if(!('openapi' in spec)||!spec.openapi.startsWith('3.1'))throw Error('Expected OpenAPI 3.1');
    const email=spec.components?.schemas?.Email;
    expect(email).toMatchObject(emailSchema);
    const dir=mkdtempSync(join(tmpdir(),'mm-oas-')),app=buildApp();
    const routeSet=new Set(['get /health','get /ready']);
    app.addHook('onRoute',route=>{
      for(const method of [route.method].flat()){
        if(method==='HEAD')continue;
        routeSet.add(method.toLowerCase()+' '+route.url.replace(/:([A-Za-z0-9_]+)/g,'{$1}'));
      }
    });
    try{
      attachManagedRoutes(app,{controlDb:join(dir,'control.sqlite'),ledgerDb:join(dir,'ledger.sqlite'),
        masterKey:randomBytes(32).toString('base64url'),adminKey:randomBytes(32).toString('base64url')});
      registerDashboard(app);
      await app.ready();
      const documented=new Set(Object.entries(paths).flatMap(([url,item])=>
        Object.keys(item??{}).filter(method=>['get','post','put','patch','delete'].includes(method)).map(method=>method+' '+url)));
      expect([...documented].sort()).toEqual([...routeSet].sort());
      for(const url of ['/v1/emails','/v1/email-jobs'])expect(paths[url]?.post?.responses).toHaveProperty('413');
    }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
  });
});
