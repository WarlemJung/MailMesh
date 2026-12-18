# MailMesh

Open-source, self-hosted email orchestration for developers.

> **Status:** Early development scaffold (v0.1.0). Not production ready.

TypeScript strict monorepo, provider adapter contracts and a minimal Fastify API.

## Quick start

Requires Node.js 22+ and pnpm 9+.

```bash
corepack enable
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @mailmesh/api dev
```

`GET http://127.0.0.1:3000/health`

Real email delivery, credentials, durable queues, database and dashboard are not implemented yet.
