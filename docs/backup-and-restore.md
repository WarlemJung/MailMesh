# Verified backup and offline restore

MailMesh supports a **single API process** with two distinct on-disk SQLite databases. No cloud service or subscription is required. In Compose, automatic backups default to every 24 hours, retaining seven completed snapshot pairs in the separate private `mailmesh-backups` volume. A separate volume on the same host does **not** protect against host/disk loss.

## Configure

| Variable | Default | Description |
|---|---|---|
| `MAILMESH_BACKUP_DIR` | native: disabled; Compose: `/backups` | Existing or creatable private directory (owner-only 0700 on POSIX). |
| `MAILMESH_BACKUP_INTERVAL_SECONDS` | 86400 | 60–604800 seconds. Startup creates a snapshot if none exists or the latest is overdue. |
| `MAILMESH_BACKUP_RETAIN` | 7 | 2–90 valid completed snapshots. |

The service checks the due time at most once per minute. An administrator can view status and create snapshots through `GET /v1/admin/backups`, `POST /v1/admin/backups` or the Operations panel. The API never serves snapshot contents or filesystem paths. Failed backup attempts are logged without sensitive data. Monitor the snapshot age and failure status independently of readiness.

Poll the authenticated `GET /v1/admin/metrics` endpoint and alert on `backup.alert`.
When backups are disabled the response contains only `backup.enabled=false` for this section.
When enabled, `ageSeconds` measures time since the last verified snapshot was started, or null
if none is known. Checks run at startup and creation. Polls check file presence without
rehashing every file. `stale` indicates no usable snapshot, missing files or age beyond
the interval plus 60 seconds. Staleness or two consecutive creation failures triggers the alert.
The per-process `consecutiveFailures` counter resets on success or restart.
Investigate storage access, available space and snapshot integrity even if readiness remains healthy.

Each snapshot consists of `control.sqlite`, `ledger.sqlite`, and `manifest.json`. Using `VACUUM INTO`, both databases are captured synchronously in the single application process (no other JS request/worker writes interleave). This includes committed WAL changes. Every file is checked with SQLite integrity and foreign-key checks, hashed using SHA-256, then fsynced; the directory becomes visible under its complete name only after the pair is verified. Rotation occurs only after a successful new snapshot. The file system must provide normal local atomic rename/fsync semantics. On Windows, directory fsync is not performed; restrict NTFS ACLs manually. **Do not share either database with another process that writes to it.**

The synchronous snapshots/checks can pause the event loop; benchmark them with representative database sizes and schedule for low traffic. Do not use network filesystems or configure competing backup/restore processes. Copy completed pairs to independent encrypted storage, verify checksums, and secure access to the backup volume. Provider secrets remain encrypted, but metadata is sensitive; the entire snapshot is **not** envelope-encrypted. Keep `MAILMESH_MASTER_KEY` and `MAILMESH_ADMIN_KEY` securely backed up separately. The master key is required to recover credentials and project API keys.

## Restore drill (offline; no network sends)

1. Stop **all** MailMesh processes. Preserve the original databases, WALs and logs, and identify the verified snapshot. Make a separate copy of the snapshot; never overwrite live files.
2. Build the TypeScript code (`corepack pnpm build`), then run:
   ```sh
   node apps/api/dist/storage/restore.js /absolute/path/snapshot-... /absolute/path/new-restore ALL_MAILMESH_PROCESSES_STOPPED
   ```
   For the Docker runtime the same script is `/app/apps/api/dist/storage/restore.js`; mount the completed backup read-only and a writable recovery location in an **offline**, separate container.
3. The target directory must not exist. Restore verifies the manifest and both files before copying, checks the copies, and creates a `RESTORE_REVIEW_REQUIRED` marker. All unfinished queue jobs (queued or processing) are quarantined as uncertain, with payloads removed, unless an explicitly linked accepted delivery proves acceptance. Unfinished dispatches are marked uncertain. No automatic resend occurs. The server refuses to open restored files in a directory with this marker.
4. Review provider records, especially all sends after the snapshot timestamp, key revocations, provider credential rotations, project deactivations, webhook configuration and quota usage. A rollback can forget newer accepted sends or restore revoked credentials; prevent clients from retrying old requests and rotate/revoke affected secrets. Record the recovery decision. Never create a new idempotency key to bypass uncertainty.
5. Only after review, remove the marker and configure `MAILMESH_CONTROL_DB` and `MAILMESH_DB` to the **new** directory's separate files, using the original master key. Run readiness, auth and stub-provider tests in isolation before allowing real traffic.

RPO is bounded by the last successful available snapshot, not by the configured interval alone. RTO depends on database size, backup transfer and manual review; no production SLA is claimed. SHA-256 detects corruption but does not authenticate against an attacker with write access to both manifest and snapshot. Restore does not have access to sends or revocations occurring after the snapshot.
