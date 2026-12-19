# TypeScript SDK

The starter SDK resides at `packages/core/src/client.ts`. For now import it within the monorepo; packaging and publishing as a standalone npm module is planned.

```ts
import { MailMeshClient } from '@mailmesh/core';

const mailmesh = new MailMeshClient({
  baseUrl: 'http://127.0.0.1:3000',
  apiKey: process.env.MAILMESH_PROJECT_KEY!,
});
const result = await mailmesh.send({
  from: 'verified@example.org',
  to: ['client@example.org'],
  subject: 'Receipt',
  text: 'Thanks',
  idempotencyKey: 'receipt/2026-001',
});
console.log(result.providerMessageId);
```

**Server-side only:** never embed an API key in frontend bundles. Use stable idempotency keys per logical message. A timeout or 502 may represent an accepted message, so do not auto-generate a new key and resend without provider reconciliation.
