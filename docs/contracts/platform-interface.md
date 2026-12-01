# Platform Interface contract

## Document IR v3

Approved digital PDF, Azure, Paddle Fast and Surya normalization now emits `document-ir-v3`; historical v1/v2 results remain readable and corrections preserve their source version. Explicit Docling/PP-Structure challengers retain v1. [ADR0044](../adr/0044-document-ir-v3.md) defines the full contract and #127 verification records the exact source/image and acceptance scope.

- v3 `table.rows` contains anchors with zero-based `row`/`column`, positive `rowSpan`/`columnSpan`, and Text/nonempty `text` or Blank/absent text. Covered positions are omitted; coverage must be exact with no overlaps/holes/out-of-bounds or cross-Region spans. `rowRegionIds` binds each row to its page-local Region; a Table can continue through multiple Regions/pages. Grids are bounded to1,000,000 positions.
- Region/cell `bounds` and `polygon` are optional source geometry in page coordinates. Present geometry has `Trusted`/`Approximate` status; missing geometry is absent, never a guessed page-sized rectangle. Polygon/bounds/reference validation fails closed.
- Root `relations` contains unique IDs and `CaptionOf`, `FootnoteOf` or `Continues` edges between stable Element IDs. Endpoints/type semantics are checked; continuations are acyclic, nonbranching chains. Proximity does not supply a caption relation.
- v3 `image` contains `source`, pixel `width`/`height`, logical `artifactId`, exact `contentDescriptor` (`id`, `mediaType: image/png`, `sizeBytes`, `sha256`), and `provenance` (`pageIndex`, `regionId`). The image Artifact's operation provenance supplies the original input/run. An optional plural `outputManifest.outputs.images` lists newly adopted image IDs; SHA is not identity. Correction reuses existing image IDs. All image/IR/projection Artifacts and references commit atomically; failed images/references publish no partial result.
- `UpdateTableCell` accepts `{type:"UpdateTableCell",elementId,row,column,text}` for a v3 anchor; empty text makes Blank. It preserves spans/geometry, rejects covered coordinates, and is used instead of whole-table `UpdateText`. Other text/kind/order corrections remain available. Source geometry, relations and image identities remain immutable.
- v3 Markdown declares projection losses. `rag-projection-v2` declares lost cell spans, geometry, relations and image bytes while retaining page/Region provenance. v1/v2 still produce their historical RAG v1. Retrieval uses `chunk-strategy-elements-v2` for v3 with page-local table rows; old documents keep the original strategy. Existing Golden References do not acquire undeclared quality scores.
- Web review displays actual merged cells, page/Region continuation and explicit relationships. Images use existing authenticated Download Grants and same-origin retrieval. Image outputs are optional auxiliary outputs; Workflow fan-in continues requiring only its declared primary ports, and the full set of image references remains in Document IR.

Independent normalization Runtime Assets enter Execution Fingerprint and Worker admission. Provider/model/default choices remain unchanged. Migration0064 requires affected Operations, Jobs, Workflows and Experiments to drain on their old pinned runtime before upgrade; stop old producers/Workers first.

## Document IR v2 table cells

Historical results and document corrections can contain `document-ir-v2` tables. Table rows contain `{"kind":"Text","text":"nonempty Unicode"}` or `{"kind":"Blank"}` cells, preserving every position in the rectangular grid. V1 validation is unchanged. Unknown keys/kinds, mixed legacy strings in v2, invalid dimensions and Region links are rejected; covered/spanning cells remain unsupported in v1/v2. Markdown/RAG are lossy text projections; canonical cell states remain in the IR. Corrections/review consumers support both versions and preserve the source version; new approved normalization emits v3 as defined above. Structural conformance is not meaning acceptance. OCR operating choices are Surya Local Quality (Default521), Paddle Local Fast and explicit Azure Layout with disclosure approval. Comparison candidates are retired; their stored results remain readable.

## Authentication

Every Platform Interface Command and Query requires an active Owner session. The only unauthenticated endpoint is the operational `GET /health`, which is not a Platform Interface resource.

The local Web adapter holds its own Client Identity credential outside browser code. It exchanges that credential for a short-lived Owner session and places the opaque session token in an `HttpOnly`, `SameSite=Strict` cookie. PostgreSQL stores SHA-256 digests of credentials and session tokens, never their plaintext values.

### Open Owner session

`POST /owner/sessions` with `Authorization: ClientCredential <credential>`, a non-empty `Idempotency-Key`, and no request body. The key is scoped to the authenticated Client Identity and the `OpenOwnerSession` Command; retrying the same key returns the same session receipt without creating another session.

HTTP 201 returns the opaque token to the authenticated adapter, its 15-minute expiry, and the Client Identity derived from the credential:

```json
{
  "sessionToken": "<opaque token>",
  "expiresAt": "2026-09-05T12:15:00.000Z",
  "clientIdentity": {
    "id": "<uuidv7>",
    "displayName": "Local Web (local-web-1)"
  }
}
```

The Web same-origin endpoint is `POST /api/owner/sessions`. It removes `sessionToken` from the JSON response and writes it only to the protected cookie. Identity-bearing bodies are rejected with `invalid_request`; an identity is never accepted from request content. One API can bootstrap multiple independent Web instances through `WEB_CLIENT_IDENTITIES_JSON`; duplicate instance IDs or credentials fail startup.

The Telegram adapter connects using its own independent Client Identity (channel kind `telegram`), configured with instance ID `TELEGRAM_CLIENT_INSTANCE_ID` and credential `TELEGRAM_CLIENT_CREDENTIAL`. Its authorized action grant includes `IngestArtifact`, `StartWorkflowRun`, `ControlWorkflowRun`, `GetWorkflowRun`, `GetArtifact`, `CreateDownloadGrant`, and `ApproveDisclosurePlan`. It exchanges its credential for an Owner session via `POST /owner/sessions`, obtaining an independent session token used for subsequent platform commands and queries. Large-result Download Grants remain bound to this Telegram identity: local download instructions must acquire a session with its credential, and must not consume the one-use grant before presenting it. Telegram reads the Artifact Content Descriptor to choose a byte limit and uses a local URL for the Owner.

### Client capabilities query

`GET /client/capabilities` with `Authorization: Bearer <session token>`.

HTTP 200 returns the ordered intersection of the current Catalog, active Authorization Grant, current policy, and the Client Identity channel capabilities:

```json
{
  "clientIdentityId": "<uuidv7>",
    "capabilities": ["OpenOwnerSession", "GetPlatformStatus", "GetClientCapabilities", "CreateIngestionSession", "FetchIngestionSource", "UploadIngestionPayload", "FinalizeIngestion", "GetIngestionRequest", "CreateDownloadGrant", "DownloadArtifact", "GetArtifact", "RequestArtifactDeletion", "RestoreArtifact", "StartOperationRun", "GetOperationRun", "SubscribeOperationRunEvents", "RequestOperationCancellation", "GetProviderCatalog", "SetOwnerDefault", "PublishWorkflowDefinition", "GetWorkflowDefinition", "StartWorkflowRun", "GetWorkflowRun", "GetCorpusRevision", "CreateCorpusReport", "GetCorpusReport", "PublishCorpusReport", "RecordCaseAdjudication", "RegisterCorpusCase"]
}
```

The list is abbreviated; the Experiment, promotion and Collection actions are omitted here for
readability and are specified in their own sections.

The response is descriptive only. Every later Command or Query performs authorization again, so revoking the Authorization Grant invalidates an existing session immediately.

`PurgeArtifactNow` is present in the platform Catalog but intentionally absent from the default Web Client Identity, Grant, and policy. It appears in this query only after an explicit high-sensitivity authorization grants it at all three boundaries.

Missing authentication returns HTTP 401 `authentication_required`; an invalid, expired, or revoked session returns HTTP 401 `invalid_owner_session`; an authenticated Client Identity outside its effective grant returns HTTP 403 `action_not_authorized`. These errors never expose credentials, tokens, database details, or policy internals.

## Platform status query

## Request

`GET /platform/status` with `Authorization: Bearer <session token>`.

The query is read-only and requires no body.

## Ready response

HTTP 200:

```json
{
  "status": "ready",
  "services": {
    "api": "available",
    "database": "available",
    "cache": "available"
  },
  "databaseMigration": "0026_faster_whisper_transcription"
}
```

## Not-ready response

HTTP 503 returns the same shape with `status: "not_ready"`; an unavailable dependency is identified as `unavailable`, and `databaseMigration` is `null` when PostgreSQL cannot prove the migration.

Unexpected failures also return HTTP 503 with the stable error code `platform_status_unavailable`. Responses do not expose connection strings, credentials, host paths, or raw dependency errors.

Authorization decisions write redacted audit records containing Client Identity, Authorization Grant, the ordered cause chain, action, outcome, and timestamp. Each adapter appends a UUIDv7 cause ID as a request crosses its boundary. Audit records contain no credential, session token, content, or raw request body.

The contract tests are `tests/owner-session.test.ts`, `tests/security-access.test.ts`, `tests/platform-status.test.ts`, `tests/ingestion-api.test.ts`, `tests/ingestion.test.ts`, and `tests/artifact-download.test.ts`. The Compose acceptance test is `tests/acceptance/local-platform.acceptance.ts`.

Every Command response includes `command-receipt-v1` with a stable Command ID, correlation ID, accepted status, typed resource reference, and query link. The Control Plane binds the Idempotency-Key to a SHA-256 digest of the typed Command payload; an exact replay returns the original result, while changed payload reuse returns HTTP 409 `idempotency_key_conflict`. Upload binds the key to its Ingestion Request, whose expected size and digest already pin the streamed content. Plaintext Owner-session and Download-Grant tokens are deterministically reissued and are never persisted in Command receipts.

## Provider Catalog and defaults

GET /provider-catalog?capability=InspectPdf is the GetProviderCatalog Query. It
returns the Capability's current configuration, its pinned contract revision,
the active Platform Default, the optional Owner Default, and the list of
available Providers with their pinned revisions. For capabilities with profiles
(such as `OcrScannedPdf`), it also returns the immutable Profile Revisions and
their settings.

For `ExtractDigitalPdf`, the Provider Catalog exposes the Platform Default
`Local digital PDF` and comparison-only `PP-StructureV3 Layout Challenger` with
`selectionRole: "Challenger"`. The Challenger is selected only by an explicit
`runOverride.providerRevisionId` (or a future Experiment Variant), not by
Platform or Owner Default before an explicit Promotion Proposal application. The direct SetOwnerDefault Command rejects an unpromoted Challenger. Its
successful execution publishes the same `documentIr` and `markdown` output ports;
Raw Evidence records the pinned models and normalizer revision. Failure is
terminal and does not fall back to `digital-pdf`.

Azure Document Intelligence Read and Layout are external `ExtractDigitalPdf`
Challengers on API `2024-11-30`. An explicit Run Override without a matching Easy
Mode grant starts an Operation Run with `status: "AwaitingApproval"`, `phase: "AwaitingApproval"`, an immutable
`disclosurePlan`, and `allowedActions` containing `ApproveDisclosurePlan` for an
authorized Owner. No Job is created until `POST /operation-runs/{id}/disclosure-approval`
receives `confirmed: true`, the plan `nonce`, and `expectedVersion` under an
Idempotency-Key. The approved run queues normally. Its outputs use the existing
Document IR and Markdown ports; raw Azure responses stay internal Raw Evidence.
`POST /easy-mode-grants` is an Owner Session Command requiring an Idempotency-Key
and `{confirmed:true, providerRevisionId, capability:"ExtractDigitalPdf",
dataCategory:"application/pdf", destination, expiresAt}` or `region` in place of
`destination`. Exactly one destination scope is required. `expiresAt` is an ISO
timestamp in the future or `null`. The response includes the immutable scope,
creation time, current revocation time, and Command Receipt. `GET /easy-mode-grants`
returns `{grants,nextCursor}` for Owner review using [continuation](list-pagination.md); `GET /easy-mode-grants/{id}` reads one grant.
`POST /easy-mode-grants/{id}/revocation` requires
an Owner Session and Idempotency-Key and returns the revoked grant and Command Receipt.
These actions are separate from operation permissions. A matching live grant queues
an Azure run without a separate Disclosure Approval; a nonmatch on a new run returns
to the existing Strict Mode flow. Revoking a grant blocks an already queued or running
run and requires a new Operation Run for Strict Mode approval. Each decision appears
in `execution.external_audit`.
The query returns `provider-catalog-v1` with the Capability contract revision, current
Catalog Snapshot, Provider administrative states and health, observed capacity
and resource availability, immutable Provider Revisions and Capability Bindings,
Profile Revisions, Platform Default, and the
optional current Owner Default. Configuration is safe catalog metadata and never
contains credentials or runtime secrets.

PUT /owner-defaults/InspectPdf is the idempotent SetOwnerDefault Command. It
accepts providerRevisionId, expectedRevision, and a non-empty reason. Revision
zero means that no Owner Default exists. A successful response returns the
appended owner-default-v1 revision and its new Catalog Snapshot. A stale expected
revision returns HTTP 409 provider_default_version_conflict. An inactive,
disabled, unhealthy, or incompatible target returns
provider_revision_not_eligible.

`POST /promotion-proposals` is an idempotent `CreatePromotionProposal` Command.
It accepts `{selectionId, policy}` with a policy revision, coverage and confidence
floors, declared metric improvement, critical slice regression limits, and recorded
resource maxima. The `promotion-proposal-v1` response pins its Experiment,
selection, Provider Revision, Catalog Snapshot, Manifest fingerprint, authority,
and each gate's actual value, threshold, pass/fail and evidence. Creation never
changes a default. `GET /promotion-proposals/{id}` retrieves this immutable record.

`POST /promotion-proposals/{id}/apply` is a distinct idempotent Command. It
accepts `{scope: "Owner"|"Platform", expectedRevision, reason, confirmed: true}`.
`overrideReason` is required if any gate failed. The server derives the actor and
authorization grant from the Owner Session, requiring `ApplyOwnerPromotion` or
`ApplyPlatformPromotion` independently. The latter is absent from default Web
Client Identity, Grant, and policy and must be enabled explicitly at all three
authorization boundaries. Success returns the appended default
revision and Catalog Snapshot. Version conflicts return 409; failed gates without
an override return 422. Reapplying a proposal to the same scope returns 409 under
a different idempotency key. The application and any override reason are immutable
audit history. Seed Platform Default is revision zero.

POST /operation-runs additionally accepts an optional profileRevisionId and an
optional runOverride object containing providerRevisionId and settings. Selection
uses Run Override, Profile Default, Owner Default, then Platform Default. The
Operation Run read model pins the reason, Provider and Adapter revisions,
optional Profile Revision, effective settings, Catalog Snapshot, and stable
exclusions. An ineligible explicit choice returns HTTP 422
provider_selection_unavailable; it never falls back silently.
The current InspectPdf contract has no overridable semantic settings, so its
settings object must be empty; unsupported settings return invalid_run_override
instead of being recorded without taking effect.

## PDF inspection Operation Run

`POST /operation-runs` is the idempotent `StartOperationRun` Command. It accepts `{"capability":"InspectPdf","artifactId":"<uuidv7>"}` and returns HTTP 202 with a durable Operation Run. Only an available `application/pdf` Artifact is eligible. The response pins the selected Provider and Adapter revisions and Catalog Snapshot and explains that the choice came from the Platform Default. `forceExecution: true` bypasses Result Cache without changing the Execution Fingerprint.

A deterministic successful execution records `executionFingerprint` over the Capability contract revision, Provider and Adapter revisions, runtime dependencies, canonical effective settings, ordered input roles and payload SHA-256 values, and declared effects. A later match creates a new successful Operation Run with `resultSource.kind: "ResultCache"` and the original `operationRunId`, while reusing the same output Artifact IDs. Cache reuse performs no external transmission and therefore requires no external-disclosure approval; a miss applies the full execution eligibility policy before a Job is created. Ordinary execution exposes `resultSource.kind: "Execution"`. An unavailable required output invalidates the entry; failed, cancelled, and partial results never enter Result Cache.

`GET /operation-runs/{id}` is the `GetOperationRun` Query. It returns `Queued` or `Running` with a phase, or a terminal `Succeeded`, `Failed`, or `Cancelled` view. A queued run may carry a safe `Admission` status reason explaining missing Worker compatibility, capacity, Owner-service headroom, or the local heavy-work limit. Success includes normalized `result`, ordered `outputManifest.outputs.inspection`, and warnings. An inspection that detects an encrypted PDF terminates as `Failed` with `encrypted_input_detected` and publishes no inspection Artifact or Output Manifest. Other Candidate validation failures likewise publish nothing. Failure includes only a stable safe error; it never exposes subprocess output, paths, Worker Capability Snapshot details, allocations, usage, Raw Evidence, Candidate Result, queue messages, leases, or database details.

