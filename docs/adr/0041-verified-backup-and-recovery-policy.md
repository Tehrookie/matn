# ADR 0041: Verified Consistent Backup and Recovery Key Policy

## Status
Accepted

## Context
Ticket #66 requires a production-ready verified backup subsystem that produces consistent, self-contained backups of the personal platform. The backup must protect relational state, content-addressed payloads, and encrypted secrets without service disruption. It must avoid backing up volatile stores (Redis, Celery, Qdrant) that can be reconstituted downstream, and it must guard against race conditions where concurrent garbage collection or artifact deletion purges payloads while a backup is in progress. Furthermore, secrets recovery must adhere to a strict security policy ensuring that decryption keys are never co-located with encrypted backups or exposed in plaintext.

## Decisions

### 1. Repeatable Read Relational Snapshot
To guarantee point-in-time relational consistency without global locks or stopping the database:
- A single PostgreSQL transaction with isolation level `REPEATABLE READ` is opened.
- Before its first snapshot read, the transaction acquires a `SHARE` lock on `artifacts.payload_objects`. It writes all payload pins in that transaction, then exports authoritative tables and encrypted secrets from the same snapshot. Physical GC takes a conflicting `ROW EXCLUSIVE` lock before its payload row lock; logical deletion remains permitted.
- The archive bundles applied schema migrations (`database/migrations/`), typed SQL data import (`database/snapshot.sql`), and structured JSON (`database/tables.json`). The SQL targets a database initialized with those migrations. It truncates that isolated destination, loads typed JSON records (including JSON arrays and identity values), and recreates foreign keys within a transaction to validate cyclic references. It is not an incremental merge into a running database.
- Tables are discovered from application schemas rather than silently omitting future tables; temporary payload pins are excluded. Acceptance loads the archive into a separate PostgreSQL database and compares every captured table.
- Snapshot import SQL disables captured user triggers within the isolated import transaction and restores each original trigger mode before foreign-key validation. Historical rows are replayed exactly; admission/retention triggers must not reclassify facts or append new lifecycle events. Live source triggers stay enabled.
- The snapshot captures the migration schema version (`databaseSchemaVersion`) and records active payload object references.

### 2. Live Payload Pinning and GC Deletion Deferral
To prevent physical deletion races between artifact purging and payload copying:
- A dedicated tracking table `artifacts.backup_payload_pins` pins each active payload SHA-256 hash to the backup ID with an expiration lease (`expires_at`).
- When an artifact purge is executed during an active backup:
  - Logical disposition transitions to `Deleted` immediately.
  - Physical payload deletion (file removal and `artifacts.payload_objects` deletion) is deferred if the SHA-256 hash is pinned.
  - Background cleanup may select a pinned artifact; the physical purge operation rechecks active pins under its payload lock and defers removal.
- Leases begin at snapshot commit and renew during copying and verification. Pins are deleted on completion/failure; after process loss their expired leases cease to protect physical bytes. Expired rows may remain until record cleanup.
- The snapshot lock briefly delays payload writes/physical GC. Other database work and logical disposition changes continue; the lock is not held during file copying.

### 3. Encrypted Secrets Store & Recovery Policy
To secure platform secrets while enabling disaster recovery:
- Configured secrets are captured alongside relational data as AES-256-GCM encrypted envelopes. The reserved `azure-di-primary` reference is seeded even when Azure is unconfigured: its database reference is preserved, but it has no encrypted-store metadata/value until configured. Missing envelopes for other references fail the backup. The immutable process-configured Azure envelope is included when it is the configured source.
- Decryption capability is verified at backup creation time using an Owner-provided recovery key or platform environment key.
- The recovery key and plaintext secrets are **never** written to the backup directory, never serialized into `manifest.json`, and never sent in client responses.
- Manifest records key fingerprint (`SHA-256(keyHex)`), algorithm, and purpose metadata, enabling future verification without exposing credentials.

### 4. Integrity Manifest and Post-Creation Physical Verification
To prevent false-positive backup success:
- A cryptographic manifest `manifest.json` enumerates all relational dump files, unique payload objects, encrypted secrets files, and explicit subsystem exclusions with sizes and SHA-256 digests.
- Before reporting `Completed`, the backup service performs end-to-end physical verification:
  - Verifies presence, size, and SHA-256 checksums of every file listed in the manifest.
  - Parses the database JSON and verifies that its live payload inventory matches the manifest. Real SQL import correctness is verified by Docker acceptance against an isolated PostgreSQL database.
  - Verifies secret envelope decryption using the recovery key.
  - Scans for forbidden inclusions (Redis dumps, Qdrant vectors, staging/quarantine files).
  - Streams every inventoried file to inspect recovery-key and decrypted-secret values as well as known secret patterns. Rejects extra files/directories, symlinks, unsafe paths and malformed manifests.
- Each backup uses an exclusively created directory under the configured backup root; callers cannot select arbitrary write locations. Failed partial directories are removed; records and API errors carry generic codes, never raw storage/provider messages.
- The backup transitions to `Completed` only if physical verification passes (`verificationStatus: "Passed"`). Any defect marks the backup `Failed` with safe, redacted diagnostics.

### 5. Scope Boundary: Restore Deferred to Ticket #67
The backup directory format and manifest structure are designed to be cleanly consumable by ticket #67 (Restore, Reconciliation, and Index Rebuilding). This ticket deliberately scopes out database restoration, vector re-indexing, and reconciliation routines.

## Consequences

### Positive
- Zero downtime consistent backups.
- Complete protection against GC deletion races during backup copy operations.
- Strong cryptographic guarantees with no risk of plaintext secret exposure.
- Self-verifying backup archives that cannot be falsely marked successful when corrupted or incomplete.
- Clear separation between durable authoritative platform state and volatile/rebuildable caches.

### Negative
- Concurrent disk I/O during payload copy must be accounted for in disk capacity planning.
- Payload pinning temporarily delays disk space reclamation for purged artifacts until backup completes.
