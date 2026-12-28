# MailMesh — Managed API (experimental)

The project control plane is required and intended for **one self-hosted host**. It is not a SaaS, and it has not been certified for production use.

## Configuration

Requires Node.js 24+ and pnpm 9.15.4. Set both environment variables below.
Use distinct secrets, generated independently:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

- `MAILMESH_ADMIN_KEY`: long random bearer token, minimum 32 characters.
- `MAILMESH_MASTER_KEY`: base64url encoding of exactly 32 random bytes; protects provider tokens and hashes API keys.
- `MAILMESH_CONTROL_DB`: absolute path to persistent control SQLite database.
- `MAILMESH_DB`: absolute path to persistent delivery/idempotency SQLite database.

Provider credentials are registered under the project via the dashboard or admin API, not via environment variables.

Export the variables in your shell or your secret manager, then start with `pnpm --filter @mailmesh/api dev`.
The example `.env.example` is **not** loaded automatically.

**Do not change or lose the master key without a migration:** encrypted provider credentials will become unreadable and existing API key digests will stop resolving. Store both databases and the master key in secure backups. Never expose admin endpoints publicly without TLS, a reverse proxy and network access controls.

## Initialize a project

```bash
curl -X POST http://127.0.0.1:3000/v1/admin/projects \
  -H "Authorization: Bearer $MAILMESH_ADMIN_KEY" \
  -H "Content-Type: application/json" -d '{"name":"My App"}'
```

Copy the returned project UUID. To create a project key:

```bash
curl -X POST http://127.0.0.1:3000/v1/admin/projects/PROJECT_ID/keys \
  -H "Authorization: Bearer $MAILMESH_ADMIN_KEY" \
  -H "Content-Type: application/json" -d '{"name":"Production"}'
```

Save the `mm_...` token when returned. The plaintext key is never stored or shown again.

## Register one or more providers

```bash
curl -X POST http://127.0.0.1:3000/v1/admin/projects/PROJECT_ID/providers \
  -H "Authorization: Bearer $MAILMESH_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"kind":"resend","priority":0,"token":"YOUR_RESEND_API_KEY"}'
```

Repeat with `kind:"brevo"`, `priority:0` to balance healthy providers, or `priority:1` for a backup tier. Credentials use AES-256-GCM at rest; new credentials use a derived encryption key and authenticated credential/account IDs. Within equal priority, choose the lowest daily recipient usage divided by weight (1–100, default 1), then binding UUID. Usage and reservation are atomic in SQLite. Existing distinct priorities retain their original meaning. To change priority without rotating a credential, use `PATCH /v1/admin/projects/:projectId/providers/:id` with JSON `{"priority":1}`. Routing changes affect new sends only; accepted replays remain unchanged. **There is no automatic provider discovery.**

## Send a message

```bash
curl -X POST http://127.0.0.1:3000/v1/emails \
  -H "Authorization: Bearer $MAILMESH_PROJECT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"from":"verified@example.org","to":["receiver@example.org"],"subject":"Hello","text":"Hi","idempotencyKey":"invoice-42"}'
```

Response `202` means *accepted by the provider*, **not delivered**. Reusing the same key and payload in the same project replays acceptance without re-sending. Using the key with different payload returns `409`. Accepted replays also work when all provider circuits are open or providers have been disabled; the read-only replay check does not reserve new delivery attempts or consume quota.

Only definite provider rejections `401/403/429` trigger a next-provider attempt. On timeouts, `409`, `5xx`, crashes or network uncertainty, the idempotency record stays pending and **automatic fallback is prohibited** to avoid duplicate delivery. Pending states need manual reconciliation against provider records. Structured provider-rejection logs contain provider kind, provider ID and upstream HTTP status, but never the API token or provider response body.

Managed API recipient and per-minute budgets are per-project and atomic within the shared SQLite ledger. A single-host durable job queue is available via the separate asynchronous API below. Authenticated provider webhooks are supported; distributed clusters and guaranteed delivery are not implemented. There is an internal TypeScript client and a local administration dashboard, but no stable published npm SDK or public multi-tenant control plane. Operate only on a persistent single host until a durable distributed storage/queue implementation is available.

## Admin endpoints

