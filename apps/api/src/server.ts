import { buildApp } from './app.js';
import { resend } from './resend.js';

const token = process.env.RESEND_API_KEY?.trim();
const app = buildApp(process.env.MAILMESH_API_KEY?.trim(), token ? resend(token) : undefined, process.env.MAILMESH_DB?.trim() || 'mailmesh.sqlite', {
  logging: true,
  perMinute: Number(process.env.MAILMESH_PER_MINUTE ?? 60),
  daily: Number(process.env.MAILMESH_DAILY_RECIPIENTS ?? 1000),
});
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '127.0.0.1' });