For `ExtractDigitalPdf`, the same Command accepts `{"capability":"ExtractDigitalPdf","artifactId":"<uuidv7>"}`. A successful Read Model carries a validated `document-ir-v3` result and `outputManifest.outputs.documentIr` plus `outputManifest.outputs.markdown`. Each port contains one independently downloadable Artifact ID; Raw Evidence remains inaccessible through the Platform Interface. The Document IR and Markdown media types are `application/vnd.personal-platform.document-ir+json` and `text/markdown; charset=utf-8` respectively.

The ExtractDigitalPdf Provider Catalog also exposes the pinned Docling Layout
and Tables revision with `selectionRole: "Challenger"`. It is selected only by
`runOverride.providerRevisionId` (or a future Experiment Variant), cannot become
a Platform, Owner, or Profile Default, and receives the same empty semantic
settings contract as the default extractor. A successful Challenger execution
has the identical `documentIr` and `markdown` output ports and media types.
Docling headings, paragraphs, tables, pictures, geometry, and reading order are
normalized into engine-neutral Elements and Regions; unsupported labels remain
`Unknown` Elements with a Docling Type Hint and warning when their text and
positions remain usable. Provider items that cannot satisfy the legal Element
contract remain in Raw Evidence and emit a warning instead of acquiring guessed
content or geometry. Raw Evidence retains the provider document, pinned package,
model-tree, Adapter and Normalizer revisions,
confidence, and errors, but none of it is returned through this API or
attributed to individual Text Runs without an exact mapping.
Failure is terminal and never falls back to the default extractor.

For `OcrScannedPdf`, the Command accepts
`{"capability":"OcrScannedPdf","artifactId":"<uuidv7>","profileRevisionId":"<uuidv7>"}`.
The Provider Catalog publishes active Local Quality (Surya) and Local Fast (Paddle)
Profile Revisions, with `languages: ["ara", "eng"]` and `jobs: 1`. The approved
Platform Default is Surya521 with Quality settings. The historical Tesseract
Fast/Balanced/Quality revisions remain readable as Retired (or permanently
Revoked when already revoked), not selectable. Success carries a validated `document-ir-v3`
result and `outputManifest.outputs.documentIr` plus
`outputManifest.outputs.searchablePdf`. The searchable PDF has media type
`application/pdf`; an OCR sidecar is neither published nor treated as a legal
representation. A failed independent parse, page-count, render, active-content,
Unicode-layer, or alignment gate returns `ocr_output_validation_failed` and
publishes no Artifact.

Surya's adopted representation records normalizer `surya-table-context-v2` in
Raw Evidence. Prose, headings and captions around a table retain their order as
separate Elements; table Text Runs contain its cells only. Split Elements share
the original approximate block geometry. This normalizer identity participates
in execution fingerprints and required Worker assets, so old cached results and
Workers lacking it cannot execute the repaired path. Model settings and the
approved Surya521 selection are unchanged.

For the Tesseract runtime cutover, stop old command producers and workflow /
Experiment reconcilers, then finish or explicitly resolve their pending OCR
work on the old runtime before applying migration0056. The migration refuses
nonterminal OCR operations/jobs, pinned OCR workflows (including held runs and
delegated Experiments), and pending OCR Experiments before changing catalog or
selection state. It never cancels work or rewrites an existing run's selection.
Saved workflow definitions receive new immutable revisions within the same
workflow identity; historical definitions and outputs remain readable.

The OcrScannedPdf Provider Catalog marks a comparison-only revision with
`selectionRole: "Challenger"`. The pinned PaddleOCR PP-OCRv5 Arabic Challenger
is selected only by `runOverride.providerRevisionId` (or a future Experiment
Variant), not by Platform, Owner, or Profile Default. A Challenger cannot be
written as an Owner Default. Its successful Read Model has the same
`documentIr` and `searchablePdf` output ports and schema as the local OCR
default; Raw Evidence records the pinned Adapter, model, and Normalizer
revisions but remains unavailable through the Platform Interface. Failure is
terminal and does not select another Provider.

For `CorrectDocumentIr`, the Command accepts an available Document IR Artifact (`application/vnd.personal-platform.document-ir+json`) and legal top-level `corrections`. Corrections are first-class command inputs, never Provider settings, and cannot be injected or bypassed by Run Override. Only canonical correction types are accepted (`UpdateText`, `UpdateTableCell` for v3 anchors, `ConfirmKind`, `SetReadingOrder`) with zero aliases. Text corrections on multi-region elements must specify `regionId` to prevent ambiguity. A successful run derives a new Artifact preserving the source IR version (v1/v2/v3) without mutating the source Artifact, and rebuilds lossy Markdown (`text/markdown; charset=utf-8`) and RAG projection (`application/vnd.personal-platform.rag-projection+json`, schema `rag-projection-v1` for v1/v2 inputs or `rag-projection-v2` for v3) Artifacts without rerunning OCR or extraction.

`POST /operation-runs` accepts an optional `priority` of `Interactive`, `Normal`, or
`Background`; omission means `Normal`. Priority affects fair admission order only and is
fixed on the Job together with its Resource Requirement.

Migration `0013_execution_admission_control` adds immutable Worker Capability Snapshots
and per-attempt requirement, allocation, escalation, and observed-usage evidence. Attempts
created before that migration keep unavailable evidence as `NULL`; no historical capability
or resource measurement is synthesized.

`POST /operation-runs/{id}/cancellation-requests` is the idempotent `RequestOperationCancellation` Command. It accepts `{"reason":"..."}`. A queued Job becomes `Cancelled` atomically; a running Job records a durable Control Request for cooperative Worker observation. The Read Model exposes the safe Owner reason and removes the cancellation action after terminal state. A terminal Operation Run returns HTTP 409 `operation_run_terminal`.

Queued and running Operation Run views may include `statusReason` for admission, a bounded retry, cancellation, or reconciliation and `progress` with only phase, completed/total/unit, and timestamp. These fields are safe projections rather than heartbeat or proof of success.

Read Models use an explicit schema version, carry a monotonically increasing `resourceVersion`, and include `allowedActions` derived from both state and the authorized Client Identity. The Operation Run schema is `operation-run-v1`. Command responses carry `command-receipt-v1`; accepted work uses `Accepted`, while a domain failure after command admission uses `Rejected` with a safe structured `Problem`. Exact Idempotency-Key replay returns the original result or rejection receipt, while a changed payload returns HTTP 409 `idempotency_key_conflict`.

`GET /operation-runs/{id}/events` is the `SubscribeOperationRunEvents` Query transported as SSE. Each `client-event-v1` envelope has a stable event ID, typed event and version, timestamp, Operation Run reference, per-resource sequence/resource version, correlation and causation IDs, and an allowlisted semantic payload. `OperationAdmissionDeferred` carries only the queued state and safe Admission reason. `Last-Event-ID` resumes after a sequence. A gap, invalid future sequence, or expired cursor returns HTTP 409 `cursor_expired`; the client must fetch the current Read Model and resume from its resource version. Events never expose leases, heartbeats, Worker identities or snapshots, resource measurements, paths, argv, Raw Evidence, Candidate Results, logs, or stack traces.

## Ingestion and Artifact download

`POST /ingestion-sessions` is the idempotent `CreateIngestionSession` Command. It accepts `originalName`, `declaredMediaType`, `expectedSizeBytes`, and lowercase SHA-256 `expectedSha256`; callers cannot supply a storage path. HTTP 201 returns the trackable Ingestion Request in `AwaitingUpload` state.

`POST /ingestion-fetches` is the idempotent `FetchIngestionSource` Command. It accepts `sourceUrl`, `originalName`, and `declaredMediaType`. Only HTTP and HTTPS URLs without embedded credentials are accepted. The command creates an `AwaitingFetch` Ingestion Request before network access, claims it atomically as `Fetching`, and then streams the response into quarantine through the same inspection and Artifact-acceptance path as an upload. A concurrent replay returns `fetch_in_progress` with the shared Ingestion Request ID without touching the claimed request or its quarantine content. The source URL is not returned or persisted.

The Fetch Broker resolves every hostname, rejects the entire answer set if any address is loopback, private, link-local, metadata, reserved, documentation, multicast, or otherwise non-public, and pins a validated address into the socket lookup. Every redirect repeats URL and DNS validation. The production limits are 100 MiB, 30 seconds, and five redirects. Declared and streamed byte limits are both enforced.

A successful fetch returns HTTP 201 with the accepted Ingestion Request and Artifact receipt. Safe failures return a stable error code plus `ingestionRequestId`, allowing the rejected request to be queried without exposing DNS answers, response bodies, raw network errors, or the source URL. Codes include `fetch_scheme_not_allowed`, `fetch_credentials_not_allowed`, `fetch_address_blocked`, `fetch_dns_failed`, `fetch_redirect_invalid`, `fetch_redirect_limit_exceeded`, `fetch_http_error`, `fetch_media_type_mismatch`, `fetch_payload_too_large`, `fetch_timed_out`, and `fetch_unavailable`.

`PUT /ingestion-requests/{id}/content` requires an Idempotency-Key and streams the body into quarantine while enforcing the platform size limit, computing SHA-256, and detecting the media type from its signature. HTTP 200 returns `Uploaded`; no Artifact exists in this state.

`POST /ingestion-requests/{id}/finalize` is idempotent per Client Identity and Command key. It returns an accepted Artifact only when declared size, SHA-256, and media type agree with inspection. A rejected request returns a stable rejection code and no Artifact. `GET /ingestion-requests/{id}` returns `ingestion-request-v1`, its monotonic `resourceVersion`, and authorized `allowedActions` only to its creating Client Identity. A rejected fetch remains trackable and never has an Artifact.

`POST /ingestion-requests/{id}/recovery-attempts` is the idempotent `AttemptPdfRecovery` Command. It requires an `Idempotency-Key` and accepts an optional `tool` (`"pikepdf"` or `"qpdf"`) and `budget` (`timeoutMilliseconds`, `maxMemoryBytes`, `maxPages`). Omitted budget fields use the recorded defaults of 60 seconds, 2 GiB, and 1,000 pages. The command initiates limited sandboxed recovery on the quarantined PDF without touching the original in quarantine.
- If all pages are safely recovered and independently verified by `pypdf`, `pdfplumber`, and `pypdfium2`, a full `application/pdf` Artifact is published and adopted, transitioning the Ingestion Request to `Accepted`.
- If one or more pages are confirmed lost, a full document is not adopted; instead, an ordered `Recovered Page Bundle` Artifact (`application/vnd.personal-platform.recovered-page-bundle+json`) is published alongside an immutable `Partial Recovery Report`.
- If independent validation cannot confirm output validity without confirmed page loss, `ValidationIncomplete` is recorded and no document is adopted.
- Every attempt appends an immutable `recovery-attempt-v1` record with sanitized, redacted evidence.

`GET /ingestion-requests/{id}/recovery-attempts` returns `{attempts,nextCursor}` with a bounded page of `recovery-attempt-v1` records for the Ingestion Request per [continuation](list-pagination.md). `GET /ingestion-requests/{id}/partial-recovery-report` returns `partial-recovery-report-v1` documenting recovered pages, missing pages, and diagnostic failure reasons.

Downstream Operation Runs (`POST /operation-runs`) reject a `Recovered Page Bundle` input with HTTP 400 `partial_output_not_accepted` unless the invocation explicitly accepts partial recovery outputs via `acceptPartial: true`. An accepting Worker resolves the ordered members and assembles a sandbox-validated PDF projection before invoking the selected PDF Adapter; it never passes the JSON bundle payload to a PDF parser.

`POST /artifacts/{id}/download-grants` accepts `{"representation":"original","maximumBytes":N}` and returns a one-use, one-minute Download Grant bound to the current Client Identity, Artifact, representation, and byte limit. The opaque token is returned but only its SHA-256 digest is stored.

`GET /downloads/{grantId}` requires both the active Owner session and `X-Download-Token`. A single explicit `Range: bytes=start-end` is supported and returns HTTP 206 with `Content-Range`; a whole representation returns HTTP 200 only when it fits the grant byte limit. Responses stream accepted content and never expose quarantine keys, storage keys, or host paths.

## Artifact deletion

`GET /artifacts/{id}` returns `artifact-v1` with its current disposition, monotonic `resourceVersion`, and derived `allowedActions`. An available representation also includes `contentDescriptor` with accepted `mediaType`, `sizeBytes`, and `sha256`, allowing channels to choose a bounded Download Grant before consuming it. Storage locators are never included; unavailable/deleted representations omit this descriptor.
`version_conflict` includes the current Artifact Read Model and its authorized actions so a client can reconcile before retrying.

`POST /artifacts/{id}/deletion-request` is the idempotent `RequestArtifactDeletion` Command. It accepts `{"reason":"...","expectedVersion":N}`, immediately changes an available Artifact to `Deletion Requested`, and returns `deletionRequestedAt` plus the default seven-day `purgeEligibleAt`. The Artifact is unavailable to new or existing Download Grants as soon as the request commits.

`POST /artifacts/{id}/restore` is the idempotent `RestoreArtifact` Command. It accepts a reason and `expectedVersion`, and returns the Artifact to `Available` only while the recovery window remains open. An expired recovery attempt returns HTTP 409 `restore_window_expired`.

`POST /artifacts/{id}/purge` is the separately authorized `PurgeArtifactNow` Command. It accepts a reason and `expectedVersion`, changes the Artifact to the permanent `Deleted` disposition, and reports whether its physical payload was purged. A stale expected version returns HTTP 409 `version_conflict` with no mutation. A shared payload remains present while any other non-deleted Artifact references its SHA-256. Normal background reconciliation uses the same purge boundary after the seven-day grace period.

## Workflows

`POST /workflow-definitions` is the idempotent `PublishWorkflowDefinition` Command. It accepts:

```json
{
  "displayName": "PDF to Markdown",
  "description": "Extract digital PDF and derive Markdown",
  "definition": {
    "name": "pdf-to-markdown",
    "inputs": { "sourcePdf": { "mediaType": "application/pdf" } },
    "steps": [
      {
        "id": "extract",
        "capability": "ExtractDigitalPdf",
        "inputs": { "inputArtifact": { "from": "workflow_input", "name": "sourcePdf" } }
      },
      {
        "id": "derive",
        "capability": "DeriveMarkdown",
        "inputs": {
          "inputArtifact": {
            "from": "step_output",
            "stepId": "extract",
            "outputName": "documentIr"
          }
        }
      }
    ],
    "outputs": {
      "finalMarkdown": { "fromStepId": "derive", "fromOutputName": "markdown" }
    }
  }
}
```

The engine statically validates the workflow before publishing:
- Cycles in the step dependency graph return HTTP 400 with `cyclic_workflow_graph`.
- Incompatible typed media contracts between connected steps return HTTP 400 with `incompatible_contract`.
- Outputs referencing missing steps or unavailable output ports return HTTP 400 with `unachievable_workflow_output`.

HTTP 201 returns a Command Receipt and the published `workflow-definition-v1`, including its immutable `revision` and `revisionId`.

`GET /workflow-definitions/{id}` is the `GetWorkflowDefinition` Query. It returns `workflow-definition-v1` for the specified workflow definition ID.

`POST /workflow-runs` is the idempotent `StartWorkflowRun` Command. It accepts:

```json
{
  "workflowDefinitionId": "<uuidv7>",
  "revision": 1,
  "inputs": {
    "sourcePdf": "<artifactId>"
  }
}
```

If `revision` is omitted, the current active revision is resolved once and pinned. The command pins that definition revision, the input Artifact IDs, an immutable snapshot of the effective authorization actions and their Grant/Policy IDs, any explicit step Profile Revision IDs, the canonical execution priority (`Normal` when omitted), and origin context, then initializes step instances. An explicit priority outside `Interactive`, `Normal`, or `Background` is rejected with HTTP 400 `invalid_workflow_policy`. Retrying a command after its resource commit but before its Command Receipt commit resolves the existing Workflow Definition revision or Workflow Run instead of creating another one. HTTP 202 returns `workflow-run-v1`.

`GET /workflow-runs/{id}` is the `GetWorkflowRun` Query. It returns `workflow-run-v1` with the run's current state (`Pending`, `Running`, `Held`, `Succeeded`, `Failed`, or `Cancelled`), step instances, step generation Artifact bindings, and the completed `outputManifest` once all outputs have succeeded.