- `GET /v1/admin/projects`: list projects
- `POST /v1/admin/projects`: create project
- `PATCH /v1/admin/projects/:projectId` with `{"name":"New name"}`: rename an active project
- `DELETE /v1/admin/projects/:projectId`: **soft-deactivate** an active project; immediately invalidates its project API keys, does not delete persisted credentials, audit or delivery data; no reactivation endpoint exists yet
- `GET/POST /v1/admin/projects/:projectId/keys`: list/issue keys
- `DELETE /v1/admin/projects/:projectId/keys/:id`: revoke a key
- `GET/POST /v1/admin/projects/:projectId/providers`: list/register provider credentials
- `PATCH /v1/admin/projects/:projectId/providers/:id`: edit active provider priority (0–10000), with a project-scoped administrator key
- `DELETE /v1/admin/projects/:projectId/providers/:id`: disable provider

Admin routes require the global admin bearer secret. Never log or publish it.

## Manual reconciliation (administrator only)

When an upstream response is ambiguous, the idempotency reservation stays pending. Investigate the provider logs **before** changing state.

- `POST /v1/admin/projects/:projectId/deliveries/inspect` with body `{"idempotencyKey":"invoice-42"}`
- `POST /v1/admin/projects/:projectId/deliveries/reconcile` with body
  `{"idempotencyKey":"invoice-42","decision":"accepted","providerMessageId":"PROVIDER_ID","confirmation":"I_HAVE_CHECKED_PROVIDER_RECORDS"}` to mark known accepted.
- Use `"decision":"not_accepted"` **only if you verified the provider did not accept the message**. For synchronous-only sends this clears the reservation and permits one new send. A linked queue job becomes dead, retains its original key and audit metadata, and is never replayed automatically. If an operator decides to create a new job, first verify non-acceptance and use a new key.
- `GET /v1/admin/projects/:projectId/deliveries/reconciliations` lists the 100 most recent audit entries for the project.

Reconciliation is allowed only for pending records with phase `uncertain`, never `processing`; each update is fenced by the unique reservation ID. Reconciliation atomically updates the delivery, the uniquely identified uncertain dispatch attempt (preserving original upstream status and timestamps), and an associated uncertain job. Acceptance restores the upstream message identifier for webhook correlation; non-acceptance marks that attempt rejected and the job dead. The reconciliation audit contains dispatch and job IDs when known. Legacy rows without a proven unique attempt cannot gain a webhook association. An active linked queue job must finish before reconciliation. An incorrect manual declaration of non-acceptance can cause duplicate mail. Backup the local SQLite files and monitor their size.

## Projeto desativado (soft-deactivation)

A desativação de projeto exige a chave administrativa e retorna 204. A API gerenciada deixa de autenticar todas as chaves desse projeto imediatamente (401), inclusive para replays; nenhum e-mail novo pode ser enviado. Os registros de provedores e chaves permanecem no banco para auditoria. `GET /v1/admin/projects` preserva o projeto desativado com `active: 0`; o dashboard o retira do seletor de projetos ativos. **Não existe reativação automática**: revise um processo de recuperação seguro antes de desativar projetos de produção. Um backup seguro dos dois bancos SQLite e da chave mestra continua obrigatório.

### Consistência HTTP e proteção de navegadores

Sub-rotas administrativas que recebem um UUID de projeto válido, mas inexistente, retornam `404 not_found` para chaves, provedores e reconciliação. Registros de projetos desativados continuam consultáveis via endpoints administrativos para auditoria. Respostas HTTP incluem `X-Content-Type-Options: nosniff` e `Referrer-Policy: no-referrer` sem substituir a CSP do dashboard.

### SQLite, shutdown and authentication throttling

The delivery ledger now requests `PRAGMA journal_mode=WAL` and `busy_timeout=3000` when opening. Existing SQLite files are retained; a clean stop and consistent SQLite-native backup are required for safe maintenance because WAL mode may create `-wal` and `-shm` sidecars. If initialization fails, the new ledger closes its SQLite handle before propagating the original error. The container runs Node directly as PID 1 and handles SIGTERM/SIGINT via Fastify `close()`; CI includes a Docker runtime/stop smoke test.

