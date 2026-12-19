# MailMesh

Self-hosted email API in early development. Node.js 22+, pnpm 9.15.4.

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
when retrying an uncertain result. Deduplication depends on Resend's retention
window. There is no local persistence, queue, failover or automatic retry.

400 indicates invalid input, 401 invalid local credentials, 409 a conflict
and 422 provider validation failure. Provider account rate limits apply.
Back off on 429. A 502 or 504 may leave delivery uncertain. The upstream
timeout is 10 seconds. Tests mock the provider and need no credentials.
