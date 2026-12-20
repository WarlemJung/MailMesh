# MailMesh architecture

## Current execution

A project backend calls the Fastify managed API with a project-scoped Bearer key. The server uses a keyed digest to resolve the project, validates payloads, reserves the idempotency key in local SQLite and chooses eligible provider accounts by account quotas, cooldown and circuit-breaker health, then minimum priority and normalized daily recipient usage (usage / weight). It calls the Resend or Brevo adapter and persists the message ID only after provider acceptance.

The administrator uses the mobile-first Vite/TypeScript console on /dashboard and the protected /v1/admin routes. API keys are revocable. Provider credentials are encrypted with AES-256-GCM in local SQLite.

## Components

- packages/core: provider interface, routing helper and server-side SDK.
- apps/api/src/control/store.ts: project registry, API key digests and encrypted provider credentials.
- apps/api/src/http/managed.ts: managed routes, authentication, routing, safe failover and validation.
- apps/api/src/storage/ledger.ts: local idempotency, quotas and recovery audit.
- apps/api/src/storage/queue.ts: durable encrypted jobs, safe retries, DLQ and offline recovery.
- apps/api/src/storage/webhooks.ts: authenticated, deduplicated recipient-level events.
- apps/api/src/storage/backup.ts: verified paired SQLite snapshots and retention.
- packages/adapters/resend and packages/adapters/brevo: provider transports.
- apps/api/src/resilience/circuit.ts: process-local circuit breaker and per-account Retry-After cooldown.
- apps/api/src/http/dashboard-routes.ts: serves frontend assets and canonical redirects.
- apps/api/dashboard: responsive control panel, compiled by Vite.
- Dockerfile and compose.yaml: single-host self-hosted installation.

## Delivery semantics

HTTP 202 on /v1/emails means upstream provider acceptance, not final delivery. On /v1/email-jobs it means durable local enqueue. A request with the same idempotency key and payload within a project replays its accepted response. A changed payload conflicts.

Only definite upstream rejection may trigger another provider. Network timeouts, upstream 5xx, invalid provider responses and process crashes can leave a pending reservation, intentionally blocking new sends until investigated.

Reconciliation requires an administrator to inspect the provider records and explicitly confirm whether the provider accepted the message. Decisions are written to an audit table.

## Important current limitations

The implementation is designed for one host sharing a persistent SQLite ledger. It has no distributed queue, PostgreSQL storage, per-project configurable quota plans, automatic key rotation or automatic off-host disaster recovery. Verified local backups and offline restoration are implemented.

The roadmap for distributed deployments includes PostgreSQL, a durable Redis/BullMQ queue with transactional outbox, key rotation, configurable tenant quota plans, observability, load tests and operational runbooks. These are not implemented yet. The single-host queue and authenticated Resend/Brevo delivery event timeline are implemented; live callback validation is pending.
