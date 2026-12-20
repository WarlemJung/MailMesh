# Source boundaries

MailMesh is a strict TypeScript pnpm monorepo. The API is an executable application; core contains reusable contracts, routing and the initial TypeScript client.

## Current responsibilities

- `packages/core`: provider-neutral `EmailMessage`, `EmailProviderAdapter`, `DeliveryResult`, `selectProvider` and the initial `MailMeshClient`. The API **does** import `@mailmesh/core`. Development exports TypeScript source; build emits declarations and JS. Package tarballs and Docker runtime use compiled exports; nothing is published to npm yet.
- `apps/api/src/http`: Fastify routes, request authentication, schema validation and dashboard static asset serving. `dashboard-routes.ts` is backend routing, distinct from the frontend in `apps/api/dashboard`.
- `apps/api/src/control`: project registry, revocable keys, upstream accounts, reusable credentials and project-specific weighted bindings. The adapter registry defines the provider catalogue.
- `apps/api/src/storage`: SQLite delivery ledger, idempotency, per-project quotas, reconciliation, encrypted durable queue and deduplicated webhook events, verified backup and offline restore.
- `apps/api/src/resilience`: process-local circuit breaker and account-wide cooldown.
- `apps/api/src/server.ts`: application composition and runtime configuration.
- `packages/adapters/resend` and `packages/adapters/brevo`: independently versionable provider adapter packages sharing core contracts and ProviderError.

## Planned adapter packages

The `packages/adapters/*` workspace pattern now matches two concrete packages. A dynamic runtime plugin loader and public npm compatibility are not implemented.

## Refactoring safety

Directory changes must preserve supported versioned API paths, authentication precedence, SQLite schema and idempotency hashes, quota isolation, provider timeout classification, CSP and Docker paths. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm dashboard:typecheck`, `pnpm dashboard:build` and `docker build -t mailmesh:ci .` after each stage.