Admin routes and all project-authenticated routes (`POST /v1/emails`, `POST /v1/email-jobs`, `GET /v1/email-jobs/:id`, `POST /v1/deliveries/status`) use separate, per-process, per-source-IP authentication failure limits (20 failures per 60 seconds). Excess invalid requests receive `429 auth_rate_limited` and `Retry-After`; successful authentication clears that IP's failure count. The budgets are *not distributed*, and a reverse proxy must be configured carefully to avoid shared-IP lockouts. Never treat this as a substitute for TLS, reverse-proxy rate limits or network firewall rules. Webhooks additionally track invalid authentication per source IP, kind and account (20/minute), and source IP across accounts (60/minute). Excess invalid requests receive 429 with Retry-After; valid callbacks are never blocked by another caller's failures. This response-level limiter still verifies authentication, is per-process and bounded, and does not replace ingress-level DoS/rate limiting. Use the actual peer IP unless a trusted proxy policy has been configured.

### Mixed provider rejection and ambiguous adapter result

When all attempted providers definitively reject, an upstream `429` takes precedence over a later `401/403`: MailMesh returns `429 provider_rate_limit` with the earliest `Retry-After` (at least one second) among candidate accounts, taking the maximum of cooldown, binding breaker and local quota resets for each candidate. Definitive authentication rejections are excluded from this request's retry estimate. A rate-limit response cools down the shared account rather than tripping the binding's failure breaker. An adapter returning `accepted:false` is handled as uncertain: increment its circuit failure count, retain the pending claim and do not retry/fallback automatically.

### Limpeza de circuitos em desativação administrativa

Quando um provedor é desabilitado via `DELETE /v1/admin/projects/:projectId/providers/:id`, seu estado transitório de circuit breaker é descartado após confirmação da atualização; ao desativar um projeto, são descartadas as entradas de seus provedores. Nenhum token, entrega ou registro persistente é apagado. O estado de circuitos permanece por processo e não constitui histórico de auditoria. Requisições já em andamento podem terminar após a desativação; a limpeza cobre operações administrativas concluídas, não é um mecanismo de cancelamento de requisições em trânsito.

## Shared account and credential registry

The API is authoritative; the dashboard can register a project provider against an existing account. It does not yet offer all pool administration actions. Register the actual upstream account once and reuse it across projects. Deleting a project link disables it; POSTing the same credential link again restores its original ID with the requested priority and weight. An already active link returns 409. Globally disabled credentials cannot be attached. Multiple API tokens belonging to the same upstream account **must share one account ID**; they do not multiply provider quotas. Do not use accounts to circumvent upstream limits or anti-abuse policies.

All routes require the admin bearer key.

| Method / path | JSON request |
|---|---|
| GET /v1/admin/provider-kinds | — |
| GET /v1/admin/provider-accounts | — (includes current usage) |
| POST /v1/admin/provider-accounts | `{"kind":"resend","name":"Production","perMinute":10,"daily":100,"monthly":3000}` |
| PATCH /v1/admin/provider-accounts/:id | `{"perMinute":10,"daily":100,"monthly":3000}` |
| GET /v1/admin/provider-credentials | — (metadata only) |
| POST /v1/admin/provider-credentials | `{"accountId":"ACCOUNT_UUID","token":"SECRET"}` |
| DELETE /v1/admin/provider-credentials/:id | — (disables across all linked projects) |
| POST /v1/admin/projects/:projectId/provider-links | `{"credentialId":"CREDENTIAL_UUID","priority":0,"weight":1}` |
| GET /v1/admin/metrics | — (process counters and persistent account usage) |
| GET /v1/admin/projects/:projectId/deliveries/attempts | — (100 latest dispatch attempts, no email content or token) |

For convenience, POST /v1/admin/projects/:projectId/providers creates a credential and a link in one transaction. Optional fields: accountId (defaults to KIND:default), weight (defaults to 1). PATCH .../providers/:id accepts priority and optional weight. Disabling a binding does not disable other projects' links; disable the global credential to exclude all links.

Default accounts have locally selected limits of 60 attempts/min and 1,000 recipients/day, **not verified service plan limits**. These are independent of MAILMESH_PER_MINUTE and MAILMESH_DAILY_RECIPIENTS (per-project budgets). PATCH the account limits separately; existing settings are preserved across restart and upgrade. Set them to match your actual provider plan before use. Monthly is optional and nullable; omitted on PATCH means unchanged. Limits use UTC fixed windows (minute/day/calendar month) and conservatively count all dispatch attempts including definitive rejections and CC/BCC recipients. Upstream Retry-After cools down the whole account in memory. Cooldowns and circuit breaker state reset on restart; persistent limits do not.

## Rich messages

