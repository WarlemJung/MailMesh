import { buildApp } from './app.js';
import { resend } from './resend.js';

const token = process.env.RESEND_API_KEY?.trim();
const app = buildApp(process.env.MAILMESH_API_KEY?.trim(), token ? resend(token) : undefined);
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '127.0.0.1' });