Workflow steps can declare branching controls:
- `fanOut: { overInput: "portName" }`: expands an input Artifact Bundle (1–16 members) into indexed member instances (`stepId:position`), each executing the capability per member.
- `fanIn: { policy: "AllRequired" | "CollectSuccessful", successThreshold?: N }`: when declared on the same step as `fanOut`, aggregates that step's member results into an output Artifact Bundle. `CollectSuccessful` requires a positive integer threshold (1–16); threshold violation fails with `fan_in_threshold_not_met`.
- `checkpoint: boolean`: marks genuine checkpoint steps where workflow runs can be held.

### Step kinds

Every step declares exactly one `kind`. `Capability` is the default and behaves exactly
as before. A non-Capability step must not declare a `capability`, `profile`,
`runOverride`, `fanOut`, or `fanIn`; doing so returns HTTP 400 `unsupported_step_kind`.

- `kind: "Experiment"` with a pinned `experiment: { manifest }` takes one
  `inputArtifact` bound from a Workflow input or an upstream step and delegates the
  comparison to an independent Experiment. The manifest is a complete
  `experiment-manifest-v1` with exactly one input case and at least two Variants; the
  Artifact bound to the step input replaces that case's `inputArtifactId`. Supported
  evaluation targets are `OcrScannedPdf` and `ExtractDigitalPdf`. The step produces
  the `experiment` output of media type
  `application/vnd.ppp.experiment-reference+json`. The step owns no Trial and no
  Operation Run, and `experimentId` in the Read Model is the only Experiment reference
  it holds. A manifest that cannot make a comparison returns
  `invalid_experiment_manifest`.
- `kind: "ResultSelectionGate"` with `resultSelectionGate: { mediaType }` binds its
  `experiment` input to the `experiment` output of an `Experiment` step, and releases
  the Artifact of one pinned Result Selection as `selectedArtifact`. Every gate
  generation records the Experiment it is bound to, so the Read Model's `experimentId`
  and `selectionId` are the two identities a client needs. The declared `mediaType` must
  be one of the declared outputs of the delegated Experiment's evaluation target,
  otherwise HTTP 400 `invalid_result_selection_gate`. The `experiment` reference is not
  an Artifact, so a Workflow output may never publish it; doing so returns
  `unachievable_workflow_output`.

`GET /workflow-runs/{id}` reports the resulting step instance statuses, which add
`AwaitingApproval` and `AwaitingSelection` to the execution statuses, and exposes
`experimentId` and `selectionId` when a generation holds them. `statusReason.code` is
the precise wait reason: `disclosure_approval_pending`, `delegated_experiment_running`,
`result_selection_required`, or `result_selection_applied`.

An external Variant of a delegated Experiment never starts before a matching
Disclosure Approval. Its Trial is parked in `AwaitingApproval` with its Operation Run
and no Job or outbound request, the Experiment reports `AwaitingApproval`, and the
Workflow reports `disclosure_approval_pending`. Local Variants of the same Experiment
complete meanwhile. The parked Operation Run is resumed after
`POST /operation-runs/{id}/disclosure-approval`; it is never replaced by a new run.

`POST /workflow-runs/{id}/steps/{stepId}/selection` is the idempotent
`ApplyResultSelection` Command. It accepts `{"selectionId":"...","reason":"..."}`
where `reason` must be non-empty, and requires an authorized Owner session. The
selection must belong to the Experiment the gate is bound to (`result_selection_mismatch`),
must not already be pinned by the current gate generation (`result_selection_unchanged`),
and its Artifact must still be available and match the declared media type
(`result_selection_artifact_unavailable`). Success appends a new gate generation `G + 1`
that pins exactly that selection, cancels the previous consumer of the released
Artifact, marks affected transitive downstream steps `Stale`, clears any existing
Output Manifest, and resumes the run. Applying a selection to a step that is not a
Result Selection Gate returns `invalid_result_selection_gate`; applying to a running
step returns `step_already_running`; applying to a terminal run returns
`invalid_workflow_state`, because a completed Workflow Run is not reopened and
continuing under another selection requires a derived Workflow Run. The response adds
`appliedSelection` with the pinned `selectionId`, its `experimentId`, `variantId`,
`artifactId`, `targetPurpose`, `reason`, and the new `generation`.

The following workflow control commands require an `Idempotency-Key` and an authorized Owner session:
- `POST /workflow-runs/{id}/cancel` (or `/cancellation-requests`): idempotent `CancelWorkflowRun` Command. Transitions active runs to `Cancelled` and cancels running operations with `operation_cancelled`.
- `POST /workflow-runs/{id}/hold` (or `/hold-requests`): idempotent `HoldWorkflowRun` Command. Accepts optional `atStepId` and `reason`. Can only target declared checkpoint steps (`checkpoint: true`); non-checkpoints return HTTP 400 `invalid_checkpoint`. Transitions the run to `Held` with status reason `held_at_checkpoint`.
- `POST /workflow-runs/{id}/resume`: idempotent `ResumeWorkflowRun` Command. Clears the hold request, transitions `Held` runs to `Running`, and resumes downstream DAG execution. Invoking on non-held runs returns HTTP 409 `invalid_workflow_state`.
- `POST /workflow-runs/{id}/steps/{stepId}/rerun`: idempotent `RerunWorkflowStep` Command. Creates a new generation (`G + 1`) and a new Operation Run for the target step, marks only affected transitive downstream steps `Stale`, clears any existing output manifest, and resumes execution while preserving independent branches. Rerunning an already running step returns HTTP 409 `step_already_running`.
- `POST /workflow-runs/{id}/steps/{stepId}/restore`: idempotent `RestoreWorkflowStepResult` Command. Accepts optional `targetGeneration`. Restores outputs from a previous succeeded generation verified against the Result Cache, appends a new generation (`G + 1`) in `Succeeded` status without re-running the step, and marks transitive downstream steps `Stale` for re-execution.
- `POST /workflow-runs/{id}/steps/{stepId}/selection` (or `/selection-requests`): idempotent `ApplyResultSelection` Command on a `ResultSelectionGate` step. Accepts `selectionId` and a non-empty `reason`; appends a new gate generation pinning that selection and marks the previous consumer `Stale`. `GET /workflow-runs/{id}` exposes each step instance's `status`, `generation`, `boundInputs`, `outputs`, `experimentId`, `selectionId`, and `statusReason`, so a client can see which decision a continuation is running under.

Workflow Definition commands share the Platform Interface's 16 KiB JSON body ceiling. A definition must contain 1-16 workflow inputs, 1-16 steps, and 1-16 declared outputs; every currently supported capability has exactly one typed `inputArtifact` port. Explicit Profile Revision IDs must resolve to an active revision for that capability before a Workflow Run is created. The API reconciles active runs every five seconds in batches of at most 100; subsequent batches are picked up on later passes.

The API runs periodic reconciliation to resume uncompleted steps across server restarts without creating duplicate Operation Runs.

## Media Capabilities (MediaFetch & MediaNormalize)

The platform provides two modular, composable media capabilities for audio/video pipelines:

### MediaFetch (`MediaFetch`, `media-fetch-v1`)
- **Purpose**: Fetch, extract, and validate media from approved URL sources or pass through local media artifacts. An optional audio excerpt is returned as normalized audio ready for transcription.
- **Inputs**: Artifact of type `application/vnd.personal-platform.media-source-url+json` or `application/json` containing `{"url": "...", "headers": {...}, "cookies": "..."}`, or direct local media artifact. A URL descriptor may include `"audioRange": {"startSeconds": 900, "endSeconds": 1500}`. Times are nonnegative whole seconds in source time, with the end after the start and within the source duration. An invalid range fails with `media_validation_failed`.
- **Transcript-first processing**: A descriptor with `preferTranscript: true` looks up usable source captions before downloading the media. It supports extractor-provided manual or automatic captions and direct VTT, SRT, and plain-text transcript URLs. A requested range selects overlapping timed captions. The `media` port yields a text Artifact and `sourceTranscript` preview when found. Otherwise it yields audio normalized locally to 16 kHz mono PCM WAV, with `transcriptStatus` distinguishing absent text from a lookup failure. The Web link flow then asks the Owner to select the local or a specific cloud transcription model. Existing cloud disclosure approval is required before the prepared audio is sent.
- **Outputs**:
  - Primary port `media`: concrete media type (e.g. `video/mp4`, `audio/mpeg`, `audio/wav`, `application/vnd.personal-platform.media`).
  - Raw evidence: `application/vnd.personal-platform.media-fetch-evidence+json` containing sanitized `sourceUrl` (no query params or credentials), digest, size, title, and output duration. Excerpt results and raw evidence include the requested `audioRange`.
- **Security**: SSRF protection via Fetch Broker (DNS re-resolution, address blocklist, pinned connections, and total egress-byte/time budgets; cross-host redirects must open a newly validated broker connection). Zero secrets in `argv`: temporary `0600` config/cookie files cleaned up immediately in `finally`. Excerpt processing prefers the audio stream and runs FFmpeg on the acquired local file under the normalization sandbox's network denial.
- **Adapter**: `media-fetch` (`media-fetch-adapter-v1`, `yt-dlp==2025.04.30-1`). With the optional `compose.youtube.yaml` overlay, supported HTTPS YouTube video URLs use a dedicated `yt-dlp==2026.11.23` runtime with `yt-dlp-ejs==0.8.0`. The overlay bind-mounts the owner-authorized, worker-readable Netscape session file from `MATN_YOUTUBE_SESSION_HOST_FILE`. Keep the file outside the repository, restrict access to the worker and operator, and scope its cookies to YouTube. Refresh the file when the session expires. Requests that supply their own credentials retain the existing behavior.

### MediaNormalize (`MediaNormalize`, `media-normalize-v1`)
- **Purpose**: Convert any input audio/video artifact into the platform's canonical standard audio specification: `audio/wav` mono (1 channel), 16000 Hz sample rate, 16-bit signed PCM little-endian (`pcm_s16le`).
- **Inputs**: Artifact of type `application/vnd.personal-platform.media` or compatible `video/*`, `audio/*`, or `application/octet-stream`.
- **Outputs**:
  - Primary port `audio`: `audio/wav` with validated 44-byte RIFF header, 1 channel, 16000 Hz, 16-bit PCM.
  - Raw evidence: `application/vnd.personal-platform.media-normalize-evidence+json` containing input format, duration, audio specifications, SHA-256, and timestamp.
- **Security**: Strict network denial (`deny_network()` seccomp sandbox). Sandboxed with resource limits (timeout, memory, storage). Cooperative cancellation forwards SIGTERM and prevents partial artifact publication.
- **Adapter**: `media-normalize` (`media-normalize-adapter-v1`, `ffmpeg==7:7.1.5-0+deb13u1`).

### Transcribe (`Transcribe`, `transcribe-v1`)
- `POST /operation-runs` optionally accepts `transcription: {mode: "local" | "cloud", modelId?: string}`. Omitting the object selects the local large-v3 default. Cloud without `modelId` selects MAI Transcribe 2; explicit supported IDs are honored. Cloud rejects local profiles and a simultaneous Run Override. Local rejects a cloud model. No automatic fallback.
- The six Owner-selected cloud choices are defined in `src/execution/cloud-transcribe-models.ts`; five use OpenRouter and Soniox async v5 uses Soniox directly. The authenticated `GET /transcription-models` returns names, tags and operational notes.
- Cloud creates a Strict Mode audio Disclosure Plan and no Job until explicit approval of the payload hash/size, destination, model and conservative cost estimate. The 2 USD estimate is **not an enforced billing cap**. Maximum input is 32 MiB normalized mono/16 kHz/PCM16 WAV. Keys are Worker-only; no key means explicit failure. Unknown submit outcomes are durable and never automatically resubmitted; no model failover. Cloud cannot become a local Platform/Owner Default through this change.
- Cloud retains the strict transcript and unchanged scoring normalization. `profile: "Cloud"` has `computeType`, `vad`, `beamSize` null. Canonical utterance segments are empty with an explicit unavailable warning; provider-native tokens/segments remain in Raw Evidence and are never fabricated into reference utterances. `result.cloud` contains channel, actual USD cost and actual USD/audio-hour, each cost null when unavailable; original receipts and input hash are retained in Raw Evidence. Client resources do not claim cloud server CPU/RSS.
- Soniox submission IDs are durably recorded, results retained before deleting only owned terminal remote jobs/files. Cleanup failures remain recorded for reconciliation; ambiguous remote creation/processing retains IDs and requires investigation rather than a duplicate paid request.
- **Purpose**: Transcribe Arabic and mixed speech audio using the approved local large-v3 model or an explicitly selected cloud model.
- **Inputs**: Artifact of type `audio/wav` (mono, 16000 Hz, 16-bit PCM `pcm_s16le`, produced by `MediaNormalize`).
- **Outputs**:
  - Primary port `transcript`: Strict Transcript preserved verbatim (`text/plain; charset=utf-8`).
  - Additional port `scoringView`: Normalized Scoring View with Arabic diacritics/tatweel/alef variants/taa marbuta/alef maksura normalized, English lowercased, and punctuation removed (`text/plain; charset=utf-8`).
  - Raw evidence: `application/vnd.personal-platform.transcribe-evidence+json` containing adapter revision, runtime package and versions, model name and revision, VAD config, beam size, detected language and probability, duration, segment count, SHA-256 digests, and sandbox network status (`Denied`).
- **Local runtime**: one `Quality` profile uses Whisper large-v3, `int8_float32`, beam 10 and Silero VAD, in `heavy.cpu` with concurrency 1. The model revision and file hashes are pinned in `src/execution/adapters/whisper-runtime-manifest.json`.
- **Execution Fingerprint & Capability Snapshot**: pins the effective model/revision/compute/VAD settings, runtime packages and PyAV decoder. The Worker advertises `faster-whisper-large-v3` / `faster-whisper-large-v3-adapter-v1`, `whisper-model-large-v3`, `faster-whisper-compute-type=int8_float32` and `silero-vad`.
- **Security & Reliability**: strict seccomp network denial, offline execution, fail-closed missing assets/probes, cooperative cancellation and memory/CPU limits.

### Local timestamp validation

Raw Evidence adds `timing`: `policy=bounded-token-timestamps-v1`, `pcmFrames`,
`sampleRate`, `pcmDurationSeconds`, `decoderDurationSeconds`, `decoderSegments`,
nullable `alignmentSegments`, and `corrections[]` (`segmentId`, `decoderEnd`,
`boundedEnd`). The input PCM frame duration is authoritative. A finite positive EOF
end overrun of at most 20 ms may be bounded during representation; larger overruns
require a second acoustic word-alignment decode with identical per-segment text and
segment count. Large or corrupt output that remains invalid is rejected. Worker
validation still requires ordered positive intervals within duration + 1 ms.
Warnings expose `timestamp_quantization_bounded`, `timestamp_alignment_recomputed`,
or `timestamp_alignment_unusable`. No text, case or failed Trial is removed.
T34 timing errors retain `null` for unequal segment counts. The readiness evidence
records that reason and both counts. Successful execution does not approve quality,
calibrate critical slices, or authorize a Default change (#95).

## Collection & Vector Retrieval

The platform provides an immutable revision and membership model for organizing document revisions into searchable collections with physical vector indexes backed by Qdrant.

### Artifacts

- **Chunk Set Artifact** (`chunk-set-v1`, `application/vnd.personal-platform.chunk-set+json`):
  - Deterministically generated from Document IR (`document-ir-elements-v1`).
  - Contains ordered chunks with `pageIndex`, `pageLabel`, and `regionIds`.
- **Embedding Set Artifact** (`embedding-set-v1`, `application/vnd.personal-platform.embedding-set+json`):
  - Contains 384-dimensional normalized vectors generated with `intfloat/multilingual-e5-small`.
  - Pinned to the platform embedding space (`passage: ` prefix).
  - The Embedding Space identity includes SHA-256 hashes of the six pinned model and tokenizer files. The E5 adapter verifies those files for each embedding invocation and rejects inputs above the 512-token model window.

### Commands & Queries

#### 1. Create Collection
- **HTTP**: `POST /collections`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"name": "...", "description": "..."}`
- **Response**: HTTP 201 with `CollectionView` (`schemaVersion: "collection-v1"`, `currentRevision: 0`, `resourceVersion: 0`, `memberships: []`). `allowedActions` reflects the collection state and the authorized Client Identity.

#### 2. Get Collection
- **HTTP**: `GET /collections/:id`
- **Headers**: `Authorization: Bearer <session token>`
- **Response**: HTTP 200 with `CollectionView`.
- `GET /collections` uses the same `GetCollection` authorization and returns `{ "collections": [{ "id", "name", "currentRevision" }] }`.

#### 3. Add Document to Collection
- **HTTP**: `POST /collections/:id/memberships`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"documentRevisionId": "<uuidv7>", "expectedRevision": <number>, "embeddingSpace": {...}, "lexicalSpace": {...}}` (`expectedRevision` is required; spaces are optional).
- **Behavior**:
  - Validates `documentRevisionId` is an available Document IR or nonempty UTF-8 plain-text artifact. Plain-text results keep the original Artifact ID and have no page references.
  - Enforces `expectedRevision` optimistic locking (`version_conflict` on mismatch).
  - Validates exact embedding space identity (`embedding_space_mismatch` on mismatch).
  - Runs deterministic chunking to produce `chunk-set-v1` artifact.
  - Validates exact lexical space identity if supplied (`lexical_space_mismatch` / HTTP 422 on mismatch).
  - Generates passage embeddings to produce `embedding-set-v1` artifact.
  - Stages the next immutable revision and membership while the current revision remains visible.
  - Builds the physical Qdrant index generation and verifies point counts.
  - Publishes the new collection revision and active index binding in one PostgreSQL transaction after successful CAS; a failed build removes the unpublished revision so the original `expectedRevision` remains usable.