The request may contain text, html, or both; cc, bcc and replyTo are optional. The same payload and key replays acceptance. Both send endpoints allow up to 4 MiB (4,194,304 bytes) of encoded JSON; larger requests return HTTP 413. Character limits remain 100,000 for text and 500,000 for HTML. Changes to richer fields participate in the fingerprint. Existing text-only fingerprints remain compatible.

## Interrupted process recovery

An interrupted delivery remains in phase processing and cannot be reconciled online. Stop **all** MailMesh processes that access the ledger, take a consistent backup, then run from the repository:

```sh
corepack pnpm build
node apps/api/dist/storage/recover.js /absolute/path/mailmesh.sqlite ALL_MAILMESH_PROCESSES_STOPPED
```

This changes processing rows and attempts to uncertain, never clears them or retries a message. Restart and inspect provider records before manually reconciling. Do not run the command while any process can dispatch from the ledger. A lease timeout alone cannot prove delivery did not occur. Automatic migrations preserve existing project keys, binding IDs, accepted replays and legacy secret ciphertext. Back up both databases and master key before upgrade. Rolling back to an old binary requires restoring the pre-upgrade backup.


## Durable asynchronous email jobs

Use the same project bearer key and message schema as POST /v1/emails:

- POST /v1/email-jobs returns 202 with jobId, state, attempts, availableAt, createdAt, updatedAt, error, providerMessageId and replayed. This means **persisted in the local queue**, not accepted by the provider.
- GET /v1/email-jobs/:id returns only metadata for the authenticated project; other projects receive 404.
- GET /v1/admin/projects/:projectId/email-jobs lists the latest 100 jobs, including the dead-letter and uncertain states, without email payloads.

States: queued, processing, accepted (upstream acceptance, not delivery), dead (definitive failure or retry exhaustion), uncertain (manual investigation required). Same project/key/payload replays the job; changed payload returns 409. The queue and synchronous sender share one project-scoped idempotency namespace. A conflicting payload returns 409 immediately in either mode; an unresolved request owned by the other mode returns 409 idempotency_pending (same-mode queue replay returns the existing job). Enqueueing a previously accepted synchronous send creates terminal metadata with zero worker attempts and no payload or network send. Queue keys remain reserved even for dead or uncertain jobs. A synchronous request using a matching terminal dead queue key returns `409 idempotency_closed`; queue replay returns terminal job metadata. Never circumvent uncertainty by minting another key.

The worker runs one job at a time, uses existing routing and quotas, and retries only explicitly safe failures (429, no provider, open circuits, definitive provider unavailability), up to five attempts that reach a provider, with exponential delay and Retry-After. Waiting for a circuit, cooldown, local quota or missing provider does not consume this budget. A 503 for open circuits includes Retry-After. With no configured provider the worker checks again in 60 seconds. A job may stay queued indefinitely if configuration or quotas never permit delivery. Monitor queued jobs and correct their provider settings. Invalid messages and invalid provider configuration enter the DLQ. Timeouts, ambiguous outcomes, pending ledger records and storage failures never auto-retry. A job in the DLQ is not automatically replayable. A project deactivation cancels queued jobs; already running sends may finish. Key revocation prevents new requests, but does not cancel previously authorized queued jobs.

SQLite persists jobs in MAILMESH_DB. AES-256-GCM encrypts payloads with a domain-separated key derived from MAILMESH_MASTER_KEY and authenticates project/job identity. Terminal jobs remove the encrypted payload from the live row except for a failed read before dispatch. Such a job is marked uncertain with error `payload_unreadable` and its ciphertext is retained for offline investigation. Preserve both databases, check key configuration and verified backups, and review provider records before any manual resend. No automatic resend occurs. Backups and WAL may retain encrypted data. Metadata remains for idempotency/audit; monitor disk growth. Active queue limits are 100 per project and 1000 total; a full queue returns 429. These are local safety limits, not provider plan quotas.

On clean shutdown the worker stops polling and waits for the active send. After an unclean stop, processing jobs are intentionally not reclaimed. Stop all processes, back up the database and run the existing offline recovery command; it marks interrupted queue jobs uncertain except when an explicitly linked delivery was already accepted, in which case the job is finalized as accepted without a new send. Investigate provider records and the delivery ledger before taking any manual action. Do not create a new idempotency key merely to bypass uncertainty. Single-host deployment only.


