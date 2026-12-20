# MailMesh

**Experimental open-source self-hosted email API.** Node.js 24 / pnpm 9.15.4.

Supports the managed API `POST /v1/emails` with project-scoped keys, AES-256-GCM-encrypted provider secrets and hybrid priority/weighted least-used Resend/Brevo routing with account-wide budgets and reusable credentials.

Start (cross-platform, without requiring `pnpm` in `PATH`):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm typecheck
corepack pnpm test
corepack pnpm dashboard:typecheck
corepack pnpm dashboard:build
corepack pnpm build
```

The root `test` and `typecheck` scripts invoke `corepack pnpm -r`, so they also work on Windows when the Corepack shim has not been enabled. On an environment with writable Node.js install directory, `corepack enable` optionally enables the `pnpm` command directly.

**Documentation:** [Managed API](docs/managed-api.md), [Source architecture](docs/source-architecture.md), [Deployment](docs/deployment.md), [Backup & restore](docs/backup-and-restore.md). `POST /v1/emails` returns 202 for provider acceptance, not inbox delivery; `POST /v1/email-jobs` returns 202 for durable local enqueue. **Not production ready.** Never store production secrets in Git.

## Roadmap

- [x] Strict TypeScript monorepo and contracts
- [x] Resend adapter and durable local idempotency
- [x] Brevo adapter and safe fallback after definitive rejection
- [x] Per-project keys and encrypted provider credentials
- [x] Shared upstream accounts and reusable credentials, priority tiers, weighted dispatch and persistent account quotas
- [x] HTML, CC, BCC, Reply-To and fenced delivery reconciliation
- [x] Persistent dispatch attempt history and managed metrics
- [x] Mobile-first administrative console (Vite + TypeScript) at /dashboard
- [ ] React component refactor and full self-service onboarding
- [x] Authenticated Resend/Brevo webhooks and project-scoped delivery event timeline
- [x] Dashboard integration of accounts, shared credentials, delivery timeline, queue, metrics and reconciliation
- [ ] Live provider webhook homologation
- [x] Single-host encrypted durable queue, safe retries, DLQ and offline interruption recovery
- [ ] Distributed queue and PostgreSQL
- [x] Provider adapters extracted into pnpm workspace packages
- [ ] Stable published SDK, adapter plugin registry and external compatibility tests
- [x] Automated verified local backups, retention and guarded offline restore
- [x] Multi-stage runtime packaging and simulated soak/burst checks
- [ ] Real-provider and target-host production homologation

Startup requires `MAILMESH_MASTER_KEY` and `MAILMESH_ADMIN_KEY`. Register provider credentials using the dashboard or admin API. The unversioned send and metrics routes were removed; use `/v1/emails` and `/v1/admin/metrics`.
