# Execution, Artifacts and Media ownership

Issue #121 completes the narrow cross-module transaction exception in #26.
No schema migration, contract version, fingerprint revision, model, normalization
rule, provenance meaning or operating default changes.

| Exchange | Owner and values | Persistence boundary |
| --- | --- | --- |
| Ingestion/recovery → Artifacts | Artifact IDs, descriptors, payload locators, recovery provenance | `ArtifactRepository` owns acceptance/recovery writes. |
| Execution → Artifacts input admission / disclosure / Worker claim | Artifact ID → available descriptor/payload value and bundle counts; ordered member payload values | `ExecutionArtifactAccess.findInput/findBundlePayloads`; Artifacts owns its SQL and keeps shared Artifact/payload locks in the caller transaction. |
| Execution → Artifacts Result Cache validation | Source Operation Run ID + Output Manifest values → storage keys or unavailable | `findOutputStorageKeys` checks provenance, disposition, quarantine and live payloads. Execution owns fingerprints, source status, cache entries and manifests; payload existence remains a storage check. |
| Execution → Artifacts atomic adoption | Operation Run ID, input Artifact ID, ordered output descriptors/IDs/ports, completion time | `adoptOperationOutputs` writes Payload/Content Descriptor/Artifact/operation provenance through Artifacts. It never starts, commits or rolls back a transaction. |
| Execution recovery → Artifacts | Operation Run ID → presence of committed operation provenance | `hasOperationProvenance`; execution recovery owns state transitions. |
| Media adapters → Media → Execution | Normalized fetch/normalize/transcription results and Raw Evidence values | `src/media/contracts.ts` and `transcribe.ts` own semantic checks; adapters perform transport, sandbox invocation and normalization; Worker controls validation phase, rejection and adoption. |
| Retrieval → Artifacts | Chunk/embedding Artifact descriptor/ID and Collection/document provenance values | `CollectionArtifactWriter` owns the existing atomic writes; Retrieval persistence delegates without Artifact SQL. Its Repository contract lives under Retrieval. |
| Providers/Security → Execution persistence | Pinned selection/disclosure/authority values, IDs and capability/profile revisions | Existing PostgreSQL infrastructure joins implement selection and live-authority locking; Pool, SQL and row DTOs remain inside infrastructure/composition roots. No SQL or engine document enters Execution/Media/Artifacts domain logic. |
| Cloud submission adapters → Execution | Submission/approval IDs, disclosure and audit values | Execution owns `cloud-transcribe-store.ts` / `azure-di-store.ts` ports; PostgreSQL implementations stay in infrastructure. |

`createExecutionArtifactAccess(client)` is infrastructure composition: it binds the
Artifacts-owned port to the **same** PostgreSQL client as execution finalization.
The domain interface has no Pool, query/client/transaction handle or engine DTO.
`finalizeSuccess` checks lease generation/token, cancellation and disclosure
before any publication; a failure anywhere rolls back Raw Evidence, Candidate,
all adopted output records, Output Manifest, cache and Job/Attempt/Operation
terminal states together. Physical content-addressed staging remains outside
that database transaction as before; unreferenced bytes are never adopted.

Documents owns document workflow ports, publication policies, PDF inspection validation and Document IR validation/corrections/projections;
Retrieval continues to own embedding/lexical/chunk contracts. Shared now contains
identity helpers, engine-neutral text distance and logical directory-byte
measurement only. Scoring normalization and decoder provenance policy belong to
Media. Resident model scheduling, capacity/settings and search/model resource
measurement belong to Retrieval. `directoryBytes` stays Shared because it only
measures files without following symlinks; it knows no model or retrieval policy.

Existing adapter exports of moved Media values/types remain compatibility
re-exports. Semantic consumers and the affected contract tests import Media
directly. The pipeline, model outputs and schema versions are unchanged.

Verification reuses Candidate rejection, cache invalidation, cancellation/lease
fencing, PDF output publication, Media and Backup/Restore coverage. The existing
PostgreSQL rollback case fails adoption of the **second** output to prove that
primary Artifact/provenance and both new payload rows roll back together with
Execution state. Focused real integration precedes unfiltered canonical Docker
acceptance. No historical model comparison is needed for this ownership change.
