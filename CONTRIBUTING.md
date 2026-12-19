# Contributing

MailMesh welcomes bug fixes, documentation, provider adapters, tests and accessibility improvements.

## Setup

Use Node.js 24 and pnpm 9.15.4. After forking, run:

~~~sh
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm audit --audit-level high
pnpm dashboard:typecheck
pnpm dashboard:build
docker build -t mailmesh:dev .
~~~

Open an issue before large API changes, storage migrations or changes to delivery guarantees. Use TypeScript strict, small pull requests, conventional commit messages and tests for changes.

Never commit credentials or customer data. Treat upstream 5xx, timeouts and network failures as uncertain: never automatically fall back when the first provider may have accepted the email. Provider integrations must conform to EmailProviderAdapter, document rate limits, verify sender requirements and include tests for rejection, success, timeout and invalid responses.

Use the PR checklist and keep documentation aligned with behavior.