- **Response**: HTTP 201 with `{ "collection": CollectionView, "membership": CollectionMembershipRecord, "commandReceipt": CommandReceipt }`.

#### 4. Rebuild Collection Index
- **HTTP**: `POST /collections/:id/rebuild-index`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"expectedRevision": <number>, "embeddingSpace": {...}, "lexicalSpace": {...}}` (`expectedRevision` is required; spaces are optional).
- **Behavior**:
  - Validates `expectedRevision` against current collection revision.
  - Validates exact embedding space identity.
  - Validates exact lexical space identity if supplied (`lexical_space_mismatch` / HTTP 422 on mismatch).
  - Generates new generation number in Qdrant and populates points for all current revision memberships.
  - Atomically switches active index binding with CAS without downtime.
- **Response**: HTTP 202 with `{ "indexGeneration": IndexGenerationRecord, "commandReceipt": CommandReceipt }`.

#### 5. Search Collection
- **HTTP**: `POST /collections/:id/search`
- **Headers**: `Authorization: Bearer <session token>`
- **Body**: `{"query": "...", "limit": 10, "profile": "Fast" | "Balanced" | "Quality", "mode": "vector" | "lexical" | "hybrid", "enableRerank": boolean, "embeddingSpace": {...}, "lexicalSpace": {...}}` (`query` is required; all other options are optional).
- **Behavior**:
  - Validates collection and active index binding (`no_active_index` if none exists).
  - Validates exact embedding space identity if supplied (`embedding_space_mismatch` / HTTP 422 on mismatch).
  - Validates exact lexical space identity if supplied (`lexical_space_mismatch` / HTTP 422 on mismatch).
  - Resolves Retrieval Profile:
    - `Fast`: vector mode, rerank disabled.
    - `Balanced` (Platform Default): hybrid mode followed by multilingual MiniLM L6 and independent v6 ordering. Profile `retrieval-balanced-minilm-l6-v6-v1`, ID `01990000-0000-7000-8000-0000000000f6`.
    - `Quality`: hybrid mode followed by native BGE FP32. Profile `retrieval-quality-bge-fp32-v3`, ID `01990000-0000-7000-8000-0000000000f7`.
    - No separate `QualityBGE` or `QualityMiniLM` selection exists. Retired names return HTTP 400; old traces keep their original IDs/revisions.
  - Callers may override profile defaults with explicit `mode` and `enableRerank`.
  - Optional `minimumVectorScore` is an explicit per-search relevance decision:
    a finite cosine score in `[-1, 1]`, supported only with a vector stage.
    After fusion and before reranking, candidates without a finite raw vector
    score at or above this threshold are excluded. Lexical, RRF and rerank scores
    cannot bypass the threshold. An empty accepted set returns HTTP 200 with
    `hits: []`. Rerank failure preserves the filtered set. Omitting the option
    retains existing Profile behavior; no new threshold or Default is implied.
    Threshold calibration uses only non-holdout evidence and must measure both
    rejection of unanswerable questions and preservation of relevant results.
  - Multi-stage retrieval:
    - Dense vector search via Qdrant using the pinned `query: ` prefix.
    - Lexical search via BM25 over the collection's chunk sets using Arabic normalization (diacritics, Alef variants, Yaa, Taa Marbuta, Tatweel) and unicode word tokenization.
    - Deterministic Reciprocal Rank Fusion (RRF, $k=60$) combining vector and lexical rankings, with stable tie-breaking by `chunkId` ascending. Raw stage scores are preserved for observability but are not mathematically comparable.
    - One Profile-selected reranker (MiniLM L6 or BGE FP32) on the top 20 candidates only (`candidates.slice(0, 20)`). `enableRerank:false` explicitly bypasses that model. Candidates ranked 21+ preserve their pre-rerank fusion order.
    - Safe rerank fallback: if reranking fails, retrieval returns pre-rerank fusion ranking without failing, reporting the error in `warnings` and omitting fake rerank scores.
      Both profiles preserve upstream order on failure; neither selects another model silently.
      Any warning invalidates a claim of successful BGE execution. The BGE adapter
      verifies the pinned revision and every model/tokenizer file hash, uses
      local-only FP32 CPU inference with configurable threads (default four) and a 512-token pair limit,
      and reports raw logits with child CPU, peak RSS and sampled scratch usage.
      Full hash verification and model loading are included in the first cold
      request of each resident process; warm calls report per-call CPU deltas.
      BGE requests default to a 120-second deadline including queued waiting.
      Idle/capacity eviction or failure requires verified loading again. Owner
      model acceptance does not approve numeric resource thresholds or transfer
      historical resource-policy bindings to the new measurement protocol.
  - Returns `RetrievalHit[]` with provenance (`collectionId`, `collectionRevision`, `membershipId`, `documentRevisionId`, `chunkId`, `text`, `pageIndex`, `pageLabel`, `regionIds`, `score`, `rank`) and per-stage observability (`stages`: `vector`, `lexical`, `fusion`, `rerank`).
  - Records an immutable redacted trace in `collections.retrieval_traces` including `timings`, candidate text and stage scores (without dense vector floats), `lexical_space_id`, `profile_id`, `profile_revision`, `mode`, and any `warnings`.
    For an explicit threshold, nullable `relevance_policy` records revision
    `vector-cosine-threshold-v1`, `minimumVectorScore`, `candidateCount` and
    `acceptedCount`. Rejected candidates remain observable in `candidates`.
    Historical and ordinary searches retain null rather than an invented policy.
- **Response**: HTTP 200 with `{ "hits": RetrievalHit[], "traceId": "<uuidv7>", "answerSupport": { "revision": "retrieval-answer-support-v1", "status": "Unverified", "reason": "No answer-verification Capability executed" }, "warnings"?: string[] }`.
  - `answerSupport` is mandatory for new successful Collection searches, including
    empty results, explicit cosine overrides and rerank fallback. Scores, rank,
    hit count and warnings never establish `Answered` or `NoAnswer`. A caller
    responsible for answering must check whether the supplied passages support
    its answer; retrieval makes no claim about that caller's reliability.
  - The identical object is persisted in `answer_support` on the Retrieval Trace.
    Historical rows remain NULL (no recorded contract), without backfilling an
    inferred decision. The Web proxy forwards the complete response. Hermes and
    Telegram currently expose no Collection search operation; their existing
    operations acquire no answer-verification capability through this change.
  - `Quality` keeps native FP32 ranking and all #97 runtime controls. No v5
    entity/type/score deletion or protected-top1 projection is activated.
    `Balanced` keeps its independent multilingual L6/v6 ordering policy.
    Candidate preservation is bounded by upstream retrieval and the explicit
    requested `limit`; it does not guarantee that every answer in a Collection
    was retrieved. Explicit `minimumVectorScore` remains a caller override.
  - Contract revision does not change T35's required false-positive measurement,
    applicability or acceptance bounds, publish a baseline or approve a policy.
    Returned passages for a golden no-answer case still count as false positives.

#### 6. Remove Document from Collection
- **HTTP**: `DELETE /collections/:id/memberships/:membershipId`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Query or Body**: `{"expectedRevision": <number>}` (required; query param `?expectedRevision=<number>` also supported).
- **Behavior**:
  - Validates `expectedRevision` against current collection revision (HTTP 409 `version_conflict` on mismatch).
  - Verifies membership exists in current revision (HTTP 404 `membership_not_found` if not found).
  - Atomically creates next collection revision omitting the document membership.
  - Immediately evicts associated chunk sets from the in-memory chunk cache.
  - Records a reconciliation operation in `collections.reconciliation_operations` with status `Pending`.
  - Attempts immediate physical deletion of points matching `membershipId` across all collection generations in Qdrant (targeting `membershipId` rather than `documentRevisionId` to ensure safe preservation if the document is subsequently re-added).
  - If immediate physical deletion succeeds, marks the reconciliation operation `Completed`; otherwise remains `Pending`/`Failed` for reconciliation.
  - Read model reflects updated `currentRevision`, `syncStatus: "Lagging"` (if index was not yet rebuilt for the new revision), `lag: 1`, and updated reconciliation summary.
- **Response**: HTTP 200 with `{ "collection": CollectionView, "membership": CollectionMembershipRecord, "commandReceipt": CommandReceipt }`.

#### 7. Reconcile Collection Index
- **HTTP**: `POST /collections/:id/reconcile`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Behavior**:
  - Idempotently retries physical point deletion across all collection generations in Qdrant for any `Pending` or `Failed` reconciliation operations, filtering by `membershipId` for membership removals and `documentRevisionId` for whole-artifact deletions.
  - Updates attempt counts, the actual matched point deletion counts, and error details in `collections.reconciliation_operations`.
  - An Artifact deletion request records a reconciliation operation for every Collection that has contained the Document Revision. Physical pruning waits until the Artifact reaches permanent `Deleted` disposition after its restore window; a restored Artifact is not pruned by a pending operation.
  - Summarizes results and updates `lastReconciledAt` upon completion.
- **Response**: HTTP 200 with `{ "reconciliation": { "reconciledCount": number, "errorsCount": number, "operations": ReconciliationOperationRecord[] }, "commandReceipt": CommandReceipt }`.

### Read Model: CollectionView
- `syncStatus`: `"Current" | "Lagging" | "Building" | "NoIndex"`
- `lag`: Non-negative integer difference between `currentRevision` and the active index generation's `collectionRevisionNumber`.
- `indexedRevision`: Collection revision number bound to the active index generation.
- `reconciliation`: `{ pendingOperations: number, failedOperations: number, lastReconciledAt?: string }`.
- `requireCurrent` option in search: When `requireCurrent: true`, searches on collections with `syncStatus !== "Current"` (building, lag > 0, or pending reconciliations) fail immediately with HTTP 409 `index_not_current`.
- Immediate blocking guarantee: Vector, lexical, and hybrid search stages immediately exclude removed memberships and artifacts whose disposition is not `Available` (`Deletion Requested` or `Deleted`), even if points remain in Qdrant.

## Reproducible Local Experiments (T27)

### Endpoints

#### 1. Create Experiment
- **HTTP**: `POST /experiments`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `ExperimentManifest` (`schemaVersion: "experiment-manifest-v1"`, `name`, `evaluationTarget`, `catalogSnapshotId`, `seed`, `repetitionCount`, `inputSet`, `variants`, `evaluationContract`, `selectionPolicy`, `resourceProtocol`, `budget`, `reusePolicy`).
- **Body limit**: 256 KiB of JSON, including full pinned Corpus references and segments.
- **Behavior**:
  - Validates manifest schema and structure.
  - Enforces `selectionPolicy.noImplicitOverallScore: true` (prohibiting synthetic scalar scores).
  - Enforces `resourceProtocol.concurrencyLimit: 1` for local runs to prevent benchmark interference.
  - Computes canonical SHA-256 `manifestFingerprint`.
  - Generates balanced Latin-square schedule slots for all $(\text{Input Case}, \text{Variant}, \text{Repetition})$ combinations.
  - Persists experiment with status `Planned` and trials with status `Pending`.
- **Response**: HTTP 201 with `ExperimentView & { commandReceipt: CommandReceipt }`.
- **Oversized request**: HTTP 413 with `error.code: "payload_too_large"`; no Experiment is created.

#### 2. Get Experiment
- **HTTP**: `GET /experiments/:id`
- **Headers**: `Authorization: Bearer <session token>`
- **Behavior**:
  - Returns current view of the experiment, all trials, coverage report, slice summaries, and Pareto front.
- **Response**: HTTP 200 with `ExperimentView`.

#### 3. Start Experiment
- **HTTP**: `POST /experiments/:id/start`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Behavior**:
  - Transitions experiment to `Running`.
  - Uses the manifest's pinned Catalog Snapshot ID for every Variant's Provider Revision.
  - Atomically reserves the local runner only when no experiment or execution job is running. Worker admission admits only that experiment's jobs until it ends; a conflicting start returns `experiment_busy`.
  - Executes trials strictly sequentially according to `scheduleSlot` (`concurrencyLimit: 1`).
  - Dispatches each trial as an `OperationRun` with the variant's pinned Provider Revision. Per-Variant settings overrides are rejected for local OCR. Technical retries (job attempts) remain inside the operation run without spawning extra trials.
  - A Variant whose Provider Revision requires an external disclosure is never started before a matching Disclosure Approval. Its Operation Run is parked in `AwaitingApproval`, the Trial is recorded as `AwaitingApproval` with its `operationRunId` and no outcome, and the schedule continues so local Variants can complete. The Experiment then reports status `AwaitingApproval` rather than `Completed`; starting it again resumes the parked Trial on the same Operation Run instead of requesting a new one. A Trial parked this way is counted as neither executed, succeeded, nor failed in coverage. Cancelling the Experiment closes the parked Operation Run without creating a Job.
  - Extracts three separate outcomes: `ExecutionOutcome`, `EvaluationOutcome` (with explicit nulls for missing values), and `EligibilityOutcome`.
  - Calculates coverage report, two-stage slice summaries, and Pareto front.
  - Transitions experiment to `Completed` (or `Failed` / `Cancelled` / `AwaitingApproval`).
- **Response**: HTTP 200 with `ExperimentView & { commandReceipt: CommandReceipt }`.

#### 4. Cancel Experiment
- **HTTP**: `POST /experiments/:id/cancel`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"reason": "..."}` (optional).
- **Behavior**:
  - Transitions running experiment to `Cancelled`.
  - Marks remaining pending trials as `Cancelled`.
- **Response**: HTTP 200 with `ExperimentView & { commandReceipt: CommandReceipt }`.

