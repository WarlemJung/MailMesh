# Operational hardening — homologation follow-up

Baseline: pull request #33, commit `d4b1b13cdb345fb620e44f7e8cb5e89ff89969823b7b7830558434600c91302e`.
Scope: managed TypeScript API, SQLite ledger and queue, Resend and Brevo adapters. No new provider, distributed database, production deployment, or real email send.

| Finding | Resolution | Regression coverage |
| --- | --- | --- |
| BUG-01 | Brevo `invalid_email` maps to failed; unknown authenticated events counted without recording raw values. | Webhook mapping, deduplication and metrics |
| BUG-02 | Reconciliation atomically updates a uniquely identified uncertain attempt, ledger and linked job, with new audit references; preserves upstream HTTP status/timestamps. Offline recovery can finalize a job with proven linked acceptance. | Both decisions, webhook correlation, offline recovery, fencing |
| SEC-01 | Bounded per-process authentication failure limits by IP/account/kind and by IP; legitimate authenticated callbacks are not blocked. | 401/429 threshold and subsequent valid callback |
| BUG-03 | Account cooldown is distinct from binding failures; earliest positive eligible retry estimate accounts for quota resets and cooldowns. | Two upstream 429s, local cap, cooldown expiry |
| BUG-04 | Both send routes enforce an explicit 4 MiB encoded JSON limit; semantic text/HTML limits remain. | Multibyte HTML and 413 |
| BUG-05 | Disabled links can be reactivated with original ID; global credential disable removes associated circuit state and fences late outcomes. | Active duplicate, reattach, disable, generation fence |
| BUG-06 | Document and distinguish independent defaults for upstream accounts and project-level environment budgets; existing configured account caps are not changed. | Existing quota persistence and shared-account tests |
| BUG-07 | Queue and synchronous sends check the same namespace inside SQLite transactions; accepted synchronous sends become terminal queue metadata; conflicts fail immediately. | Queued/in-flight conflict, cross-mode replay, one dispatch |
| BUG-08 | Failed breaker acquisition before I/O records a definitive rejected/skipped attempt; no false uncertainty or optimistic refund. | Simulated breaker refusal and fallback |
| BUG-09 | OpenAPI 3.1 validated programmatically, including runtime route coverage, email schema and byte-limit responses. | Schema and route parity test |

## Local verification

- Node 24, pnpm 9.15.4, frozen dependency lockfile.
- `pnpm typecheck`: passed (including operational soak script).
- `pnpm test`: 97 tests passed (core 5; Resend 11; Brevo 11; API/dashboard 70).
- `pnpm dashboard:typecheck`, `pnpm dashboard:build`: passed.
- `pnpm audit --audit-level high`: no known vulnerabilities reported.
- Real loopback HTTP smoke, 3 s at 10 requests/s: 30 requests, 24 distinct accepted dispatches, 3 intentional conflicts, 0 duplicates, 0 real emails. Exact counts independently cross-checked in the SQLite ledger.
- GitHub CI fetches the branch history and explicitly detaches/verifies the immutable event commit (compatible with the repository’s SHA-256 history) and runs the same validation. The separate branch-push/fork-PR soak job runs for 600 seconds at 10 requests/s; inspect its run logs for the final result. Docker build and shutdown are verified by the CI test job (Docker unavailable in the local execution environment).

## Deployment gates and limits

- No automatic retry of ambiguous delivery outcomes. Do not issue a fresh key to bypass an uncertain send.
- Queue jobs retain their key on failure; terminal payload deletion prevents unattended redrive.
- Historical ambiguous rows without a provable unique dispatch cannot safely associate webhook events. Back up both databases and master key before migration.
- Webhook limiter returns 429 after invalid authentication; verification still occurs to protect legitimate callbacks. Apply ingress-level limits, TLS and trusted proxy controls as documented.
- Real provider credentials, DNS / sender identity verification, real delivery and live callbacks were not tested. They require explicit authorization and a test recipient, and remain a release acceptance gate.
- The stability test is not a high-concurrency stress test or a provider SLA. Existing synchronous SQLite architecture remains intentionally single-host.
