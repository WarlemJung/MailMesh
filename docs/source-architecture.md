# Source boundaries

MailMesh is a strict TypeScript pnpm monorepo. The API is an executable application; core contains reusable contracts, routing and the initial TypeScript client.

## Current responsibilities

- `packages/core`: provider-neutral `EmailMessage`, `EmailProviderAdapter`, `DeliveryResult`, `selectProvider` and the initial `MailMeshClient`. The API **does** import `@mailmesh/core`. Its TypeScript source export is intended for the monorepo and is not yet a stable published npm SDK.
- `apps/api/src/http`: Fastify routes, request authentication, schema validation and dashboard static asset serving. `dashboard-routes.ts` is backend routing, distinct from the frontend in `apps/api/dashboard`.
- `apps/api/src/control`: project registry, revocable keys and encrypted provider credentials.
- `apps/api/src/storage`: SQLite delivery ledger, idempotency, per-project quotas and reconciliation.
- `apps/api/src/resilience`: process-local circuit breaker.
- `apps/api/src/server.ts`: application composition and runtime configuration.
- `apps/api/src/resend.ts` and `brevo.ts`: provider implementations **still inside the API** pending a separate, tested package extraction.

## Planned adapter packages

The `packages/adapters/*` workspace pattern is deliberately reserved for future adapter packages; pnpm safely ignores unmatched patterns. The next phase will extract Resend and Brevo into independent workspace packages with contract tests and a lockfile update. Do not introduce a runtime plugin loader or claim external npm compatibility until tested.

## Refactoring safety

Directory changes must preserve API paths, authentication precedence, SQLite schema and idempotency hashes, quota isolation, provider timeout classification, CSP and Docker paths. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm dashboard:typecheck`, `pnpm dashboard:build` and `docker build -t mailmesh:ci .` after each stage.