#### 5. Create Result Selection
- **HTTP**: `POST /experiments/:id/selections`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"variantId": "...", "artifactId": "...", "targetPurpose": "...", "reason": "...", "trialId"?: "...", "caseId"?: "...", "notes"?: "..."}` (`reason`, `variantId`, `artifactId`, `targetPurpose` required).
- **Behavior**:
  - Validates that `reason` is non-empty and non-whitespace.
  - Validates that `variantId` belongs to the experiment.
  - Requires `artifactId` to be an output of a successful Trial for the selected variant, and checks supplied trial/case IDs against that Trial. The response records the matched IDs.
  - **Eligibility enforcement**: Only Trials with `eligibilityOutcome.status === "Eligible"` can be selected. Attempting to select a Trial that did not pass all eligibility gates returns HTTP 422 with error code `trial_not_eligible`.
  - Records a contextual `ResultSelectionRecord` with an `authority` object populated from the authenticated Owner Session (not from client request body).
  - The `authority` contains: `clientIdentityId` (from the authorized session), optional `clientDisplayName`, and optional `authorizationGrantId`.
  - Actor and authority derive from the authenticated Client Identity acting within an Owner Session (these are never accepted as client claims); targetPurpose is the caller's explicit selection intent.
  - Guarantees zero mutation to platform or catalog defaults.
- **Response**: HTTP 201 with `ResultSelectionRecord & { commandReceipt: CommandReceipt }`.

#### 6. List Result Selections
- **HTTP**: `GET /experiments/:id/selections`
- **Headers**: `Authorization: Bearer <session token>`
- **Behavior**:
  - Returns a bounded page of recorded Result Selections using [continuation](list-pagination.md).
- **Response**: HTTP 200 with `{ "selections": ResultSelectionRecord[], "nextCursor": string | null }`.

### Web Review Page

#### Experiment Review (`/` and `/experiment-review`)
- **Purpose**: Side-by-side comparison of up to 3 Experiment Trial results. The home page can ingest a PDF, pin the current local Surya and Paddle revisions from the Catalog, create an Experiment, and follow it by ID. The new comparison records execution time and leaves content judgment to the Owner. The working URL contains the Experiment ID, and the browser remembers its last opened ID. Output downloads use one-use Download Grants and verify size and SHA-256.
- **Display**: For one selected input case, up to three variant results show the authorized Document IR Artifact in page reading order. Table Elements render their declared `table.rows` and `table.columns` as cells, placing continued rows by `rowRegionIds` on their pages, with horizontal scrolling inside a narrow card; other Elements render their text runs for each region. Document IR v1 uses string cells; v2 uses explicit Text/Blank cells, which the preview preserves as text or an empty cell at the same grid position. Neither historical version declares cell spans, so the UI does not infer merged cells for them. V3 renders declared row/column spans, displays page/Region continuation and explicit relations, and obtains image bytes using authorized Download Grants. Results without tables state that explicitly. An inline transcript remains a text preview. Each card retains per-Trial metrics, resources, recorded cost metrics (or an explicit unavailable state), and warnings. A page selector makes later variants reviewable. Pareto front and ranked objectives remain aggregate views — **without any hidden overall score**.
- **Blinding**: Enabled by default. Hides variant names and roles, showing only "نتيجة أ", "نتيجة ب", "نتيجة ج". Togglable independently.
- **Randomization**: Enabled by default. Shuffles the display order of variants. Togglable independently.
- **Appearance**: Font and theme settings are independent of blinding/randomization and sit beside a read-only view of current Strict Mode and scoped Easy Mode grants. The light theme is the initial display. The optional Thmanyah choice uses only a locally installed font after detection, with a system-font fallback; the font file is never served by the platform.
- **Eligibility enforcement**: Ineligible Trials are visually dimmed and cannot be selected in the UI or receive best-value highlighting. A successful but ineligible Trial still shows its approved output, recorded metrics/resources and failed-gate reasons.
- **Selection**: Only eligible succeeded Trials can be selected. Requires mandatory reason and purpose. Notes are optional.
- **Missing data**: Shown clearly per metric with count of missing values.
- **Four separate steps**: the page presents the journey as four distinct, numbered steps so a security decision is never mixed with a quality judgement or a continuation decision.
  1. **موافقة Disclosure** — lists the Trials of the loaded comparison that are parked on a matching Disclosure Approval, shows each recorded plan's destination, region, model, API version, worst-case price, and nonce, and approves one through `POST /operation-runs/{id}/disclosure-approval` with `confirmed`, the plan `nonce`, and `expectedVersion`. The approval controls appear when a Trial is waiting for a decision.
  2. **النتائج** — the review checklist, the three-column comparison, and the Pareto front with ranked objectives.
  3. **الاختيار** — the Result Selection form, the recorded selections, and the separately authorized Promotion Proposal flow.
  4. **متابعة Workflow** — accepts a Workflow Run ID, reads the Workflow Definition to find its `ResultSelectionGate` step, shows the gate's status, wait reason, generation, pinned `selectionId`, and released Artifact along with any `Stale` consumers, and applies a new Result Selection through `POST /workflow-runs/{id}/steps/{stepId}/selection`. Only selections of the Experiment the gate is bound to are offered.

### Read Models

#### ExperimentView
- `schemaVersion`: `"experiment-v1"`
- `id`: Unique UUIDv7 identifier.
- `status`: `"Planned" | "Running" | "Completed" | "Failed" | "Cancelled"`
- `manifest`: Canonical `ExperimentManifest`.
- `manifestFingerprint`: SHA-256 hex digest of the canonicalized manifest.
- `coverage`: `CoverageReport` detailing planned, executed, succeeded, failed, and missing metric counts by variant, case, and slice.
- `sliceSummaries`: Array of `SliceSummary` objects containing distribution statistics (`mean`, `median`, `p50`, `p95`, `min`, `max`) per metric for each slice dimension/value. Repetitions are aggregated within cases prior to slice aggregation.
- `paretoFront`: Array of non-dominated variants based on declared `rankedObjectives`.
- `trials`: Array of `ExperimentTrialView` records.
- `selections`: Array of `ResultSelectionRecord` selections.

#### ResultSelectionRecord
- `id`: UUIDv7 identifier.
- `experimentId`: Reference to the experiment.
- `trialId`: Reference to the matched trial (set by server).
- `variantId`: Selected variant identifier.
- `caseId`: Matched case identifier (set by server).
- `artifactId`: Artifact from a succeeded trial output.
- `targetPurpose`: Contextual purpose of the selection.
- `selectedBy`: Client identity ID (from authenticated session).
- `authority`: `{ clientIdentityId, clientDisplayName?, authorizationGrantId? }` — populated from the authenticated Owner Session, never from client claims.
- `reason`: Mandatory justification for the selection.
- `notes`: Optional additional notes.
- `createdAt`: ISO 8601 timestamp.


## Transcribe Experiments

`Transcribe` remains a supported Experiment `evaluationTarget`. A new model
comparison supplies fresh audio Artifacts and references through the ordinary
`/experiments` interface, with the current model and candidate using the same
inputs. There is no built-in fixed ASR corpus, slice policy or named-baseline
binding. Transcripts retain their strict output and existing scoring normalization.

## Retrieval Acceptance Corpus (T35)

T35 adds a retrieval evaluation contract over the existing Collection search interface;
it adds no HTTP endpoint and does not make search an Execution Capability.

### `RetrievalCorpusRevision` (`retrieval-corpus-revision-v1`)

- `corpusId`, `revision`, and `fingerprint` pin the immutable declaration.
- `collectionId` and `collectionRevision` pin the logical search population.
- `documents[]` pins `documentRevisionId`, `membershipId`, content SHA-256, media type,
  source, licence, sensitivity, and the authored Document IR fixture bytes. The six
  fixtures yield one deterministic UUID chunk each. After ordinary JSON ingestion and
  Collection membership creation, `bindRetrievalAcceptanceCorpus` verifies fixture
  digests and binds the generated IDs into a separate immutable materialized revision
  pinned to Collection Revision 6. The exported `retrieval-v1` declaration remains immutable.
- `questions[]` pins `questionId`, `questionRevision`, language, slices, `holdout`,
  `noAnswer`, graded `{documentRevisionId, chunkId, relevance}` judgments, and acceptable
  answer strings. The exported revision contains exactly 20 questions across Arabic,
  English, and CrossLingual slices and both answerability classes; exactly four questions
  are holdouts. No-answer questions declare empty judgment and answer sets.

### `RetrievalAcceptanceManifest` (`retrieval-acceptance-manifest-v1`)

The fingerprinted manifest pins the Corpus and Collection revisions, the complete exact Embedding
Space, `k`, repetition count, environment, and `retrieval-fixed-resource-v1` protocol
(`warm`, `warmupRunsPerVariant: 1`, `concurrencyLimit: 1`). Optional
`relevancePolicy: {revision: "vector-cosine-threshold-v1", minimumVectorScore}` is
included in the manifest fingerprint and forwarded to both search variants. Returned
hits must prove finite raw vector scores at or above the pinned threshold; an ignored
threshold fails evaluation. Such an explicit override is not a Platform Default
calibration baseline, and its measurement profile pin includes the policy.
Repetition count defaults to
three measured repetitions and must be at least two. It contains exactly the comparable variants:

- `no-rerank`: `retrieval-balanced-v2`, rerank false; and
- `mmarco-top-20`: `retrieval-quality-v2`, rerank true, `rerankTopN: 20`, and the exact
  T25 mMARCO model ID and revision.

`runRetrievalAcceptanceBenchmark` first obtains the Collection read model, requires its
pinned revision, active current generation, zero lag and no pending or failed reconciliation.
It verifies all pinned memberships, available Document Revision digests, active index
space and point count. It performs one unmeasured non-holdout warm-up search per variant,
then invokes ordinary Collection search with `requireCurrent: true` for every measured
cell. Search warnings invalidate the comparison, including mMARCO fallback. It checks
Document Revision availability again after measurement.

Each `RetrievalBenchmarkRun` carries the question/variant/repetition cell, wall latency,
CPU/memory/temporary-storage observations, Embedding Space and Collection Revision,
ordinary `RetrievalHit[]`, optional answer, and gate evidence for current reindex state and
deleted Document Revisions.

### `RetrievalAcceptanceReport` (`retrieval-acceptance-report-v1`)

Evaluation rejects incomplete or duplicate cells, mixed Embedding Spaces, stale Collection
Revisions, unverified/current-index failures, deleted-content leakage, and hits whose
collection, membership, Document Revision, or chunk namespace does not match the Corpus.

For each variant, the report keeps these independent objects:

- `quality`: `recallAtK`, `mrr`, `ndcgAtK`, `acceptableAnswerRate`;
- `noAnswer`: `questionCount`, `falsePositiveRate`;
- `latency`: `p50Milliseconds`, `p95Milliseconds`; and
- `resources`: p50/p95 distributions for CPU milliseconds, peak memory bytes, and
  temporary storage bytes.

`calibration.thresholdEligibleQuestionIds` and `calibration.variants` exclude holdouts,
while `measuredHoldoutQuestionIds` proves they were still evaluated. Promotion value
comparisons consume only `calibration.variants`. The contract declares no
numeric threshold. A promotion check is eligible only with an explicit Owner action,
quality and resource gates calibrated against the exact report fingerprint, and at least
one demonstrated retrieval-quality improvement over the no-rerank baseline. It never
changes a Provider, Profile, Owner, or Platform Default itself.

## Security Acceptance Corpus (T36)

T36 adds an isolated security-evaluation contract over existing public module seams. It
adds no HTTP endpoint, persistence table, alternate adapter, or benchmark-only security
implementation. The Owner-facing full command is `npm run security:corpus`: it executes
canonical Contract and Docker Acceptance proofs and emits only the redacted report.
`npm run test:security-corpus` is the fast contract/regression lane.

### `SecurityCorpusRevision` (`security-corpus-revision-v1`)

- `corpusId: "security-acceptance"`, `revision: "security-v1"`, and `fingerprint` pin the
  immutable 24-case declaration.
- `executionPolicy` fixes per-case isolation, serial execution (`concurrencyLimit: 1`),
  forbids hostile-payload, secret and raw-log persistence, and forbids flaky quarantine.
- Every case pins `caseId`, `caseRevision`, gate, risk tags, critical risks, accepted
  fail-closed outcome codes and required safety assertions. Every critical risk has at
  least two independent declared cases.
- Every case is `GeneratedEphemeral`, has Security Corpus role, and forbids disclosure.
  Archive cases currently require rejection as unsupported media; accepting archives in a
  later revision requires bounded decompression behavior and new adversarial fixtures.

### Proof-backed execution

`runSecurityAcceptanceCorpus` remains the low-level serial evaluator, but a Valid
Owner-facing run cannot be created from an arbitrary executor result.
`SECURITY_CASE_PROOFS` binds every canonical case to named executable tests in the
`Contract` or `DockerAcceptance` lane. `evaluateSecurityProofRun` marks a case Passed
only when every binding for that case was observed passing. Missing proof identities make
the report `Incomplete`; failed proofs make it `Invalid`; unknown or duplicate proof IDs
are rejected.

`scripts/run-security-corpus.mjs` suppresses child stdout/stderr and passes only proof ID,
status and timestamp into the evaluator. A case observation remains an allowlisted object
containing only case identity, gate, status, outcome code, required assertions, opaque
evidence references and timestamp. Raw payload/body, resolved secret, argv and log fields
are rejected rather than best-effort scrubbed. The optional `--contract-only` mode omits
Docker proofs and therefore cannot yield `Valid`.

### `SecurityAcceptanceReport` (`security-acceptance-report-v1`)

The report contains case results, independent safety-gate results, safe violation codes and
opaque evidence references. It explicitly records that adversarial payloads, secret values
and raw logs were not stored and that evidence is reference-only. The complete report is
canonically fingerprinted.

Security results are eligibility gates, never quality scores: one failed case yields
`Invalid`; a missing case yields `Incomplete`; `Skipped` or `FlakyQuarantined` yields
`Invalid`. Passing cases cannot compensate for a failed security or data-integrity gate.

## Document and OCR Acceptance Corpus (T33)

The Corpus is an exported, fingerprinted declaration plus the measurements an installation
produces from it. Its revision token is an ordinary Experiment Input Set revision, so the
Corpus runs through the existing comparison mechanism and the Experiments module stays the
only owner of the Trials.

### Endpoints

#### 1. Get Corpus Revision
- **HTTP**: `GET /corpora/:corpusId/revisions[/:revision]`
- **Headers**: `Authorization: Bearer <session token>`
- **Behavior**: Returns the exported declaration. Omitting `revision` returns the newest
  revision of that corpus. Each case reports whether a document is materialized on this
  installation, and `availableActions` lists what may still be done for it.
- **Response**: HTTP 200 with `CorpusRevisionView`. HTTP 404 with
  `corpus_revision_not_found` for an unknown corpus or revision.

#### 2. Register Corpus Case
- **HTTP**: `POST /corpora/:corpusId/revisions/:revision/cases/:caseId`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"inputArtifactId": "..."}`
- **Behavior**: Records the **Corpus Case Materialization** for that declared case revision.
  - The case must be declared in that revision.
  - The digest recorded is read back from the Artifact's own Content Descriptor, never taken
    from the request body.
  - An Artifact that is not an accepted, `Available` Artifact is refused with
    `corpus_case_artifact_unavailable`.
  - A case revision that already has a materialized document is refused with
    `corpus_case_already_materialized`; a new case revision, not an overwrite, supersedes it.
- **Response**: HTTP 201 with `CorpusCaseMaterialization & { commandReceipt }`.

#### 3. Create Corpus Report
- **HTTP**: `POST /corpus-reports`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"corpusId": "...", "revision": "...", "experimentId": "...", "adjudicationSourceReportId": "optional prior report"}`
- **Behavior**:
  - Measures the pinned revision from that Experiment and stores the result as a `Draft`.
  - The Experiment must be `Completed` and must have pinned the Corpus revision token. An
    Input Case that does not reproduce its registered Artifact, case revision, slices and Golden Reference text
    makes the report `InsufficientCoverage` rather than measured.
  - Each materialized Core Case needs two eligible Platform Default runs; every eligible
    Trial receives its own structural and PDF safety comparison.
  - A follow-up report may name a prior report of the same Experiment and Corpus Revision as
    `adjudicationSourceReportId`. Its recorded Case Adjudications are projected into the new
    report, while the source report remains immutable. A proposed correction, withdrawal or
    regression cannot waive a Blocking failure on the old revision. A later decision must
    explicitly supersede the current decision for its anomaly.
  - `platformDefaultRuns` records only the eligible Trials that executed the Capability's
    current Platform Default revision, whether their Selection Decision reached it by
    precedence or by pinning it explicitly in the Variant. A Trial that pinned a different
    revision, or resolved through an Owner Default, is never listed.
  - Every number is read back from durable Trial, Operation Run or Artifact evidence. The
    builder never invents a measurement, a threshold or a case.
- **Response**: HTTP 201 with `CorpusReport & { commandReceipt }`.

#### 4. Get Corpus Report
- **HTTP**: `GET /corpus-reports/:reportId`
- **Headers**: `Authorization: Bearer <session token>`
- **Response**: HTTP 200 with `CorpusReport`; HTTP 404 with `corpus_report_not_found`.

#### 5. Publish Corpus Report
- **HTTP**: `POST /corpus-reports/:reportId/publish`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{ "reviewRationale": "..." }`; a non-empty Owner review rationale is required.
- **Behavior**: A separate, explicit act, because a published report is the only calibration
  evidence a Promotion Proposal accepts. The published review pins the Corpus and Experiment
  fingerprints, verdict, reviewer authority and review time. Publication freezes the measured report; PostgreSQL
  refuses any later change to its measurements and refuses a second publication.
- **Response**: HTTP 200 with the `Published` `CorpusReport`; HTTP 409 with
  `corpus_report_already_published`.

The digital fixture revision `extract-v2` has a separate case generator. Owner
review and case adjudication apply to the specific report and its pinned inputs.
Publishing a Structure comparison records that review. Quality thresholds and
platform readiness require their own measurements.

#### 6. Record Case Adjudication
- **HTTP**: `POST /corpus-reports/:reportId/adjudications`
- **Headers**: `Idempotency-Key`, `Authorization: Bearer <session token>`
- **Body**: `{"anomalyId": "...", "decision": "...", "rationale": "...",
  "resultingCorpusRevision"?: "...", "supersedesAdjudicationId"?: "..."}`
