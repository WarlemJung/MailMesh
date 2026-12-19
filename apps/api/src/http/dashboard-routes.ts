import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const dist = fileURLToPath(new URL('../../dashboard/dist/', import.meta.url));
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export function registerDashboard(app: FastifyInstance) {
  app.get('/dashboard/', async (_request, reply) => reply.redirect('/dashboard', 308));
  app.get('/dashboard', async (_request, reply) => {
    reply.header('Content-Security-Policy', csp).header('Cache-Control','no-store');
    try {
      const html = await readFile(resolve(dist, 'index.html'));
      return reply.type('text/html; charset=utf-8').send(html);
    } catch {
      return reply.code(503).type('text/plain').send('Dashboard is not built. Run pnpm dashboard:build');
    }
  });
  app.get<{Params:{file:string}}>('/dashboard/assets/:file', async (req, reply) => {
    const name=req.params.file;
    if (!/^[a-zA-Z0-9._-]+$/.test(name) || name.startsWith('.'))
      return reply.code(404).send({error:'not_found'});
    const ext=name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':null;
    if (!ext) return reply.code(404).send({error:'not_found'});
    try {
      const body=await readFile(resolve(dist,'assets',name));
      return reply.header('Content-Security-Policy',csp)
        .header('Cache-Control','public, max-age=31536000, immutable')
        .type(ext).send(body);
    } catch {
      return reply.code(404).send({error:'not_found'});
    }
  });
}
