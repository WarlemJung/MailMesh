# MailMesh

**Experimental open-source self-hosted email API.** Node.js 24 / pnpm 9.15.4.

Supports a legacy single-provider Resend endpoint `POST /emails` and an opt-in managed API `POST /v1/emails` with project-scoped keys, AES-256-GCM-encrypted provider secrets and deterministic Resend/Brevo routing.

Start (cross-platform, without requiring `pnpm` in `PATH`):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm typecheck
corepack pnpm test
corepack pnpm dashboard:typecheck
corepack pnpm dashboard:build
```

The root `test` and `typecheck` scripts invoke `corepack pnpm -r`, so they also work on Windows when the Corepack shim has not been enabled. On an environment with writable Node.js install directory, `corepack enable` optionally enables the `pnpm` command directly.

**Documentation:** [Managed API](docs/managed-api.md), [Source architecture](docs/source-architecture.md). A `202` response is provider acceptance, not inbox delivery. **Not production ready.** Never store production secrets in Git.

## Roadmap

- [x] Strict TypeScript monorepo and contracts
- [x] Resend adapter and durable local idempotency
- [x] Brevo adapter and safe fallback after definitive rejection
- [x] Per-project keys and encrypted provider credentials
- [x] Mobile-first administrative console (Vite + TypeScript) at /dashboard
- [ ] React component refactor and full self-service onboarding
- [ ] Provider webhooks and delivery status
- [ ] Distributed queue, PostgreSQL, durable job recovery
- [x] Provider adapters extracted into pnpm workspace packages
- [ ] Stable published SDK, adapter plugin registry and external compatibility tests
- [ ] Benchmarks and production hardening

The managed API is opt-in using `MAILMESH_MASTER_KEY` and `MAILMESH_ADMIN_KEY`. For the legacy API usage, see the implementation at `apps/api/src/http/app.ts`.
