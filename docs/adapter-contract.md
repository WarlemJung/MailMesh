# Provider adapter contract (v0.1, internal)

MailMesh adapters implement `EmailProviderAdapter` from `@mailmesh/core`. The interface is intentionally minimal and remains **internal/pre-1.0**; package exports still point to TypeScript source, so these packages are not certified for publication to npm.

## Required behavior

- A unique, stable `id` identifying the upstream provider.
- `send(EmailMessage)` returns `{accepted: true, providerMessageId: string}` **only** when the upstream explicitly accepts the request and supplies a nonempty message ID.
- A definite upstream HTTP rejection throws `ProviderError(status, retryAfter)`. The orchestration layer, not the adapter, decides whether fallback is safe.
- A timeout, connection reset, 5xx or malformed success response **must not** trigger retries inside an adapter: the result may be ambiguous. The orchestration layer owns idempotency, pending reconciliation and safe fallback.
- Provider secrets stay in process memory and must not be logged. Use injected `fetch` in tests. No real network calls in CI.
- Preserve the existing provider-specific request mapping. Resend forwards the idempotency key in its header; Brevo does not claim upstream idempotency support.

## Contract tests

The reusable suite in `packages/core/testing/adapter-contract.ts` checks stable ID, request mapping, acceptance, error status/retry-after, malformed success and uncertain network errors. Both `packages/adapters/resend/src/adapter-contract.test.ts` and `packages/adapters/brevo/src/adapter-contract.test.ts` run it using mocked fetch.

For a new adapter: create `packages/adapters/<provider>`, implement the core interface, import and execute `runAdapterContract` with provider-specific fixtures, register its factory in `apps/api/src/control/registry.ts`, add dedicated edge-case tests, then run the full monorepo CI. Real sandbox delivery and webhook verification are separate opt-in integration tests requiring secret credentials.

## Publishing gate

Before npm publication, build JavaScript and declarations into `dist/`, define exports and engine constraints, run packed-package installation/consumer tests in Node 24, verify license and README per package, and document versioning/semver guarantees. **No npm publication or stability promise is made by this change.**
