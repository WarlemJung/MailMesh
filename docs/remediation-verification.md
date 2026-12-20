# Operational remediation — traceability

Baseline: main `35664788cc995402fe87e8dc39fc5ad8754b081a7f165380a9915f976c4dbdd1`. The following maps the 13 findings from the operational homologation to concrete changes and verification requirements.

| Finding | Implementation | Verification |
|---|---|---|
| PERF-001 | Configurable TCP backlog (1024 default), separate-process burst test | 500/1000 sockets in local Linux; target-host/Windows retest still required |
| OPS-001 | Multi-stage image, production dependencies and compiled runtime only | CI image-size (<250 MiB), dependency and shutdown gates |
| SEC-001 | Explicit restricted proxy trust, example Nginx ingress limits and TLS guidance | Tests for trusted/untrusted IPs/IPv6; deployment-specific configuration required |
| UX-001 | Restore test defaults on lock; clear temporary secrets | Real Chromium smoke |
| BUG-001 | JSON-only webhook parser and 415 before auth-failure accounting | Webhook regression |
| BUG-002 | Release neutral probe without resetting accumulated failures, fence stale results | Circuit unit tests + HTTP 400/422/429 integration |
| BUG-003 | 409 idempotency_closed for terminal dead queue key, no resend | Queue reconciliation regression |
| BUG-004 | ProviderError.name and minLength 1 on account path ID | Core and OpenAPI tests |
| OPS-002 | SHA-pinned Actions, Compose resource/log limits, private writable volumes and publishable compiled tarballs | CI Compose validation; core pack check; no npm publication |
| DOC-001 | OpenAPI error responses, shared auth budgets, routing, queue, webhooks and backup docs | OpenAPI validation and route coverage |
| UX-002 | Close disclosures on lock; visible disclosure indicator | Browser smoke and CSS tests |
| UX-003 | Clear revoked secret, lock on admin 401, fence stale requests | Browser key revoke/lock smoke |
| UX-004 | Align forms, dismissible accessible notice | Browser layout matrix (seven widths) |

## Local verification before opening the PR

- 112 automated tests passing (core 6; adapters 11 each; API/dashboard 84).
- Strict TypeScript typecheck, dashboard typecheck, Vite build and all workspace JS/declaration builds pass.
- Burst (separate client process, stub) 500/500 and 1000/1000 accepted; no transport errors; two provider calls total; 0 real emails. Linux p95 330.26 ms and 373.32 ms respectively. Burst repeats the *same key* per batch; it is not a benchmark of 1000 unique upstream sends.
- Backup tests cover startup, scheduling, manual creation, rotation, integrity, corrupted snapshot refusal, failure cleanup, guarded restore, queued-job quarantine, project key continuity and disabled mode.
- Core package tarball verified locally: compiled JS/declarations, README, license and exported dist paths only. No publication.

Local Docker and Chrome binary are unavailable. CI runs a real Chromium smoke using isolated stub adapters, a production-only Docker image check and a 600-second simulated soak. Evidence from the CI run is required to declare these gates passed. Live upstream delivery/webhooks and target-host sustained performance remain outside this remediation and must be homologated before declaring production readiness.