## Provider delivery webhooks

Configure one secret per actual upstream account (not per project or API key). An administrator can create or rotate the secret using PUT /v1/admin/provider-accounts/:accountId/webhook with JSON {"kind":"resend","secret":"whsec_..."} or {"kind":"brevo","secret":"<random base64url token of at least 32 characters>"}. DELETE on the same URL revokes it. Secrets are encrypted and never returned. Use the account ID from the provider account registry.

- Resend: register https://YOUR_HOST/v1/webhooks/resend/ACCOUNT_ID in Resend, then store the signing secret provided by Resend. Subscribe to sent, delivered, delivery_delayed, bounced, complained, failed and suppressed email events. The endpoint verifies the Svix HMAC over the exact raw request bytes and enforces a five-minute signature timestamp tolerance.
- Brevo: create a transactional email webhook at https://YOUR_HOST/v1/webhooks/brevo/ACCOUNT_ID with custom Authorization header Bearer YOUR_RANDOM_TOKEN. Select sent/request, delivered, deferred, softBounce, hardBounce, spam, blocked and invalid_email (legacy invalid is also recognized). The receiver accepts individual events or batches of up to 100, with a 256 KiB request limit. Brevo authentication is a shared secret over TLS, not a signed payload or cryptographic timestamp.
- Official references: https://resend.com/docs/dashboard/webhooks/verify-webhooks-requests and https://developers.brevo.com/docs/transactional-webhooks and https://developers.brevo.com/reference/create-webhook.

Expose only the required webhook paths through a TLS reverse proxy; apply request-size/rate limits and never log request bodies or Authorization headers. Register each real upstream account exactly once. No automatic provider-side webhook registration is performed.

Query POST /v1/deliveries/status using the project key and {"idempotencyKey":"invoice-42"}. The response includes the ledger acceptance state and the latest 100 observed events, sorted by event time descending. Each event has type, recipientRef (keyed pseudonym or null for aggregate observations), occurredAt and receivedAt (Unix seconds). Delivery events are per recipient; one delivered event does not prove every recipient received the message. Delivered means the receiving server accepted it, not that it reached the inbox. No event does not mean failure. Events are associated only with a unique accepted attempt for the same account and provider message ID; manually reconciled or ambiguous attempts without a unique mapping remain unassociated.

Events received before the send response are retained and can be associated later. Duplicates are ignored atomically. Unknown authenticated event types are acknowledged without storage and counted in the administrator-only webhooks.unknownEvents metric; names and payloads are not logged. Authentication failure counters are available alongside it. No raw payload, recipient address, subject or bounce reason is stored; message and recipient references are keyed hashes. Unmatched authenticated events are retained, so monitor database growth. No automatic suppression, retry, fallback or reconciliation is triggered by webhooks. The API and test fixtures are implemented; actual provider registration and live callback verification remain operational tasks.

## Breaking change: single managed API

The old unversioned send and metrics endpoints and their environment-based provider credentials are removed. Use POST /v1/emails, POST /v1/email-jobs and GET /v1/admin/metrics with the appropriate project/admin key. Both master and admin secrets are now mandatory at startup. Register any previously environment-only provider credentials in the account registry. Existing SQLite data and migration support are preserved; historical unscoped idempotency keys cannot be replayed as project-scoped keys. Before switching an existing consumer, reconcile its old pending sends and avoid blindly replaying old requests under new project keys.

## Isolated operational soak

From the repository, run `pnpm --filter @mailmesh/api soak 600 10` (seconds, HTTP requests per second). The runner creates temporary databases and secrets, uses loopback HTTP and in-process stub adapters only, and cleans up on completion. It checks cross-mode conflicts, replay behavior, delivery and dispatch counts, duplicate upstream calls, latency percentiles, event-loop p95 and peak RSS. This is an integrity/stability benchmark, not a real-provider SLA or a maximum-throughput benchmark. Never substitute a real adapter or production database.

## Administrative operations and backup

Account PATCH supports name and quotas (monthly null removes only the monthly local limit). DELETE only removes a non-default account with no credentials, webhook configuration or delivery history; otherwise 409 account_in_use. Account listings include webhookConfigured, never the secret. Admin delivery inspection includes the same privacy-preserving event timeline as project status. See [backup and restore](backup-and-restore.md) for GET/POST /v1/admin/backups and the offline restoration procedure.
