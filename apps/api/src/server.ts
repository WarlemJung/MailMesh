import { buildApp } from './http/app.js';
import { resend } from '@mailmesh/adapter-resend';
import { attachManagedRoutes } from './http/managed.js';
import { registerDashboard } from './http/dashboard-routes.js';

const token = process.env.RESEND_API_KEY?.trim();
const db = process.env.MAILMESH_DB?.trim() || 'mailmesh.sqlite';
const app = buildApp(process.env.MAILMESH_API_KEY?.trim(), token ? resend(token) : undefined, db, {
  logging: true,
  perMinute: Number(process.env.MAILMESH_PER_MINUTE ?? 60),
  daily: Number(process.env.MAILMESH_DAILY_RECIPIENTS ?? 1000),
});
if (process.env.MAILMESH_ADMIN_KEY || process.env.MAILMESH_MASTER_KEY) {
  if (!process.env.MAILMESH_ADMIN_KEY || !process.env.MAILMESH_MASTER_KEY)
    throw new Error('Both MAILMESH_ADMIN_KEY and MAILMESH_MASTER_KEY are required');
  attachManagedRoutes(app, {
    adminKey: process.env.MAILMESH_ADMIN_KEY,
    masterKey: process.env.MAILMESH_MASTER_KEY,
    controlDb: process.env.MAILMESH_CONTROL_DB?.trim() || db + '.control.sqlite',
    ledgerDb: db,
    perMinute: Number(process.env.MAILMESH_PER_MINUTE ?? 60),
    daily: Number(process.env.MAILMESH_DAILY_RECIPIENTS ?? 1000),
  });
}
registerDashboard(app);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST?.trim() || '127.0.0.1';
let shuttingDown=false;
const shutdown=(signal:'SIGTERM'|'SIGINT')=>{
  if(shuttingDown) return;
  shuttingDown=true;
  app.log.info({signal},'shutdown initiated');
  void app.close().catch(error=>{
    app.log.error({err:error},'shutdown failed');
    process.exitCode=1;
  });
};
process.once('SIGTERM',()=>shutdown('SIGTERM'));
process.once('SIGINT',()=>shutdown('SIGINT'));
await app.listen({ port, host });