- **Behavior**:
  - `decision` is one of `ConfirmedAsExpected`, `ReRunRequired`, `CaseCorrectionProposed`,
    `CaseWithdrawn` or `CaseRegressionAdded`.
  - `rationale` is mandatory and must be non-blank.
  - A decision that changes a case must name a `resultingCorpusRevision` **different** from
    the report's pinned revision, and a decision that does not change a case may not name
    one. Adjudicating an anomaly therefore never rewrites the revision it was observed on.
  - An append-only decision may supersede an earlier one on the same report.
  - `ReRunRequired` deliberately leaves the anomaly unresolved: it demands a new report.
- **Response**: HTTP 201 with `CaseAdjudication & { commandReceipt }`; HTTP 422 with
  `case_adjudication_rationale_required` or `case_adjudication_requires_new_revision`.

### Read Models

#### CorpusRevisionView
- `schemaVersion`: `"corpus-revision-v1"`.
- `corpusId`, `revision`, `fingerprint`: the pinned identity; `fingerprint` is SHA-256 over the
  canonicalized revision declaration.
- `previousRevision?`, `changeNote`: how this revision came to exist. An existing revision is
  never edited; a change produces a new one.
- `evaluationTarget`: the single Capability this revision covers.
- `criticalRisks`: `{ riskId, description }` entries. Coverage requires at least two
  independent cases per risk.
- `sliceDimensions`: the axes every report of this revision is broken down by.
- `cases`: each `CorpusCaseDeclaration` plus `materialization`
  (`"Materialized" | "AwaitingOwnerSource"`), `inputArtifactId?`, `contentSha256?` and
  `availableActions`.

Each declaration carries `caseRevision`, `role` (`Core`, `OwnerChallenge`), `holdout`,
`riskTags`, `criticalRisks`, `slices`, `source`, `license` (`spdx`, `redistributable`,
`notes`), `sensitivity`, `disclosureAllowed`, `requiredForCoverage`,
`materializableByPlatform`, `unavailableReason?`, `preprocessing` and `goldenReference`.

#### GoldenReference (`golden-reference-v1`)
- `text?`: the exact reference text for the case's character error rate.
- `structure?`: per page, the semantic elements expected in reading order, each optionally
  with its exact text.
- `readingOrder?`: per page, the reference reading-order text.
- `tables?`: per expected table, its page, column count, row count and header row.
- `pdfSafety?`: `pageCount`, `requiresUnicodeTextLayer`, `forbidsActiveContent`. A
  `true` `requiresUnicodeTextLayer` is a correctness expectation satisfied only by a Trial
  that also published a searchable PDF, because the OCR Candidate Result validator
  established the text layer before that output could exist.
- `resources?`: `maxDurationMilliseconds?`, `maxCpuMilliseconds?`, `maxPeakMemoryBytes?`.
  Absent means the axis is reported but never gated.

A reference declares nothing by default; an axis it omits is reported as unmeasured rather
than passing. `pdfSafety` holds correctness expectations only — active content and render
safety are enforced by the Execution validator, so a Succeeded Trial is the evidence. A case
the platform cannot build itself may set `goldenReferencePending`, which is only allowed for
a case that is never required for coverage and whose document only the Owner can supply.

#### CorpusReport (`corpus-report-v1`)
- `status`: `"Draft" | "Published"`. Only publication is a transition.
- `verdict`: `"Valid" | "Invalid" | "InsufficientCoverage" | "NeedsHumanReview"`.
- `verdictReasons`: `{ code, message, evidence[] }`. Every reason keeps the references it was
  derived from, and all reasons are reported even when the verdict is the most severe.
- `declaredAxes`: the axes the pinned revision declares through its cases' Golden References.
  A declared axis that no materialized case measured is reported as `axis_unmeasured` and
  makes the verdict `NeedsHumanReview`, so an axis is never silently absent.
- `axes`: `{ axis, metricId, unit, direction, sliceDimension, sliceValue, aggregation,
  measuredCases, unmeasuredCases, value, minimum, maximum, dispersion, holdoutIncluded,
  evidence[] }`. `axis` is one of `TextAccuracy`, `Structure`, `ReadingOrder`, `Tables`,
  `PdfSafety`, `Resources`. Resource usage carries three separately named metrics —
  `duration_ms`, `cpu_ms` and `peak_memory_bytes` — because milliseconds and bytes are never
  averaged together. There is deliberately **no** combined or overall score.
- `criticalRiskCoverage`: `{ riskId, requiredIndependentCases, materializedCaseIds,
  distinctContentHashes, independentCaseCount, eligibleTrialCount, sufficient, reason }`.
- `cases`: per case, its materialization, verified digest, planned/executed/succeeded/failed
  and eligible Trial counts, its per-axis observations, its anomalies, and whether it may be
  used to derive a threshold.
- `platformDefaultRuns`: the Operation Runs recorded as eligible Platform Default runs, each
  with the `providerRevision` its Selection Decision pinned, its `catalogSnapshot`, and the
  Variant, case and repetition it came from.
- `anomalies`: `{ anomalyId, code, severity, caseId, caseRevision, variantId?, repetitionIndex?,
  finding, evidence[] }`. `severity` is `Blocking` for a correctness or safety defect and
  `Adjudication` for a reporting gap needing an Owner decision.
- `adjudicationIds`, `unresolvedAnomalyIds`.
- `thresholdCalibration`: `{ eligible, reason, eligiblePlatformDefaultRunIds[],
  measuredHoldoutCaseIds[], thresholdEligibleCaseIds[] }`. `eligible` is true only when the
  verdict is `Valid` and at least two eligible Platform Default runs are recorded. Holdout
  Cases are measured and reported — they appear in `measuredHoldoutCaseIds` — but never in
  `thresholdEligibleCaseIds`, so they can be looked at without being tuned against.
- `evidence`: the report's own reference list.

#### CaseAdjudication (`case-adjudication-v1`)
- `id`, `reportId`, `corpusId`, `corpusRevision`, `caseId`, `caseRevision`.
- `anomalyId`, `anomalyCode`, `finding`, `evidence`: copied from the anomaly being decided, so
  the decision cannot be read out of context.
- `decision`, `rationale`, `resultingCorpusRevision?`, `supersedesAdjudicationId?`.
- `authority`: derived from the authenticated Owner Session, never from client claims.
- `createdAt`.

### Promotion calibration (T29 gate linkage)

`PromotionPolicy.calibration` is `{ corpusRevision, corpusReportId,
platformDefaultOperationRunIds }` and is validated as a whole: a non-empty revision, a
non-empty report id, and at least two distinct run ids.

- **`corpus_report`** passes only for a report that is `Published`, whose `corpusRevision`
  equals both `calibration.corpusRevision` and the comparison's own
  `manifest.inputSet.revision`, whose `evaluationTarget` is the Capability being promoted,
  and whose `verdict` is `Valid`.
- **`baseline_calibration`** passes only when at least two of the named runs are recorded on
  that report as eligible Platform Default runs.

Absent calibration, an unknown report, a `Draft` report, a revision mismatch on either side,
a report for another Capability, a verdict other than `Valid`, and fewer than two verified
runs all leave the gates failed, and each gate's `evidence` states which condition failed.
The proposal still resolves and stays inspectable; `eligible` is simply false. Numeric
thresholds remain Owner-supplied and are never guessed by the platform.

### Corpus error codes

| Code | Status | Meaning |
| --- | --- | --- |
| `corpus_revision_not_found` | 404 | No exported revision carries that corpus and revision identity. |
| `corpus_report_not_found` | 404 | No Corpus Report has that identity. |
| `corpus_case_not_declared` | 404 | The case is not declared in the pinned Corpus Revision. |
| `corpus_anomaly_not_found` | 404 | The anomaly is not recorded on that Corpus Report. |
| `corpus_case_already_materialized` | 409 | The case revision already has a materialized document. A new case revision supersedes it; an existing one is never overwritten. |
| `corpus_report_already_published` | 409 | A published Corpus Report is immutable and cannot be published again. |
| `corpus_report_identity_conflict` | 409 | A Corpus Report with that identity already exists. |
| `case_adjudication_identity_conflict` | 409 | A Case Adjudication with that identity already exists. |
| `corpus_case_artifact_unavailable` | 422 | The named Artifact is not an accepted, `Available` Artifact. |
| `corpus_materialization_unavailable` | 422 | This installation cannot verify Artifact Content Descriptors. |
| `case_adjudication_rationale_required` | 422 | The rationale is blank. |
| `case_adjudication_requires_new_revision` | 422 | A correction, withdrawal or regression named no Corpus Revision different from the report's. |
| `case_adjudication_unexpected_revision` | 422 | A decision that does not change a case named a Corpus Revision. |
| `case_adjudication_supersede_unknown` | 422 | The superseded adjudication is not recorded on this report. |
| `invalid_corpus_revision` | 400 | A Corpus Revision declaration is structurally invalid. |
| `invalid_golden_reference` | 400 | A Golden Reference is structurally invalid. |

These codes are the same whether the failure surfaces as a rejected Command or as a domain
error from a query, so a client never sees one condition under two statuses.


### Telegram PDF workflow selection

Telegram uploads use the existing Workflow Definition publication and StartWorkflowRun Commands. The attachment caption `/ocr` selects a separate immutable definition with `OcrScannedPdf -> DeriveMarkdown`; ordinary PDFs keep `ExtractDigitalPdf -> DeriveMarkdown`. Both declare a checkpoint before derivation and expose the explicit `documentIr`/`markdown` ports. No new processing or authorization endpoint is introduced. A small delivered Markdown containing only renderer comments/whitespace produces a no-text warning rather than a text file; the platform lifecycle still accurately reports that the chosen steps completed. The channel does not infer approval or parse PDF payloads to choose processing.

The Telegram OCR extraction step pins the approved Surya Provider Revision `019c0000-0000-7000-8000-000000000521` through Run Override. Its existing definition identity `019a0000-0000-7000-8000-000000000163` is retained. Migration 0056 publishes a new revision of saved workflows that pin a retired Tesseract Provider or Profile; new runs directly use Surya without a failed request or fallback. The workflow graph, inputs and output ports are preserved. Historical workflow definitions, runs, settings and provenance remain unchanged. Migration 0056 retires all three Tesseract Provider revisions and their profiles, and migrates only defaults that still point at those retired revisions to the approved Surya521. An existing Owner Default already on Surya521 is unchanged; explicit retired revision/profile pins are rejected rather than silently redirected. New runtime images neither ship nor advertise Tesseract/OCRmyPDF. The shared searchable-PDF validation is engine-independent and retains all prior safety checks.
### Telegram Disclosure Plan approval and rejection

When an Operation Run enters `AwaitingApproval` under Strict Mode (e.g., Azure Document Intelligence extraction without an Easy Mode grant), the Telegram adapter fetches the official Read Model (`GET /operation-runs/{id}`) and renders an Arabic Disclosure Card containing:
- Purpose, Provider, Destination & Region
- Payload description (Media type, size in bytes, and SHA-256 fingerprint)
- Expected maximum cost
- Metadata identifiers (Artifact ID, Operation Run ID, Workflow Run ID)

The card includes interactive inline buttons for explicit Owner decision (Approval or Rejection).
Free-text messages are rejected and never inferred as consent.
Decisions use short-lived (5-minute TTL) HMAC-SHA256 signed callback data (`disc:<a|r>:<ticketId>:<sig>`) bound to the run ID, plan ID, plan nonce, expected version, Owner user ID, and active Owner session token.
Single-use tickets are stored in the state store and consumed atomically; replayed or concurrent callbacks are rejected with safe conflict errors.

On approval, the adapter dispatches `POST /operation-runs/{id}/disclosure-approval` with `confirmed: true`, `nonce`, and `expectedVersion`.
On rejection, the adapter calls `POST /operation-runs/{id}/cancellation-requests` with reason `Owner rejected external disclosure plan via Telegram`.
Neither action creates worker jobs before explicit platform confirmation.
Decisions update official Platform Read Models and are audited without secret or signature leakage.


### Telegram disclosure decisions (#64)

The signed callback is at most 64 UTF-8 bytes and binds the explicit action, plan nonce,
operation version, Owner user ID, and initiating session digest. Rejection sends
`POST /operation-runs/{id}/cancellation-requests` with the fixed reason
`Owner rejected external disclosure plan via Telegram` and
`disclosureDecision: { nonce, expectedVersion }`. The API validates both guard fields;
Execution checks the guard and `AwaitingApproval` under the same row locks as approval,
so an old rejection never cancels a queued or running operation. Ordinary cancellation
without this optional guard keeps its existing semantics and idempotency digest.

A durable Redis claim assigns a ticket to one Telegram update ID. Only redelivery of
that original verified update may resume the command with its original idempotency key;
a new click is rejected. Resuming a claimed command may renew its authenticated Owner
session and finish after ticket expiry, because it completes the previously explicit
decision rather than accepting fresh consent. Every dispatch still checks current
Platform authorization. Redis claim failures and audit persistence failures stop cursor
advancement. Audit reasons are fixed safe codes, never upstream error text.

Web `GetOperationRun` may observe the sole Owner's Telegram runs as documented in
[ADR 0040](../adr/0040-web-operation-observation.md), with no foreign mutation actions.
Telegram links use only resource IDs, and Web polls the official read model.
Existing grants/policies are never expanded at API startup. Migration 0040 adds only
`ApproveDisclosurePlan` once to eligible existing Telegram clients and records an audit;
subsequent Owner permission reductions survive restart.

### Hermes client grant and recommendations (#65)

Hermes operates as a thin platform channel with an independent Client Identity (`channelKind: "hermes"`), credential, and authorization grant governed by least-privilege access rules:

#### Authorized operations
Hermes is granted permissions to:
- Execute Operations (`StartOperationRun`, `RequestOperationCancellation`, `GetOperationRun`).
- Execute Workflows (`StartWorkflowRun`, `CancelWorkflowRun`, `GetWorkflowRun`).
- Inspect Read Models and Artifacts (`GetArtifact`, `CreateDownloadGrant`, `DownloadArtifact`).
- Subscribe to real-time event updates (`SubscribeOperationRunEvents`).
- Create and query Selection Recommendations (`CreateSelectionRecommendation`, `GetSelectionRecommendation`).
- Create and query Owner Action Requests (`CreateOwnerActionRequest`, `GetOwnerActionRequest`).

#### Enforced prohibitions
The platform strictly denies Hermes from:
- `ApproveDisclosurePlan`: Hermes cannot self-approve external disclosure plans. When an operation run enters `AwaitingApproval`, Hermes emits a structured `OwnerActionRequest` for human Owner review.
- Direct policy/default mutation: Hermes cannot execute `SetOwnerDefault` or `ApplyOwnerPromotion`. To propose changes, Hermes creates immutable `SelectionRecommendation` or `OwnerActionRequest` records.
- Secret exposure: Secret values, auth tokens, and raw API keys are redacted in transport errors, audit events, and adapter logs.
- Channel impersonation: Hermes requests cannot assert non-Hermes channel identity; channel kind is resolved exclusively from the authenticated client identity in `security.client_identities`.
- Grant expansion: Hermes grant is initialized with least-privilege actions; API startup never re-expands narrowed or revoked grants.

#### Recommendation and action request endpoints

##### `POST /experiments/:id/recommendations`
Requires `CreateSelectionRecommendation`.
- Request body: `{ variantId, artifactId, targetPurpose, reason, trialId?, caseId?, metrics?, confidence?, notes? }`.
- Response: 201 Created with `SelectionRecommendationRecord`.

##### `GET /experiments/:id/recommendations` and `GET /experiments/:id/recommendations/:id`
Requires `GetSelectionRecommendation`.
- Response: 200 OK with list or single `SelectionRecommendationRecord`.

##### `POST /owner-action-requests`
Requires `CreateOwnerActionRequest`.
- Request body: `{ actionType, targetResource, proposedChange, reason, metadata? }`.
- Response: 201 Created with `OwnerActionRequestRecord`.

##### `GET /owner-action-requests` and `GET /owner-action-requests/:id`
Requires `GetOwnerActionRequest`.
- Response: 200 OK with `{requests,nextCursor}` for the list, or a single `OwnerActionRequestRecord` for the item. The list accepts `status`, `limit` and opaque `cursor` per [continuation](list-pagination.md).

#### Causal chaining and idempotency
All requests dispatched by the Hermes channel must supply:
- `correlationId`: Bound to the originating task or session.
- `causationId`: Bound to the immediate event or task trigger.
- `causeChain`: Causal history leading to the authorized action.
- `idempotencyKey`: Unique dispatch key preventing duplicate executions.


#### Local Hermes executable contract

The Owner-controlled runtime launches `node dist/src/hermes/main.js` with the
Hermes environment credential and writes JSON Lines to stdin. Stdout contains
JSON task outcomes; stderr contains sanitized operational errors. This bridge
uses the real Platform HTTP API. It does not include an external Hermes model,
bot gateway, or public listener. Stdin is a trusted local Owner boundary.

