# Security policy

MailMesh is experimental self-hosted infrastructure, not production-certified.

## Reporting vulnerabilities

Use GitHub private vulnerability reporting or a private security advisory. Never include exploit details, credentials, private e-mail content or recipient data in public issues. No security response SLA is currently guaranteed.

## Deployment

- Generate unique MAILMESH_ADMIN_KEY and MAILMESH_MASTER_KEY values with a cryptographic random generator.
- Store secrets outside Git, in a secret manager, and protect the persistent SQLite databases.
- Back up encrypted provider credentials and the master key; losing the master key makes stored tokens inaccessible.
- Put a TLS reverse proxy and access control in front of the service before exposing it beyond localhost.
- Never retry an uncertain provider outcome under a fresh idempotency key.
- No external penetration test, formal threat model or independent code audit has been completed.

Treat e-mail addresses as personal data and follow applicable regulations, including the LGPD when relevant.
