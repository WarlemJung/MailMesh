# Self-hosting (development / evaluation)

MailMesh's managed API is built for **one host** and local SQLite storage. It is **not production-certified**.

1. Install Docker Engine + Compose, or Node.js 24 and pnpm 9.
2. Generate **two different** secrets: `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
3. Put `MAILMESH_ADMIN_KEY` and `MAILMESH_MASTER_KEY` in a **local untracked .env**, not your repository.
4. Start: `docker compose up --build -d`.
5. Check: `curl http://127.0.0.1:3000/health`.
6. Configure projects and provider tokens using the [managed API](managed-api.md).

The default Compose port is bound to localhost only. For remote use place a TLS reverse proxy in front, enforce access rules and do not directly publish admin endpoints. Protect and back up the persistent named volume and the master key. A key loss makes provider secrets unrecoverable.

The service does **not** currently handle multi-host scheduling, backup automation, GDPR deletion, domain validation, or distributed locking. Do not use it as a large-scale campaign platform. The durable local queue and provider webhooks are available; configure account webhook secrets and expose only their HTTPS paths as described in [Managed API](managed-api.md).
