# ADR 0042: Verified Restore and Execution Reconciliation

## Status
Accepted

## Context
Following the verified consistent backup system introduced in Ticket #66 (ADR 0041), Ticket #67 requires a robust disaster recovery, restore, and reconciliation subsystem. Restoring a platform backup must account for several fundamental challenges:
1. Restoring cannot safely perform an incremental or in-place merge into an active, running database without causing primary key collisions, broken foreign key constraints, or partial corruption.
2. Transient systems such as Redis task queues and Qdrant vector databases cannot be trusted as durable sources of truth across disasters; they must be reconstituted deterministically from PostgreSQL and payload storage.
3. Interrupted workers or orphaned leases from pre-disaster runs could result in duplicate execution or illegal state transitions if not properly fenced.
4. If payload files in a verified backup are missing or corrupted, naively mutating the artifact disposition to `Deleted` would falsify history and destroy audit lineage. A clean separation between intentional deletion and physical storage defects is essential.
5. Recovery keys and decrypted secrets must be verified at restore time without ever being logged, persisted in plaintext, or leaked across error responses.

## Decisions

### 1. Isolated Destination Restoration
- Restore audit records remain durable in a separate, already migrated control database with an existing authorized Owner Web identity. SQL failures are never replaced by in-memory success.
- Restoration requires an isolated, clean PostgreSQL database and payload storage root. An advisory lock and exclusive payload-root lock serialize destination use; nonempty databases/directories and symlink roots are rejected before import. It is never an in-place merge into an active running instance.
- Migrations (`database/migrations/*.sql`) are applied in lexicographical order and tracked in `public.schema_migrations`.
- Snapshot data (`database/snapshot.sql`) is loaded in a single transaction, recreating relational state, sequences (`setval`), and foreign keys.
- Snapshot replay suppresses captured user triggers only during the isolated import and restores their original enabled/disabled/always/replica modes before foreign-key validation. Normal admission and retention guards apply again after import.
- Table records are verified against `database/tables.json` to ensure identity columns, JSON arrays, bigint precision, and microsecond timestamps are preserved without loss.

### 2. Artifact Quarantine Protocol (Preserving Lineage)
- When a payload file is missing or corrupted during restoration:
  - The restore continues rather than aborting the entire database recovery.
  - Affected artifacts are inserted into `artifacts.quarantined_artifacts`.
  - **Crucial Rule**: The artifact's disposition in `artifacts.artifacts` remains unchanged (e.g. `Available`). It is NEVER marked as `Deleted`. `Deleted` represents intentional Owner tombstoning and lineage; masking storage corruption as Owner deletion destroys auditability.
  - Quarantined artifacts are blocked from download grants (`artifact_quarantined`) and excluded from vector collections.
  - An explicit repair path (`/artifacts/{id}/repair`) is recorded on the quarantine record and exposed in responses.

### 3. Execution Reconciliation and Lease Fencing
- Volatile queues (Redis) and worker leases are assumed lost or orphaned during a disaster:
  - **Fencing**: All active worker lease tokens on jobs in `Running` or `Leased` state are cleared (`lease_token = NULL`, `leased_until = NULL`).
  - **Replay-Safe Reset**: Jobs configured as `ReplaySafe` that have not exceeded `max_attempts` and have valid deadlines are reset to `Queued` without consuming an extra lease generation (the next Worker claim increments it), and their durable messages from `execution.dispatch_intents` are redispatched to Redis.
  - **Failure & Cancellation**: Non-replay-safe jobs or jobs exceeding deadlines are marked `Failed` with `lease_expired`. Pending cancellations transition to `Cancelled`.
  - **Unfinalized Results**: Runs that had completed candidate results and output manifests prior to interruption are committed to `Succeeded`.
  - **Workflow & Experiment Resumption**: The reconciler triggers workflow and experiment reconciliation loops to resume eligible steps and trials.

### 4. Deterministic Projection Rebuilding
- Vector projections in Qdrant and active index bindings in `collections.active_index_bindings` are rebuilt from scratch using PostgreSQL collection records and payload artifacts.
- During index rebuild, deleted or quarantined artifacts are gracefully skipped without failing the collection rebuild.

### 5. Recovery Key Verification and Zero-Leak Security
- The 64-character hexadecimal recovery key is matched against `manifest.secrets.keyFingerprint`.
- Every encrypted secret in `security.encrypted_secrets` must decrypt successfully; restore fails closed (`invalid_recovery_key`) if decryption fails.
- Neither recovery keys nor decrypted secrets are ever written to disk, logged, or returned in API responses or command receipts.

## Consequences

### Positive
- Predictable, deterministic disaster recovery into clean environments without primary key or sequence collisions.
- Clear distinction between logical deletion (tombstones) and physical storage defects (quarantine).
- Elimination of duplicate execution or zombie worker adoption via strict lease fencing and replay-safety checks.
- Zero data loss for completed candidate results even if the finalization transaction was interrupted by a disaster.
- Resilient projection rebuilding without depending on volatile external services.

### Negative
- Rebuilding vector projections from scratch consumes compute during large disaster recoveries.
- Quarantined artifacts require manual or automated repair intervention to restore full payload availability.

## Operational readiness

The target PostgreSQL database, payload root, Redis database and Qdrant instance must be explicitly provisioned and isolated. Keep target API/Workers stopped until the restore reaches `Completed`; there is no automatic cutover. HTTP restore uses `TARGET_DATABASE_URL`, `TARGET_PAYLOAD_STORAGE_ROOT`, `TARGET_REDIS_URL` and `TARGET_QDRANT_URL`, while command receipts and restore audit records stay in the source control database. Without the target configuration, queries remain available and restore rejects the live database.

The CLI requires `CONTROL_DATABASE_URL` and `RESTORE_CLIENT_IDENTITY_ID` as well as those target settings. Supply the key through `PLATFORM_RECOVERY_KEY`, never a command-line flag. The control database must already have the restore migration. A failed destination must be discarded and reprovisioned before a new attempt; it is never resumed by overwriting partial data.

Archived migrations must match a contiguous prefix of installed migrations byte-for-byte. PostgreSQL compares restored rows against the original `tables.json` text as JSONB multisets before reconciliation, preserving big integers and microsecond timestamps. Remaining compatible runtime migrations are then applied. Errors from dispatch, reconciliation, embedding, index building or pending index reconciliation fail restoration with a safe code.

`POST /artifacts/{id}/repair` requires the Owner `RepairArtifact` action, an Idempotency-Key, numeric `If-Match` version and `application/octet-stream` body (maximum 100 MiB). Only bytes matching the original Content Descriptor size and SHA-256 may clear quarantine. It keeps the Artifact identity and disposition, and cannot repair a logically deleted Artifact.