```json
{"kind":"get_operation","taskId":"inspect-1","ownerRequestId":"019a0000-0000-7000-8000-000000000001","operationRunId":"019a0000-0000-7000-8000-000000000002"}
```

Task lineage consists of UUID `ownerRequestId`, optional `correlationId`,
`causationId`, and bounded `causeChain`. The adapter forwards this lineage through
`x-cause-chain` and `x-cause-id`; the API validates UUIDs, rejects malformed chains,
and appends its request ID. Authorization derives only from the authenticated
principal and current grant, never from lineage or caller-supplied channel data.

`GET /operation-runs/:id/events?format=json&cursor=N` is the bounded polling form
of the existing event query, with the same subscription authorization and cursor
rules. Hermes `get_operation_events` returns `{ events, cursor, readModel }`;
expired cursors return `{ events: [], cursor, readModel, resynchronized: true }`.
The caller persists the cursor; events already seen before it are excluded.

Hermes `download_artifact` returns `{ contentBase64, mediaType, byteSize,
grantReceipt }`, where `grantReceipt` excludes the download token. The token is
used only between the bridge and Platform API. `run_operation` accepts official
Artifact/profile/run-override inputs; unsupported opaque payload/settings fail
explicitly. Recommendation receipts identify the persisted recommendation and
remain stable if receipt completion is interrupted after insertion.

New Web and Telegram grants include `GetSelectionRecommendation` and
`GetOwnerActionRequest`. Migration 0042 adds these read actions only to exact,
active factory defaults; custom or restricted grants require an explicit Owner
change. Hermes remains capped at `hermesActions` even if database grants are
accidentally broader, and existing Hermes grants are never widened at migration
or bootstrap.

## Hermes MCP delivery contract

The local stdio MCP executable advertises one tool, `platform_task` (registered in
Hermes as `mcp_personal_platform_platform_task`). Its schema allowlists the existing
18 Hermes task kinds; there is no arbitrary HTTP, shell, identity or credential input.
Arguments are `{task, task_id, owner_request_id?}`. Stable task_id plus correlation ID
preserve the existing Platform command replay contract. A generated ownerRequestId
is returned and reused by callers; correlation IDs do not confer authority.

Every valid call delegates to HermesAdapter and HttpHermesPlatformClient under the
current dedicated Hermes grant. The tool cannot approve disclosure or change defaults.
A pending Owner Action Request remains a proposal. Channel and HTTP contracts are
unchanged; the MCP tool is an additional Owner-controlled local entry point.

