# MailMesh

Self-hosted email API in early development. Node.js 24, pnpm 9.15.4.

## Local setup

Run these commands from the repository root.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm --filter @mailmesh/api dev
```

GET http://127.0.0.1:3000/health is public. Delivery returns 503 until
both MAILMESH_API_KEY (a long random local secret) and RESEND_API_KEY
are exported in the server environment. The example file is a template
and is not loaded automatically. PORT defaults to 3000.

## Send plain text

Use a verified sender and replace the example addresses. This calls Resend
and can deliver real mail. Keep the Resend key on the server.

```sh
curl -i http://127.0.0.1:3000/emails \
  -H "Authorization: Bearer $MAILMESH_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"from":"sender@example.org","to":["recipient@example.org"],"subject":"Hello","text":"Hello world","idempotencyKey":"receipt/123"}'
```

202 means the provider accepted the request. Final delivery is unconfirmed.
Use 1–50 unique recipients and a unique key per logical send (1–128 letters,
digits, dots, underscores, slashes or hyphens). Reuse the same key and payload
to retrieve a previous acceptance (202). A changed payload returns 409
(idempotency_conflict). HTTP 422 and 429 release the reservation for retry.
Respect provider rate limits. No automatic retries or failover are enabled.

## Storage and recovery

The server uses Node SQLite. MAILMESH_DB defaults to mailmesh.sqlite relative
to the process working directory. Set an absolute path on persistent local
storage and use the same file for all workers on one host. Protect and back
up this file. Separate hosts or database files cannot coordinate delivery.
Records retain key and payload hashes, creation time and provider ID indefinitely.
Monitor disk usage. Never remove the database to clear a single conflict.

A 10-second upstream timeout (504), crash or uncertain failure (502) may
leave a pending record. Repeating a pending request returns 409
(idempotency_pending) without sending. Check the provider logs before
intervening. Stop workers and back up SQLite before manual reconciliation.
Find the row by the SHA-256 hex digest of the UTF-8 key. Set provider_id
if accepted, or remove only the pending row after confirming non-acceptance.
If uncertain, keep the reservation. A new key may cause duplicate delivery.

400 indicates invalid input, 401 invalid local credentials and 503 disabled
delivery or unavailable storage. Tests use a simulated provider.

## Limits and monitoring

Set MAILMESH_PER_MINUTE (default 60 dispatch attempts per UTC minute)
and MAILMESH_DAILY_RECIPIENTS (default 1000 recipient attempts per UTC day)
to positive integers. Fixed windows are shared by workers using the same
SQLite file. Provider failures consume capacity. Replays, local rejections
and conflicts detected before dispatch do not. Local limits return 429 with
Retry-After in seconds. Split batches larger than the daily budget using
distinct keys. These limits do not throttle unauthenticated HTTP traffic.

GET /ready checks local configuration and SQLite readability, without
contacting Resend. GET /metrics requires the API bearer token and reports
per-process HTTP response counts for POST /emails since startup, including
replays. These are not delivery counts. The server logs JSON request IDs,
status codes, duration and upstream error codes.

Provider credential rejection returns 502 provider_configuration. Correct
credentials before retrying. Provider validation returns 422. These definite
rejections release the key, as does 429 provider_rate_limit (numeric
Retry-After or 60 seconds by default). Provider conflicts, timeouts and
uncertain failures retain reservations for reconciliation.
