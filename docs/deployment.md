# Self-hosting (development / evaluation)

MailMesh's managed API is built for **one host, one API process**, local SQLite storage and a separately protected backup location. It is **not production-certified**.

1. Install Docker Engine + Compose, or Node.js 24 and pnpm 9.
2. Generate **two different** secrets: `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
3. Put `MAILMESH_ADMIN_KEY` and `MAILMESH_MASTER_KEY` in a **local untracked .env**, not your repository.
4. Start: `docker compose up --build -d`.
5. Check: `curl http://127.0.0.1:3000/ready`.
6. Configure projects and upstream provider credentials using the [managed API](managed-api.md) or `/dashboard`.

## Upgrades and shutdown

Stop the old worker and back up both databases and the original master key before upgrading.
The first startup checks legacy encrypted credentials, webhook secrets and retained jobs, then
writes a separate key verifier in each database. A mismatch blocks startup before any job is taken.
For a legacy installation with project keys but no encrypted records, supply an existing project
token via `MAILMESH_UPGRADE_PROJECT_KEY` for the first start only. Remove it from the environment
afterward and recreate the container. Never generate a replacement master key to troubleshoot
an existing deployment. If verification fails, keep the worker stopped and review the original
keys and matching snapshot pair.

Compose allows 45 seconds to stop. Shutdown stops queue polling and scheduled backups,
lets active provider requests settle and prevents new fallback calls. Allow additional time
on hosts with long synchronous backups. After forced termination follow the offline recovery procedure.

## Runtime hardening

The multi-stage Docker image builds and tests the TypeScript workspaces in a separate stage; only compiled JavaScript/declarations, production dependencies and compiled dashboard assets enter the non-root runtime. The runtime runs Node as PID 1. Compose uses a loopback port, read-only root filesystem, writable /data and /backups volumes, /tmp tmpfs, dropped capabilities, no-new-privileges, bounded logs and configurable CPU/memory limits (defaults 1 CPU and 512 MiB).

For remote use, terminate TLS at a reverse proxy, restrict admin routes by network policy, and do not directly expose the backend port. [Example Nginx configuration](../deploy/nginx.conf.example) supplies explicit request limits and forwards the actual peer rather than appending user-provided forwarding headers. Adjust rates to your provider callback volumes; proxies may reject valid traffic when overloaded. No production proxy is automatically deployed.

`MAILMESH_TRUSTED_PROXIES` defaults to empty (Fastify trusts the socket peer, not forwarded IP headers). Specify only the exact address/CIDR of actual trusted proxy peers, e.g. the loopback address for a native same-host proxy. In a container inspect the **actual** source address seen by the API; it may be the bridge gateway, not 127.0.0.1. Never trust all, wildcards, or an entire public network. Ensure direct untrusted access to the backend is impossible. Process-local auth-failure budgets do not prevent signature-computation DoS or replace ingress rate limits.

`MAILMESH_LISTEN_BACKLOG` defaults to 1024, bounded 128–4096. Node requests this backlog; OS limits, SYN queues, reverse proxies, CPU, filesystem and file descriptors still constrain capacity. Prefer Linux/local SSD rather than NTFS for performance-sensitive hosting. Run `corepack pnpm --filter @mailmesh/api burst` for 500/1000 concurrent loopback TCP connections (separate client process, simulated provider) and `corepack pnpm --filter @mailmesh/api soak 600 10` for sustained verification. Re-run on the actual host with a separate load generator before making capacity claims.

## Backup

[Backup and offline restore](backup-and-restore.md) describes automatic verified snapshots, retention, off-host copies and safe quarantine on restore. Protect the master key independently. No automatic cross-host replication or key rotation is performed.

The service does not currently handle multi-host scheduling, distributed locking, GDPR deletion, domain validation or high-volume campaigns. Only configure legitimately owned upstream accounts and respect provider terms, consent and quotas. Live Resend/Brevo callbacks must be validated separately.