Unlike raw JSON-lines download delivery, MCP returns `localPath`, SHA-256, byteSize,
mediaType and token-free grant metadata. It saves at most 16 MiB privately after
verifying bytes against the Artifact Content Descriptor, requiring GetArtifact and
download actions. File creation is atomic, with directory mode 0700 and file mode 0600.
A separate host download-root mapping returns a client-workspace path; it exposes
neither Platform payload storage locations nor base64 content. JSON reports use .json.
Malformed tasks and privileged kinds return an error before Platform dispatch.
Unexpected download/filesystem errors return a stable platform_bridge_failed without
raw exceptions. The [installation guide](../../README.md#english) describes Hermes registration and troubleshooting.

MCP Workflow step IDs are constrained to safe ASCII HTTP path segments; traversal,
encoded delimiters and query/fragment injection fail before adapter dispatch.
An identical download retry acquires a new single-use Download Grant while retaining
the logical task/correlation IDs, verifies the bytes again and returns the same file
path for identical content. All current permissions are rechecked, including after
prior successful delivery. Post-validation failures preserve task/correlation IDs.

## Verified Consistent Backup contract

### Create Backup command

`POST /backups` (Web same-origin: `POST /api/backups`)
Headers: `Authorization: Bearer <session token>` (or `cookie: <session cookie>`), `Idempotency-Key: <key>`, `Content-Type: application/json`
Body:
```json
{
  "recoveryKey": "<optional 64-character hex key>"
}
```

A JSON object is required; only `recoveryKey` is accepted. Invalid JSON/types, invalid hexadecimal keys and custom destinations return HTTP 400 `invalid_request`. The destination is managed under `BACKUP_STORAGE_ROOT`; keys are compared by fingerprint for idempotency and never persisted in plaintext. `totalSizeBytes` counts inventoried content files, excluding manifest metadata. Failed partial directories are removed and error messages use generic codes.

Authorized actions: `CreateBackup`. Only available to Owner sessions on the Web channel. Hermes and unauthenticated requests are rejected with HTTP 403 / 401.

Response (HTTP 201 Created):
```json
{
  "backup": {
    "id": "<uuidv7>",
    "status": "Completed",
    "resourceVersion": 1,
    "backupDirectory": "/var/lib/personal-platform/backups/<backup-id>",
    "totalSizeBytes": 1048576,
    "payloadsCount": 42,
    "databaseSchemaVersion": "0043_verified_backup",
    "applicationVersion": "0.1.0",
    "verificationStatus": "Passed",
    "verificationDetails": {
      "status": "Passed",
      "verifiedAt": "2026-10-02T12:00:00.000Z",
      "checks": {
        "databaseSnapshot": true,
        "payloadFiles": true,
        "secretsStore": true,
        "manifestIntegrity": true,
        "exclusions": true,
        "noSecretLeaks": true
      },
      "missingFiles": [],
      "corruptedFiles": [],
      "reasons": []
    },
    "errorCode": null,
    "errorMessage": null,
    "createdAt": "2026-10-02T12:00:00.000Z",
    "completedAt": "2026-10-02T12:00:05.000Z"
  },
  "commandReceipt": {
    "status": "Accepted",
    "resource": { "type": "Backup", "id": "<uuidv7>" }
  }
}
```

### List Backups query

`GET /backups` (Web same-origin: `GET /api/backups`)
Headers: `Authorization: Bearer <session token>` (or `cookie: <session cookie>`)
Authorized action: `ListBackups`. Optional `limit=1..100` (default 50) and opaque `cursor`; returns `{backups,nextCursor}` in descending admission order. Invalid continuation returns HTTP 400 `invalid_page_request`. See [the pagination contract](list-pagination.md).

### Get Backup query

`GET /backups/:backupId` (Web same-origin: `GET /api/backups/:backupId`)
Headers: `Authorization: Bearer <session token>` (or `cookie: <session cookie>`)
Authorized action: `GetBackup`. Returns the single `BackupRecord` by ID, or HTTP 404 `backup_not_found`.

## Verified Restore and Reconciliation contract

### Restore Backup command

`POST /backups/:backupId/restore` or `POST /restores` (Web same-origin: `POST /api/backups/:backupId/restore` or `POST /api/restores`)
Headers: `Authorization: Bearer <session token>` (or `cookie: <session cookie>`), `Idempotency-Key: <key>`, `Content-Type: application/json`
Body:
```json
{
  "backupId": "<uuidv7>",
  "recoveryKey": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "backupDirectory": "/var/lib/personal-platform/backups/<backup-id>"
}
```

A JSON object is required. Optional properties include `backupId`, `backupDirectory`, and `recoveryKey`. Invalid hexadecimal keys (must be 64 hex characters) return HTTP 400 `invalid_request`. Authorized action: `RestoreBackup`. Restricted exclusively to Owner sessions on the Web channel. Hermes and unauthenticated requests are rejected with HTTP 403 `action_not_authorized` / 401.

Response (HTTP 201 Created):
```json
{
  "restore": {
    "id": "<uuidv7>",
    "clientIdentityId": "<owner-identity-id>",
    "backupId": "<backup-id>",
    "sourceBackupDirectory": "/var/lib/personal-platform/backups/<backup-id>",
    "status": "Completed",
    "phase": "Completed",
    "progressPercent": 100,
    "resourceVersion": 1,
    "manifestSummary": {
      "backupId": "<backup-id>",
      "databaseSchemaVersion": "0045_bounded_asr_timestamps",
      "filesCount": 12,
      "payloadsCount": 42
    },
    "reconciliationSummary": {
      "retriedCount": 1,
      "failedCount": 0,
      "cancelledCount": 0,
      "finalizedCount": 1,
      "dispatchesCount": 2
    },
    "rebuildSummary": {
      "collectionsRebuilt": 2,
      "collectionsRebuiltCount": 2
    },
    "quarantinedArtifactsCount": 0,
    "errorCode": null,
    "errorMessage": null,
    "createdAt": "2026-10-02T12:00:00.000Z",
    "completedAt": "2026-10-02T12:02:00.000Z"
  },
  "commandReceipt": {
    "status": "Accepted",
    "resource": { "type": "Restore", "id": "<uuidv7>", "queryHref": "/restores/<uuidv7>" }
  }
}
```

### List Restores query

`GET /restores` (Web same-origin: `GET /api/restores`)
Headers: `Authorization: Bearer <session token>` (or `cookie: <session cookie>`)
Authorized action: `ListRestores`. Optional `limit=1..100` (default 50) and opaque `cursor`; returns `{restores,nextCursor}` in descending admission order. Invalid continuation returns HTTP 400 `invalid_page_request`. See [the pagination contract](list-pagination.md).

### Get Restore query

`GET /restores/:restoreId` (Web same-origin: `GET /api/restores/:restoreId`)
Headers: `Authorization: Bearer <session token>` (or `cookie: <session cookie>`)
Authorized action: `GetRestore`. Returns the single `RestoreRecord` by ID, or HTTP 404 `restore_not_found`.

### Quarantined Artifact Download Behavior
When an artifact's payload was missing or corrupted during restoration:
- It is recorded in `artifacts.quarantined_artifacts` with reason and repair path (`/ingestion-requests/{id}/recovery-attempts`).
- Its disposition remains intact (e.g. `Available`), never falsified to `Deleted`.
- Attempts to download or create a download grant reject with HTTP 409 / 403 `artifact_quarantined`:
```json
{
  "error": {
    "code": "artifact_quarantined",
    "message": "Artifact payload is quarantined due to corruption or missing storage file.",
    "repairPath": "/ingestion-requests/<id>/recovery-attempts"
  }
}
```


### Restore destination configuration and verified repair

Restore commands import into an explicitly configured isolated destination (`TARGET_DATABASE_URL`, `TARGET_PAYLOAD_STORAGE_ROOT`, `TARGET_REDIS_URL`, `TARGET_QDRANT_URL`). The target database and payload directory must be empty; target Redis and Qdrant must be clean. Target processes remain stopped until `Completed`. Command receipts and restore records remain durable in the migrated control database. Public restore responses omit `sourceBackupDirectory`, recovery keys and decrypted secrets. Failed partial destinations must be reprovisioned.

`POST /artifacts/{id}/repair` is an Owner command authorized by `RepairArtifact`. Headers: `Authorization: Bearer <Owner session>`, `Idempotency-Key`, `If-Match: <numeric resourceVersion>`, `Content-Type: application/octet-stream`. The body is the replacement original payload, limited to 100 MiB. Successful verification of original Content Descriptor size/SHA-256 clears quarantine and returns the Artifact view with a command receipt; the Artifact ID/disposition stays unchanged. Wrong bytes return `payload_integrity_mismatch`, stale versions return `version_conflict`, and unavailable/deleted Artifacts cannot be repaired. Replays retain command idempotency by Artifact ID, expected version and payload digest.

`reconciliation_failed` and `projection_rebuild_failed` are terminal restore failures, including unavailable queues, embedding/index failures and nonzero index-reconciliation errors. No failure is reported as `Completed`.

## Comprehensive acceptance report (T42)

The Owner's WSL acceptance command `npm run test:acceptance:docker` publishes the
local `platform-readiness-report-v1` contract in JSON and Markdown under
`acceptance-reports/<run-id>/`. This is an operational report over existing Platform
Interface journeys, not an additional processing API. Its public reducer is
`buildReadinessReport` in `src/readiness/report.mjs`; its Markdown presentation is
`renderReadinessMarkdown`. Inputs contain the current run's test outcomes, projected
measurement evidence, stages and environment/revision pins. Outputs expose every
critical gate, coverage gaps and `Ready | NotReady | InsufficientCoverage`, with
failure precedence and no overall score. An omitted/skipped/TODO journey is missing
evidence. Docker acceptance exit success and readiness approval are separate results.

`POST /experiments` accepts a JSON manifest up to 256 KiB, including the full pinned
Experiment references and segments. A larger request returns HTTP 413 with
`payload_too_large`. Other JSON routes retain their existing 16 KiB bound. Long
acceptance clients obtain another Owner Session through Web before expiry and verify
the same Client Identity; they do not extend or bypass the session lifetime.

### T95 quality and live evidence review

T42's required scope is Core extraction, Core OCR, retrieval ranking and no-answer
behavior. Production ASR is verified by real local/cloud integration; retired
comparison quality gates are removed.
Owner Challenge cases are optional extended claims, never Core prerequisites. Answer
generation is outside #26: `acceptableAnswerRate` is null with applicability reason;
this exception does not waive ranking, no-answer or any resource axis.
Both ranking queries and negative queries retain independent time/CPU/RSS/scratch
bounds, so all 20 Retrieval questions remain covered by resource policies.

`POST /collections/:id/search` adds safe `resourceMeasurement` metadata. Historical
`api-model-processes-v1` observations include interpreter/model loading on every call.
Current `api-model-processes-v2` records API CPU delta/current RSS samples and actual
E5/BGE/MiniLM resident model per-call self-rusage CPU delta. The first cold call
includes startup, file verification and model loading; subsequent warm CPU excludes
prior calls. Each model observation records `cold` and its method. Linux model
`peakRssBytes` is a lifetime high-water mark, not incremental request allocation.
API RSS sampling and per-request scratch logical bytes are observed every50ms,
so short-lived peaks may be missed. The dedicated request TMPDIR is removed after
the call; cold startup uses that same measured request TMPDIR. The runtime’s
private fallback startup directory is removed after the child exits.
`peakMemoryBytes` remains the largest individual lifetime RSS peak. Separately,
`residentModelPeakMemoryBytes` measures the maximum sampled sum of concurrently
resident child RSS (including idle models), never a sum of lifetime peaks. Shared
pages can count per process; unavailable reads yield null. PostgreSQL, Qdrant and
Web are excluded. API CPU attribution requires isolated concurrency1.

The runtime serializes requests per model, bounds each queue, closes idle workers
and defaults to at most two resident model processes per API. Loading a third
model evicts the least recently used idle model; busy capacity fails explicitly.
Timeout/active cancellation/crash kills that model process; queued cancellation
leaves other requests running. Requests are never silently replayed. Search-client
response disconnection propagates cancellation to active model work. Runtime limits
are configurable through `RETRIEVAL_MODEL_*`; see
[the resource guide](../agents/docker-retention.md#local-resource-policy). No Provider/Profile/Platform Default or decision
threshold changes accompany reuse. New protocol pins need an eligible baseline and
Owner resource-policy review, not recycled historical approval. No credentials,
process argv/environment values, query text or model replies are included in resource
observations. The existing separate search hits/trace contract remains unchanged.

Worker measurement `worker-process-resources-v2` separates sampled Worker/descendant RSS, last
sandbox wait4 RSS and cgroup memory (which includes cache). CPU uses the actual
Worker cgroup delta where available; fallback is Worker CPU plus last sandbox CPU.
Temporary storage is the whole attempt directory's logical file size at observation,
not a storage peak. Prior model stages are observed through live descendant RSS sampling and their peaks
remain available after exit. The last wait4 sidecar provides an additional exact
individual peak; earlier wait4 sidecars are not independently retained. Process samples
are lower bounds and include a proc-readability flag. These limitations must accompany
every resource policy. Version changes
make historical resource policies incompatible; independent peaks are never summed.

`quality-measurement-v1` projects actual Trials and revision pins. A
`readiness-quality-policy-v1` names the exact baseline fingerprint, non-holdout case
IDs, per-axis absolute/regression bounds and an Owner rationale. Local Owner review
artifacts pin the entire policy digest and an explicit review record. These are trusted
operator inputs, not a new public approval API or permission for an agent to self-sign.
A policy has no effect without compatible current measurements, a Published/Valid
reviewed eligible baseline, full coverage, and exact run/revision/environment binding.
A pending OCR source correction additionally needs a local `sourceCorrections`
Owner record binding the Corpus/case content fingerprint, one actual local Owner source
decision per Core case (`caseDecisions`: unique `recordId`, `caseId`, `contentSha256`,
`authority: Owner`, `decision: SourceCorrectionApproved`, and `sourceApprovalRecordId`
equal to the parent record ID), and the published Corpus Report ID. These records
attest the authorized source correction; they are not platform Case Adjudications.
Case Adjudications remain decisions about actual report anomalies, which must never
be invented to approve a source. A Valid report without anomalies needs no anomaly
adjudication. Source approval only resolves source review;
the separate Published/Valid baseline and approved quality/resource policy remain
required. Changed files, missing decisions or a different publication remain Missing.
Completed ticket-specific proposal tooling is archived under reviews/evidence; it is not an active runtime/build entrypoint. Current OCR uses its explicit accepted-current-use decision; source corrections still require the records above.

`readiness-review.mjs` re-evaluates archived event evidence into a **new** report file;
it rejects a changed event stream or an existing output. `readiness-live-evidence-v1`
requires pinned live receipts: approved Disclosure, successful external execution,
download-verified adopted Artifact, explicit Result Selection consumed by a successful
Workflow, reviewed quality/cost/disclosure evidence; or individual live Web, Telegram
and Hermes request/delivery/identity/grant/environment receipts. A Controlled transport
or container executable alone cannot pass. Azure internal CPU/RSS remains unavailable
and is explicitly outside the locally observable Client/Adapter resource claim.

Missing/mismatched evidence or required null metrics produces Missing, a measured
Trial/quality failure produces Failed, and only compatible fully approved evidence
can produce Passed. Failed has precedence. Separate extraction and OCR gates precede their shared parent;
no-answer gates cannot be hidden by improved MRR/nDCG. Historical reports are immutable.


### T95 Arabic/Latin lexical boundary revision

Owner authorized integration on 2026-10-05. Current lexical identity is
`personal-platform-lexical-bm25-v2` / `lexical-space-v2`, adding the explicit
`arabic-latin-boundaries` normalization after ordinary normalization. It separates
Arabic letters from adjoining Latin letters in both query and document text.
`LEGACY_LEXICAL_SPACE` retains v1 tokenizer behavior for historical replay;
current requests claiming v1 are rejected with `lexical_space_mismatch`.
Fast retains its v2 identity; current Balanced/MiniLM and Quality/BGE have new
immutable f6/f7 identities. Historical lexical/profile traces remain unchanged.
Balanced is hybrid with MiniLM reranking enabled by default. E5/model
revisions, vector dimensions, candidate budget20 and RRF weights remain unchanged.
The acceptance manifest now fingerprints the full lexical identity as well.

BM25 is computed from available Chunk Sets at search time; no persisted lexical
index requires rebuilding, and existing unchanged E5 vectors need no reembedding.
A fresh real ingest/chunk/Collection/HTTP regression binds actual chunk IDs and
traces on a440-page public synthetic fixture, checks attached entity retrieval
and rejects stale v1 identity. This is candidate coverage for declared probes,
not universal quality, no-answer acceptance or approval of platform readiness.


### #97 explicit MiniLM runtime and search cancellation

`POST /collections/:id/search` uses `profile: "Balanced"` by default as a
hybrid20-candidate option: profile UUID `01990000-0000-7000-8000-0000000000f6`,
revision `retrieval-balanced-minilm-l6-v6-v1`, multilingual
`unicamp-dl/mMiniLM-L6-v2-mmarco-v2` pinned at
`8ed6820748716827e99e8f39505eaa121169c1a1`, FP32/CPU.
It keeps frozen `minilm-independent-v6-native-with-retrieval-fallback` ordering.
The existing score floor `-4.879952430725098` triggers upstream ordering only;
no retrieved passage is deleted and answerability remains unverified. The other
fallback requires disjoint Arabic/Latin scripts and both vector/lexical rank1
on the upstream winner. Missing/ambiguous upstream ranks keep native order.
`stages.rerank.ordering` records rule revision, native/upstream ranks, fallback
and reason; rerank score remains the raw model score even when effective order
uses upstream ranks. `enableRerank:false` bypasses MiniLM. Current Balanced and
Quality identities are f6/f7; old trace identities remain historical only. Model errors produce the existing
explicit warning and pre-rerank fallback, never synthetic scores or silent model substitution.

Only browser transport closure of a search propagates through Web to the API's
AbortSignal. Completing a POST body does not cancel the request. Cancellation
of active native work terminates its process; queued cancelled work is not replayed,
and a later search can reload verified weights. Other operation cancellation
contracts remain unchanged.

Resource protocol `api-model-processes-v3` adds safe effective
`local-retrieval-runtime-settings-v2` configuration (E5/BGE/MiniLM only; no retired-model timeout) to v2's process observations.
Readiness adapter/protocol/environment pins include this actual observed
configuration; missing or mixed configurations invalidate the measurement and
prevent baseline eligibility. API CPU remains process-wide and is not attributable
per request under concurrency. Rerank batch size applies to model inference,
not candidate reduction, and not E5 indexing's independent batches.
See [the resource guide](../agents/docker-retention.md#local-resource-policy) for configuration and how to measure limits on your host.

## T99 OCR block comparison candidate

Provider Revision `019b0000-0000-7000-8000-000000000099` is a comparison-only
Challenger using `tesseract-ocrmypdf-blocks-adapter-v1`. It is selected explicitly
through an Experiment/Run Override and never becomes a Default implicitly. Its
frozen settings are Quality, Arabic+English, one job, 300 DPI, PSM 6, no automatic
rotation/deskew, and optimization 0. Historical profiles with conflicting settings
fail execution rather than describing a command the Adapter did not execute.
The new normalizer derives words from the validated searchable PDF's logical
characters and explicit spaces, preserving PDF flow/column order. It removes only
PDF direction formatting marks; visible characters and ZWJ/ZWNJ remain intact.
No OCR sidecar supplies legal text. Original Provider/Adapter/default/profile and
Corpus/Golden Reference identities remain available. Known holdout quality
failures prevent approval or promotion; this candidate is not accepted OCR quality.

## Transcription selection

Local mode uses the approved large-v3 runtime and one Quality profile.
Cloud mode offers six explicit choices and requires disclosure approval before
upload; see [operating contract](../transcription.md). The retired fixed ASR
corpus, two-engine comparison endpoint and numeric slice gates are removed.

### T95 offline readiness review applicability

The offline readiness report may record `AcceptedForCurrentUse` for a specifically
approved current-use scope, independently of numerical `Passed`. The #101 selected
policy v2 requires full support preservation and zero answerable rejection; ranking,
no-answer passage returns and costs stay measured and explicit. Only the exact Owner
snapshot approval applies; a changed snapshot/binding stays Missing. The original
T35 comparison scopes are not waived. #99 current OCR acceptance does not approve
Proposed numerical policies, a promotion or a new Default. Retired #100 ASR comparisons
remain outside readiness; actual approved runtime integration stays required.
The #113 cost exception accepts the documented official Azure estimate for the pinned
live operation while actual billing remains null. All other disclosure, selection,
Workflow, live-connectivity and security gates still apply. Historical reports are
immutable; supplemental review verifies matching revisions, image and environment.


### Retrieval profile adoption — Owner decision, 2026-10-30

The explicit Owner decision supersedes earlier opt-in/default descriptions in the historical T35/#97/#101 sections below: Balanced now uses MiniLM L6/v6; Quality uses native BGE FP32. Model weights, ordering rules, support preservation and answer-support semantics are unchanged. The original T35 mMARCO comparison remains historical evidence. The current explicit full comparison uses the no-rerank bypass as a diagnostic reference against BGE, plus the complete BGE/MiniLM selected matrix. These runs have new manifest and profile fingerprints; they are not re-executions of the historical mMARCO protocol.

The obsolete mMARCO scopes are absent from current evaluators and remain in immutable historical reports only. The no-rerank diagnostic reference may be marked nonrequired only by a bound Owner scope decision with mode `RetiredRetrievalComparison`. The evaluator preserves raw numeric statuses and distributions. BGE/MiniLM remain required, including complete support and zero rejection of answerable questions under #101. Changing profile names does not copy old publication or resource approval to a new snapshot.


### Final accepted-profile cleanup

The Owner approved the current selected measurement/cost package and merge/closure, conditional on obsolete runtime cleanup. The application exposes only Fast/E5, Balanced/MiniLM and Quality/BGE. Frozen measurement builders and deterministic reranker fixtures live under tests/support, outside application src. Historical calibration and assembly evidence is held separately; generic immutable readiness review remains supported. A clean generated dist is required before compilation so retired code cannot survive an incremental build. Runtime configuration v2 removes only the obsolete timeout; approved model settings/weights/ordering are unchanged. Canonical Docker acceptance verifies the final code; original accepted measurements require a separately reviewed compatibility proof and retain their original image/source binding.

Internal module transaction and semantic ownership are specified in [Module ownership](module-ownership.md). This adds no public Command, Read Model or contract revision.


## Operation Hold/Resume (#124)

`HoldOperation` and `ResumeOperation` use versioned, idempotent Owner Commands at
`POST /operation-runs/{id}/hold-requests` and `resume-requests`. The exact authority,
request/read-model/error contracts, real checkpoint lifecycle and seven independent
time policies are specified in [Execution control](execution-control.md).
Current production Adapters return `PauseUnsupported`; no progress value or
Workflow Hold is treated as a resumable Job checkpoint.

### Artifact display (T125)

`GET /artifacts/{id}/display` requires `GetArtifactDisplay`; `POST` on the same
route requires `UpdateArtifactDisplay`, an Owner Session and `Idempotency-Key`.
Web uses the same routes through `/api`. The POST body is a complete replacement:

```json
{"expectedVersion":1,"display":{"displayName":"فاتورة الكهرباء","tags":["البيت"],"notes":"ملاحظة نصية","classifications":["فواتير"]}}
```

All four fields are required; unknown fields are rejected. Empty name/notes and
empty lists clear values. Name is at most 200 UTF-16 code units, notes 8000;
each list contains at most 32 distinct, nonblank strings of at most 64 code units.
C0 controls other than tab/newline/CR and DEL are rejected. Order and whitespace
are preserved by the API; values are plain text, never executable HTML/Markdown.
Web renders using `value`/`textContent` only. Limits apply before persistence.
The display JSON request body is limited to128 KiB, including JSON escaping; malformed Unicode is rejected.

The response has `schemaVersion: artifact-v1`, `id`, `resourceVersion`,
`disposition`, `allowedActions` and `display`. It contains no storage key or
payload. Read is allowed in all three dispositions, including quarantined
Artifacts. Edit requires `Available`; `Deletion Requested` must first be
restored, and `Deleted` cannot be edited. Reading display never grants payload
access. Historical Artifacts without sidecar rows read as empty values.

`expectedVersion` uses the existing Artifact resource version: a successful edit
increments it once, also fencing concurrent deletion/restore/repair. A stale
version or blocked disposition returns409; malformed display returns400.
Identical identity/key/body returns the original command receipt, including its
original version, after later edits or deletion. Changing Artifact, version or
payload with the same key returns409 without mutation. Private Artifacts command
results commit atomically with the sidecar and version, covering process loss
before the Control Plane receipt completes. These are private replay receipts;
authorization audit stores action, identity and Artifact reference in the cause
chain without display text or notes.

Artifacts owns one typed `artifacts.display_records` sidecar keyed by Artifact ID,
plus private command replay receipts. No Content Descriptor, payload digest,
Execution Fingerprint, Provider/Adapter Revision or Provenance is edited.
Shared payload bytes do not share display data. Backup table discovery captures
both tables; restore imports them and applies compatible migrations. Migration
0062 extends only exact factory Web identities/grants/policies. Reduced, custom,
revoked, expiring and non-Web authority is preserved. Hermes receives neither new
action automatically; its existing `GetArtifact` response contains no display
text. Pinning and automatic deletion policy remain outside this contract.

### Artifact retention (T126)

`PinArtifact` / `UnpinArtifact` are separately authorized, versioned and idempotent
Owner Commands at `POST /artifacts/{id}/pin` and `/unpin`; body contains exactly
`expectedVersion`. The response contains `id`, `resourceVersion`, `pinned` and the
ordinary durable Command receipt. `GET /artifacts/{id}` includes the persisted
`retention` policy/classification/start/pin record. `GET /artifacts/retention-preview`
requires `GetArtifact`, accepts a 1–1000 `limit`, and reads candidate IDs,
disposition, eligibility and protection reason without mutation. Web relays these
same routes under `/api`. Hermes receives no new pin/unpin authority.

The retention contract defines
classification, protected references, 24h/30d/7d clocks, policy-only cancellation,
Owner deletion precedence, bounded reconciliation, migration compatibility and
explicit opt-in. Display tags never grant retention protection. Defaults leave
automatic policy cleanup disabled; no deployment backfills old eligibility.

## Manual review protocol (#129)

Manual review is an immutable sidecar to an existing Experiment, not an execution
mode or a Result Selection. Automated execution/evaluation remains unchanged.
`POST /experiments/:id/manual-reviews` takes `{protocol}` and approves that exact
Rubric for `purpose=OwnerReview`; the caller must explicitly be acting for the
Owner. `IntegrationFixture` is permanently marked synthetic contract evidence.
Creation never counts as a judgment. Both creation and
`POST /manual-reviews/:id/judgments` require their own granted Owner actions and
idempotency keys. Hermes receives neither action, even through an overbroad grant.
No authority, timestamp or approval supplied in request JSON is trusted.

`ManualReviewProtocol` pins a revision, Rubric revision, 1–10 criteria with concrete
value/description anchors, an explicit sample of 2–12 distinct successful Trial /
Artifact outputs, and an independent review seed plus `blinded` / `randomized`
booleans. Two sampled Variants must share an input case. The review retains the
Experiment manifest fingerprint, verified output SHA256, source Artifact IDs,
Operation/Workflow and Trial provenance, generated display order and opaque item
IDs. Each sampled result gets an independent acceptance item, each same-case
Variant pair gets a preference item, and one item of each kind is repeated under
a distinct display ID. Randomization may reverse pair orientation. Rubric changes
require a new review; the whole immutable protocol fingerprint disambiguates
reused human-readable revision labels. It does not approve a Rubric globally.

`GET /manual-reviews/:id/items/:itemId` presents the pinned rubric and ordered A/B
outputs, with source download references. Blinded presentation omits Variant,
Trial and duplicate mapping. `GET /manual-reviews/:id` is the explicit Owner audit
view with complete provenance, all judgment revisions and the report. This is
review blinding, not access isolation against the Owner inspecting their own
audit/network traffic. The existing review page renders all values as plain text,
preserves design D and keeps font/theme independent. Later comparison toggles do
not rewrite an active review's protocol. While a manual item is active the general
comparison and Selection panels are hidden, so an acceptance item is shown alone;
an explicit return control restores the comparison. Audit consistency is shown after every
item has a judgment so the UI does not cue the repeated item during review.

A judgment takes `{itemId,supersedes,decision,ratings,reason?}`. Pairwise decisions
are `A|B|Tie|Undecided`; single-result acceptance is independently
`Accepted|Rejected|Undecided`. `ratings` maps each displayed result label to every
criterion's anchor value or explicit `null` (missing). `reason` is an optional
reviewer note (at most4000 characters); omitted, empty or whitespace-only notes
are persisted as an empty string. Non-string notes are rejected. Existing notes
and earlier revisions remain unchanged; author and timestamp are always recorded.
`supersedes:null` creates the first decision; a correction must identify the current
judgment ID. A locked append in PostgreSQL rejects stale/concurrent revisions with
409 and preserves every prior value, authority and server timestamp. Command
replay recovers a domain commit even if Control Plane completion was interrupted.

The report exposes planned/judged/missing items and ratings, each repeated item's
`Agreed|Disagreed|Missing`, measured agreement numerator/denominator and nullable
rate. Comparisons use Trial identity rather than display position and include
criterion ratings. Undecided or null-rated pairs remain Missing and are excluded
from the denominator. Historical disagreements remain in the append-only audit
when a later correction changes the current rate. A preferred result may still be
rejected by its independent acceptance judgment. No overall quality score is
inferred. `qualityApproval:false` records that this protocol is never itself a
model acceptance, Promotion, Default update or DisclosureApproval.

## Operation diagnostics (#130)

`GetOperationRunDiagnostics` / `GET /operation-runs/{id}/diagnostics` is an explicit,
independently authorized, same-client Query returning `operation-diagnostics-v1`.
It has no automatic grant upgrade and no Hermes tool. Web provides an explicit
request form. The [closed contract](operation-diagnostics.md) defines field
eligibility, enums, bounded size/order, missing evidence and ADR0040 isolation.


### Growing list continuation — #131

[Public list continuation v1](list-pagination.md) defines the complete inventory,
bounds, opaque cursor, admission order, live authorization/filter behavior and
client migration. Its named envelopes and `nextCursor` supersede earlier complete-list
wording for the listed queries, including Experiment selections and Manual Review judgments.
