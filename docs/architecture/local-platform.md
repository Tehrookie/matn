# Local platform architecture

The Owner's 2026-11-01 decision keeps the existing Execution coordinator and
IDs-only Redis dispatcher, with PostgreSQL remaining authoritative. This explicitly
supersedes the original Celery baseline; see [ADR 0043](../adr/0043-local-execution-dispatch.md).
Celery is only a possible future alternative if a demonstrated problem justifies
a separate evaluation. No Celery dependency, transport switch or fallback is
introduced by documenting this decision.

The Hermes MCP executable (`src/hermes/mcp-main.ts`) exposes the existing Hermes
Adapter as a local stdio tool for an Owner-controlled agent runtime. It owns only
input validation and private client download delivery; execution, authorization,
recommendations and review records remain behind Platform Interface. Compose
supplies the dedicated Hermes credential. The registration command and its local
download mount are documented in [the installation guide](../../README.md#english); personal config and
credentials are not repository artifacts.

```mermaid
flowchart LR
  Owner[Owner browser] -->|localhost:8080| Web[Web adapter]
  Web -->|Client credential| Session[Owner session command]
  Web -->|JSON over HTTP| PI[Platform Interface API]
  Session --> Security[Security interface]
  PI --> Control[Control Plane authorization]
  Control --> Security
  Security --> AuthDB[(PostgreSQL security schema)]
  Control --> Audit[(PostgreSQL audit events)]
  PI --> Status[Platform status query]
  PI --> Ingestion[Ingestion interface]
  Ingestion --> Fetch[Fetch Broker]
  Fetch -->|DNS-pinned HTTP/S| Remote[Approved public source]
  Ingestion --> Quarantine[(Quarantine storage)]
  Ingestion --> ArtifactStore[Artifacts interface]
  ArtifactStore --> Payloads[(Content-addressed payload storage)]
  PI --> Grants[Download Grants]
  Grants --> ArtifactStore
  PI --> Disposition[Artifact disposition commands]
  Disposition --> ArtifactStore
  PI --> Execution[Execution interface]
  PI -->|resumable SSE| ClientEvents[(PostgreSQL Client Events)]
  Execution --> ProviderCatalog[(Provider Catalog)]
  PI --> ProviderManagement[Provider management interface]
  ProviderManagement --> ProviderCatalog
  Execution --> ExecutionDB[(PostgreSQL execution schema)]
  Execution -->|IDs-only dispatch| RedisQueue[(Redis queue)]
  RedisQueue --> Worker[Execution Worker]
  Worker -->|PDF, OCR, and ASR Candidate Result| Sandbox[pypdf + pdfplumber + pypdfium2 + Surya Local Quality + Paddle Local Fast + Docling + PP-StructureV3 + Whisper large-v3 sandbox; network denied]
  ArtifactStore -->|available Document IR| Correction[Document IR correction]
  Worker -->|CorrectDocumentIr; no OCR or extraction| Correction
  Correction -->|derived Document IR + rebuilt Markdown + RAG Projection| ArtifactStore
  Worker -->|atomic finalization| ExecutionDB
  Worker -->|derived Artifact| ArtifactStore
  PI --> Workflows[Workflows interface]
  Workflows --> WorkflowsDB[(PostgreSQL workflows schema)]
  PI --> Experiments[Experiments interface]
  Experiments --> ExperimentsDB[(PostgreSQL experiments schema)]
  Experiments --> Execution
  SecurityCorpus[Isolated Security Corpus runner] --> Experiments
  SecurityCorpus --> Ingestion
  SecurityCorpus --> Security
  SecurityCorpus --> Execution
  SecurityCorpus --> ArtifactStore
  Workflows --> Experiments
  Workflows --> Execution
  WorkflowReconciler[Workflow reconciler] --> WorkflowsDB
  WorkflowReconciler --> Execution
  PI --> Retrieval[Retrieval interface]
  Retrieval --> CollectionsDB[(PostgreSQL collections schema)]
  Retrieval --> Qdrant[(Qdrant vector index)]
  Retrieval --> ArtifactStore
  Retrieval --> Rerank[MiniLM Balanced / BGE Quality reranking]
  Reconciler[Deletion reconciler] --> ArtifactStore
  Status --> PG[(PostgreSQL)]
  Status --> Redis[(Redis)]
  Migrator[Migration entrypoint] --> PG
  TelegramUser[Owner Telegram client] -->|TLS outbound polling; no open port| Telegram[Telegram adapter]
  Telegram -->|Client credential| Session
  Telegram -->|Explicit approval or guarded rejection over HTTP| PI
  Telegram -->|Cursor, tracking, decision claims and audit| Redis
  TelegramUser -->|Operation ID link for status observation| Web
```

Current OCR operation follows the approved Surya/Paddle decision, transcription follows the [runtime guide](../transcription.md), and retrieval follows the approved profile roles. Numbered implementation-rationale notes below preserve original choices and do not reactivate retired engines.

## Initial module boundaries

- `src/web` owns browser presentation and the same-origin proxy. Its server-side adapter holds the Web Client Identity credential, exchanges it for a short-lived Owner session, and keeps the session token in an HttpOnly cookie. Browser assets contain neither secret.
- `src/telegram` owns the Telegram bot integration via long polling. It acts as an independent Client Identity with its own credentials (`TELEGRAM_CLIENT_CREDENTIAL`, `TELEGRAM_CLIENT_INSTANCE_ID`) and revocable Platform Grant (including `ApproveDisclosurePlan`). It validates static numeric owner user ID (`^\d+$`), enforces private chat gating, maps Telegram updates to idempotent platform commands (ingestion, workflow runs, controls: hold/resume/cancel/rerun), coalesces numerical progress after HTTP 429 while respecting retry_after, resumes tracking from authoritative Platform Read Models and namespaced Redis cursor storage (durable AOF volume, no volatile fallback), selects the digital or OCR Workflow Definition from the attachment caption (`/ocr`) without parsing PDF bytes, warns when a small Markdown projection has no text beyond renderer comments, delivers output artifacts or short-lived, unconsumed Download Grant instructions with a local URL and the same Client Identity (for outputs > 50MB) without leaking internal storage paths, and handles external Disclosure Plans in Strict Mode by rendering an Arabic disclosure card (payload sha256/size, destination, region, expected cost) and requiring explicit Owner decision via short-lived HMAC-SHA256 signed inline buttons and atomic single-use ticket consumption without free-text inference, self-approval, or secret leakage.
- `src/hermes` owns the Hermes agent channel integration. It acts as an independent Client Identity with its own credentials (`HERMES_CLIENT_CREDENTIAL`, `HERMES_CLIENT_INSTANCE_ID`) and scoped, least-privilege Authorization Grant. It executes Owner-directed operations and workflows strictly within grant, downloads artifacts, and observes progress and events. It is strictly denied `ApproveDisclosurePlan`, `SetOwnerDefault`, and `ApplyPromotion`. Rather than directly changing defaults or policies, Hermes emits structured Selection Recommendations (`SelectionRecommendationRecord`) or Owner Action Requests (`OwnerActionRequestRecord`) for explicit Owner review. Every Hermes action links to an authenticated Owner request via `causeChain`, `correlationId`, and `causationId`. In-flight grant narrowing is immediately enforced, and platform startup bootstrapping preserves runtime narrowing/revocation without privilege re-expansion.
- `src/api` owns HTTP transport for the Platform Interface. It parses credentials and session tokens, creates request context through Control Plane, dispatches Commands or Queries, and maps authorization failures to safe errors.
- `src/control-plane` owns request context and cause-chain construction, Command idempotency, authorization orchestration, response/read-model aggregation, and dispatch to the Security interface. Its status projection combines dependency observations into the Owner-visible response.
- `src/security` owns Client Identity authentication, session issuance, effective-capability calculation, revocation semantics, and the Security interface.
- `src/ingestion` owns Ingestion Request lifecycle, streamed inspection, quarantine, rejection, and the acceptance decision. It exposes neither quarantine keys nor storage paths.
- `src/ingestion/fetch-broker.ts` is the only remote-source egress seam. It resolves and validates every hop, pins the approved address for the connection, blocks non-public address space, and enforces scheme, redirect, time, and byte limits before the ordinary Ingestion acceptance path runs.
- `src/artifacts` owns Artifact disposition, deletion reconciliation, download authorization, and Download Grant consumption. Artifact, Content Descriptor, and initial provenance creation are committed with Ingestion finalization through the specification's narrow cross-module transaction exception.
- `src/execution` owns Operation Run and Job orchestration, deterministic Execution Fingerprints and Result Cache, resource Admission Control, immutable Worker Capability Snapshots and Attempt allocations/usage, durable Control Requests, bounded retry, lease heartbeat/fencing, recovery reconciliation, Candidate validation orchestration through Documents/Media contracts, Worker processing, and terminal read models. A cache hit creates a new Operation Run linked to the successful source and reuses its available output Artifacts without a Job; Force Execution bypasses lookup. PostgreSQL serializes local admission before issuing a lease, preserves 25% memory headroom for Owner services, admits one local `heavy.cpu` allocation, and ages queued priorities to prevent Background starvation. The PDF Adapters invoke pinned pypdf, pdfplumber, pypdfium2, Surya, PaddleOCR, Docling and PP-StructureV3 through a native syscall-filtering sandbox. Docling's layout and table models are build-time assets, runtime downloads and network access are denied, and its Challenger is admitted as `standard.cpu` with two CPU threads. Scanned PDF OCR is admitted as `standard.cpu`, pins operational parallelism to one, and must pass a separate parser/render/active-content/Unicode/alignment validator before finalization. The Worker never receives a storage path in its queue message.
- `src/media` owns normalized MediaFetch/MediaNormalize/Transcribe contracts, semantic Candidate checks, scoring normalization and decoder provenance policy. Adapters keep transport and engine normalization; Execution keeps scheduling and rejection/adoption control.
- `src/documents` owns the legal, engine-neutral `document-ir-v1` contract, its structural validation, immutable corrections, and deterministic Markdown and RAG projections. Raw Evidence is not part of this module or schema. It also owns the Golden Reference value objects and the per-axis comparator that decides whether a published Document IR met a Corpus case's declared expectation.
- `src/workflows` owns versioned Workflow Definitions, structural graph validation (cycle detection, typed capability contract checking, output achievability), Workflow Runs, explicit artifact bindings per step instance/generation, atomic Output Manifest creation, and restart reconciliation over the PostgreSQL `workflows` schema. A step declares exactly one `kind`: `Capability`, `Experiment`, or `ResultSelectionGate`. An `Experiment` step binds an Artifact, pins a complete Experiment manifest, and delegates the comparison to `src/experiments`; it holds only the delegated Experiment identity and owns no Trial and no Operation Run. A `ResultSelectionGate` step binds the delegated Experiment reference, pins one Result Selection identity per generation, and releases only that selection's Artifact; it is not an execution boundary and never reaches Execution. Step instances report `AwaitingApproval` and `AwaitingSelection` with explicit reason codes, so an Owner decision never appears as a generic blocked state.
- `src/providers` owns catalog read models, immutable Provider/Profile/Owner Default revisions, explicit selection precedence, eligibility filtering, and explainable exclusions. PostgreSQL holds the typed `InspectPdf` Capability, pypdf Adapter revision, local Provider revision, Capability Binding, Profile Revision, Catalog Snapshots, Platform Default, and current Owner Default pointer. A Challenger is visible in the Catalog and is selected through a Run Override or Experiment until an explicit Promotion Proposal application makes it available as a default. Runtime discovery and automatic fallback are absent.
- `src/experiments` owns Experiment manifests and their canonical fingerprints, the balanced schedule, the sequential Trial coordinator, the strictly separated Execution, Evaluation, and Eligibility outcomes, coverage and Pareto projections, and Result Selections with their server-derived authority. A Trial whose Variant requires an external disclosure is never started before a matching Disclosure Approval: its Operation Run is parked in `AwaitingApproval`, the Trial is recorded as `AwaitingApproval` with no outcome, and the schedule continues so local Variants can complete. Experiments reconciliation drives only comparisons a Workflow Experiment Step delegated, which are recorded with an `origin`; an Owner-created Experiment still requires an explicit StartExperiment Command. It also owns the document and OCR Acceptance Corpus: the exported fingerprinted Corpus Revisions, the verified binding between a declared case and an ingested document, the measured Corpus Report, and the Owner's Case Adjudications. A Corpus Report is a projection over one completed Experiment and the materializations of the pinned revision; it records measurements and never produces them. The isolated Security Corpus evaluation also lives here: canonical proof bindings tie every case to named Contract or Docker Acceptance tests over the ordinary Ingestion, Security, Execution, recovery and Artifacts seams, and the report stores only allowlisted evidence references and safe codes.
- `src/retrieval` owns Collections, immutable revisions, memberships, chunking and embedding artifact production, Qdrant index generation and active index binding (CAS), exact Embedding and Lexical space identity validation, hybrid vector and BM25 retrieval, deterministic RRF fusion with stable tie-breaking, Profile-selected MiniLM L6/v6 or BGE FP32 reranking on top 20 candidates with safe failure fallback, immediate blocking/tombstoning of removed memberships and non-available artifacts across all search modalities, physical deletion reconciliation across index generations, sync status tracking, and the `requireCurrent` search precondition.
- `src/infrastructure` owns PostgreSQL, Redis, configuration, migration, module persistence adapters, and the local file/object-storage adapter.
- `src/api/main.ts`, `src/web/main.ts`, `src/telegram/main.ts`, `src/hermes/main.ts`, and `src/execution/main.ts` are the API, Web, Telegram, Hermes, and Worker composition roots. They are the only places that choose concrete adapters and process configuration.

The [durable module delivery contract](../contracts/module-delivery.md) inventories source truth, transition identities, transaction/acknowledgement points and recovery for module consumers, separately from dispatch, Command receipts and SSE.

The [module ownership contract](../contracts/module-ownership.md) inventories the narrow Artifacts transaction interface, read seams and Shared/Media/Retrieval responsibilities. Artifacts owns all of its SQL used by ExecutionRepository; infrastructure binds its value-only interface to the finalization transaction.

## Sources of truth

- PostgreSQL is the durable source of truth. The initial slice uses `public.schema_migrations` to prove the database is initialized; later module tables live in schemas owned by those modules.
- PostgreSQL `security` tables are the source of truth for Client Identities, credential digests, Authorization Grants, and Owner sessions. `control_plane.audit_events` is the redacted authorization audit trail.
- PostgreSQL `security.authorization_policies` is the current policy input to capability calculation; `control_plane.command_receipts` is the source of truth for Command identity, typed-payload digest binding, replay result, and correlation.
- PostgreSQL `ingestion` tables are the source of truth for upload and fetch Ingestion Request state. Remote URLs are not persisted; a SHA-256 digest binds Command replay to the original URL without exposing its query data. The `artifacts` schema owns Artifacts, Content Descriptors, input provenance, payload locators, Download Grants, Artifact Disposition dates, physical deletion confirmation, and append-only deletion events.
- The named payload volume stores quarantine content separately from accepted content-addressed objects. A storage key is infrastructure-only and is never included in a Platform Interface response.
- Artifact deletion locks the shared payload record while changing disposition. It commits the logical `Deleted` state before the separately retryable physical removal, and removes content-addressed bytes only when no non-deleted Artifact refers to the payload SHA-256; provenance and logical Artifact rows remain durable. Ingestion republishes accepted bytes from quarantine after its database commit, closing the overlap where a final-reference purge began just before acceptance of the same SHA-256.
- Redis holds operational projections, not domain truth. Dispatch/cache data are disposable and recoverable from PostgreSQL. Telegram also stores its acknowledged update cursor and presentation tracking there; Compose persists these through AOF and a named volume so service restarts retain them. Workflow state is always reconstructed from Platform Read Models.
- PostgreSQL `execution` and `providers` schemas hold the durable execution and pinned-selection truth. Redis carries only Operation Run and Job IDs; duplicate delivery cannot create a second attempt after the Job has been claimed.
- PostgreSQL `providers.owner_defaults` is only a pointer to the current immutable Owner Default Revision. Each change appends a revision and Catalog Snapshot under optimistic concurrency. Selection Decisions pin the chosen Provider/Adapter/Profile revisions, effective settings, precedence reason, and all exclusions.
- The API-hosted Execution Reconciler redelivers queued dispatches and resolves expired leases from PostgreSQL truth. Replay-safe recovery returns the same Job to `Queued` with a higher-generation Job Attempt; pending cancellation instead becomes terminal. Worker heartbeat renews only the matching lease generation and cooperatively terminates the sandboxed processor when cancellation is observed.
- PostgreSQL `execution.client_events` stores the safe, allowlisted Client Event projection. Each row is committed atomically with its Operation Run transition and ordered by that resource's version; SSE is only a replaying transport over this durable truth.
- A successful PDF inspection uses the specified narrow cross-module transaction: the validated Candidate Result and separate Raw Evidence are committed with the derived Artifact, provenance, Output Manifest, and all terminal execution states. A rejected Candidate Result cannot become an Artifact.
- A successful digital PDF extraction uses the same atomic boundary to publish separate Document IR and Markdown Artifacts. The Markdown bytes are derived from the validated Document IR, and both outputs retain the source PDF and Operation Run provenance.
- The Docling digital-PDF Challenger terminates at an Adapter-owned normalizer:
  Docling's provider document and confidence details remain Raw Evidence, while
  only legal `document-ir-v1` Elements, Regions, reading order, warnings, and
  the ordinary Markdown projection cross the Platform Interface; aggregate
  confidence is never attributed to individual Text Runs.
- A successful scanned PDF OCR uses the same atomic boundary to publish separate
  Document IR and searchable PDF Artifacts. The Worker verifies the exact PDF
  bytes against the Adapter's independently validated digest; OCR sidecar text
  remains non-legal evidence and is never published.
- PostgreSQL `ingestion.recovery_attempts` and `ingestion.partial_recovery_reports` hold the durable recovery audit trail for quarantined payloads. The original quarantined payload is never overwritten or removed during recovery. Full recovery publishes an accepted Artifact and finalizes the Ingestion Request; partial recovery publishes a Recovered Page Bundle Artifact linked through `artifacts.artifact_bundles` and an immutable Partial Recovery Report without full document adoption.
- Downstream Execution steps reject Recovered Page Bundles unless their invocation explicitly opts in via `acceptPartial: true`; the Worker resolves ordered page members and creates a sandbox-validated PDF projection before invoking a PDF Adapter.
- PostgreSQL `execution.result_cache_entries` indexes only successful deterministic Operation Runs by their complete Execution Fingerprint. Lookup validates every required output Artifact and physical payload; deletion or loss invalidates the entry, while cache eviction never deletes Artifacts.
- PostgreSQL `workflows` schema (`workflow_definitions`, `workflow_definition_revisions`, `workflow_runs`, `workflow_step_instances`, `workflow_step_generations`, `workflow_output_manifests`) holds durable workflow truth. Step instance generations guarantee idempotent step execution and resume from database state without duplicate Operation Runs. `workflow_step_generations.experiment_id` is the only Experiment reference a Workflow holds and carries no foreign key on purpose: the step generation reserves the delegated Experiment identity before the Experiment exists so that an interrupted reconciliation retries the same comparison instead of creating a second one, and `experiment_created` makes the delegation itself idempotent. `workflow_step_generations.selection_id` is a real reference to an existing Result Selection.
- PostgreSQL `experiments.experiments.origin` records whether an Experiment was created by an Owner or delegated by a Workflow Experiment step, and `client_identity_id` records the identity allowed to drive a delegated comparison. `experiments.trials.operation_run_id` stays the only Trial-to-Operation-Run link, which is what keeps a delegating Workflow from owning either.
- PostgreSQL `experiments.corpus_case_materializations`, `experiments.corpus_reports` and `experiments.case_adjudications` hold the durable Corpus truth. A materialized case records the digest read back from the Artifact's Content Descriptor, so the corpus is always bound to verified bytes. Triggers make a measured Corpus Report append-only, allow publication to move only its status, and forbid any update or delete of a Case Adjudication: an anomaly is explained by appending a decision, never by rewriting one.
- Web is a projection over the Platform Interface and does not carry a hard-coded platform state.
- Compose configuration defines the repeatable local topology; environment variables only override documented local ports and credentials.

No ADR is added for T02: the Security boundary, per-client credentials, revocable grants, short-lived sessions, default denial, and PostgreSQL ownership were already decided in parent specification #26.

No ADR is added for T04: a centralized Fetch Broker, revalidation after DNS and redirects, and the existing quarantine/acceptance path were already fixed by specification #26.

No ADR is added for T05: Artifact Disposition, seven-day recovery, shared-payload safety, and physical deletion reconciliation were already fixed by specification #26.

No ADR is added for T06: fixed catalog revisions, IDs-only dispatch, sandboxed local processors, and atomic result finalization were already fixed by specification #26.

No ADR is added for T07: structured Command receipts, versioned Read Models, durable Client Events, resumable SSE, and allowlist-based redaction were already fixed by specification #26.

No ADR is added for T10: immutable catalog revisions, selection precedence, eligibility filters, explainable exclusions, and no automatic fallback were already fixed by specification #26.

No ADR is added for T11: deterministic Execution Fingerprints, new Operation Runs on cache hits, output Artifact reuse, invalidation, and Force Execution were already fixed by specification #26 and Wayfinder issue #8.

No ADR is added for T12: legal Document IR, separate Elements and Regions, explicit reading order, pinned local PDF tools, and rebuildable Markdown were already fixed by specification #26.

No ADR is added for T13: pinned local Tesseract/OCRmyPDF, `ara+eng`, operational
parallelism one, independent output safety validation, and OCR-derived Document
IR were already fixed by specification #26.

No ADR is added for T14: the pinned local PaddleOCR PP-OCRv5 Arabic Challenger,
the same OCR Candidate Result conformance boundary, explicit-only selection,
and no automatic fallback were already fixed by specification #26.

No ADR is added for T15: the pinned local Docling layout Challenger, Adapter-owned
normalization into the existing Document IR, explicit-only selection, immutable
Runtime Assets, and no automatic fallback were already fixed by specification #26.

No ADR is added for T16: the pinned local PP-StructureV3 Layout Challenger,
the ExtractDigitalPdf contract, explicit-only selection, and no automatic
fallback were already fixed by specification #26.

T30 adds an external Azure Document Intelligence branch to `src/execution`.
T31 adds `security.easy_mode_grants`, created and revoked through Owner Session
commands. The execution transaction matches a Disclosure Plan against a live grant,
records its ID, queues a matching run, and audits the decision. Other plans retain
the Strict Mode approval path. The worker checks live authority before each outbound
request and before resolving the Azure key; result finalization checks the grant
under a row lock before publishing Artifacts. Network sends hold a read lock on the
grant until the send completes. Revocation serializes with each send and the final
check, and late results stay outside the Artifact boundary.
The PostgreSQL Disclosure Plan is created in the same transaction as an
`AwaitingApproval` Operation Run, without a Job. An Owner approval transaction
checks its nonce and resource version and creates the Job and dispatch intent.
The worker's Azure adapter checks approval again, resolves the encrypted secret
only in that path, reserves a unique submission before network I/O, and audits
submit, fetch, usage, and delete. It normalizes the pinned `2024-11-30` Read/Layout
response to legal Document IR before the existing Markdown and Artifact boundary.
The PostgreSQL submission store owns the unique send reservation and durable audit.
Worker reconciliation retries deletion for known remote result IDs after interrupted
or failed runs. Usage records Azure's returned page count, and marks billed cost
unknown because the analyze response does not provide a charge.

No ADR is added for T17: sandboxed pikepdf/qpdf repair, independent re-inspection,
Recovered Page Bundles, Partial Recovery Reports, and explicit downstream gating
were already fixed by specification #26.

No ADR is added for T18: Document IR correction is a standard OperationRun producing
a derived Document IR artifact, immutable original artifacts and provenance, explicit
corrections input, and rebuild of lossy Markdown and RAG projections without rerunning OCR.

No ADR is added for T19: linear typed workflow pipelines, versioned definitions,
static contract validation, step generation artifact binding, and PostgreSQL-backed
restart reconciliation were already decided in specification #26.

No ADR is added for T20: bounded fan-out/fan-in over Artifact Bundles, durable step generations (G + 1) with selective downstream invalidation (Stale), non-rewriting history, Result Cache reuse on step restoration, declared checkpoint holds, and PostgreSQL-owned workflow branching were already decided in specification #26.

No ADR is added for T21: MediaFetch and MediaNormalize capabilities, yt-dlp (2025.04.30-1) and FFmpeg (7:7.1.5-0+deb13u1) pinned runtime adapters, the canonical standard audio format (audio/wav, mono 1-channel, 16000 Hz, 16-bit signed PCM s16le), FetchBroker SSRF validation, zero-secrets temporary 0600 auth files, and seccomp network denial for normalization were already decided in specification #26.

Local transcription uses the approved Whisper large-v3 runtime; see [operating contract](../transcription.md).


No ADR is added for T24: immutable Collection Revision and Membership, rebuildable Chunk Set and Embedding Set artifacts, physical Index Generation in Qdrant (v1.13.4), atomic Compare-And-Swap (CAS) active index binding, exact Embedding Space identity locking (intfloat/multilingual-e5-small, passage: / query: prefixes, 384 dimensions, Cosine metric, 512 token ceiling), and strict rejection of any space mismatch were already decided in specification #26.

No ADR is added for T25: hybrid retrieval, BM25, RRF fusion, top-20 mMARCO reranking, and trace redaction were pre-decided in specification #26.

No ADR is added for T26: collection reindexing, isolated index generations, atomic Compare-and-Swap (CAS) binding, immediate logical tombstoning across search modalities, and physical deletion reconciliation were already decided in specification #26.

No ADR is added for T27: reproducible local experiments comparing variants (Tesseract vs PaddleOCR), immutable manifests with canonical SHA-256 fingerprints, balanced Latin-square scheduling, strict sequential execution (concurrencyLimit=1) to prevent local performance measurement collisions, independent trials linked to Operation Runs with internal technical retries, separation of execution/evaluation/eligibility outcomes with explicit nulls and missing value tracking, slice aggregations without implicit overall scores, and contextual result selections requiring explicit reasons without mutating catalog defaults were already decided in specification #26.

No ADR is added for T28: three-result Web review UI with side-by-side invoice content, metrics, resources, cost, warnings, and review steps; independent default-on blinding and randomization controls separated from font and theme settings; explicit Pareto front and ranked objectives display without implicit overall scores; dual UI and server-side eligibility enforcement; contextual Result Selection recording only for specific successful outputs with mandatory reason, optional notes, and server-derived authority from the authenticated Client Identity acting within an Owner Session without default mutation were already decided in specification #26.


## T29 Promotion Proposal

`src/experiments/promotion.ts` evaluates explicit, revisioned Promotion Gates against a completed Experiment and its saved Result Selection. `experiments.promotion_proposals` stores the complete immutable gate decision and evidence. `src/providers/service.ts` handles a separate confirmed default-change Command, while `src/infrastructure/providers.ts` rechecks provider eligibility and atomically appends an Owner or Platform Default Revision, Catalog Snapshot and `experiments.promotion_applications` audit record. The current Catalog Snapshot pointer moves in the same transaction. `src/control-plane/platform-interface.ts` authorizes proposal creation and each default scope independently. Selection resolves a promoted Challenger as an ordinary provider only after an application exists. Result Selection and Experiment history remain unchanged.

No ADR is added for T29: explicit Promotion Gates, independent default Commands, immutable revisions and override audit are decisions already specified in #26 and #55.

## T32 Experiment Step and Result Selection Gate

A Workflow `Experiment` step reserves a delegated Experiment identity on its step
generation, then creates the Experiment through the Experiments interface with an
`origin` of kind `WorkflowStep`, and waits. Experiments reconciliation picks up
delegated Experiments in `Planned` or `AwaitingApproval` state and interrupted `Running` comparisons (including explicitly started Owner comparisons), then runs or observes their original Trials;
the Workflow only reads the resulting state. An external Azure Variant enters
`AwaitingApproval` with its Operation Run parked, so no Job and no outbound request
exist until the Owner approves the recorded Disclosure Plan, while the local Variant
of the same Experiment completes on schedule. The parked Trial is resumed on the same
Operation Run, never replaced, and the Experiment keeps its local-runner reservation
until it reaches a terminal state.

A `ResultSelectionGate` step binds the delegated Experiment reference through the
DAG, waits in `AwaitingSelection` with reason `result_selection_required`, and on the
`ApplyResultSelection` Command appends a generation that pins exactly one
`selectionId` and releases exactly that selection's Artifact. Applying another
selection cancels the previous consumer, marks it `Stale`, and clears any completed
Output Manifest. The gate never follows a newer selection implicitly, and a terminal
Workflow Run is not reopened; continuing requires a derived Workflow Run.

## T33 Document and OCR Acceptance Corpus

`src/experiments/corpus.ts` holds the Corpus value objects, the revision validator and the
report builder; `src/experiments/corpus-catalog.ts` holds the exported revisions
`document-ocr-corpus/extract-v1` and `document-ocr-corpus/ocr-v1`. Each revision declares
one Capability because an Experiment compares one evaluation target, and a Promotion
Proposal calibrates against the revision of its own Capability.

A Corpus Revision is a frozen declaration with a canonical SHA-256 fingerprint over its own
content. What an installation adds to it is durable: the verified case-to-document binding,
the measured report, and the adjudications. The report is derived from one completed
Experiment whose Input Set revision is the Corpus revision token, and it re-checks that each
materialized case appears as an Input Case carrying its case revision, its slices and its
Golden Reference text; an Input Case that quietly drops any of those makes the report
`InsufficientCoverage` rather than measured.

Quality axes stay separate. The report publishes CER, structure, reading order, tables, PDF
safety and recorded resources per slice and never combines them; resource usage is three
separately named metrics, because milliseconds and bytes cannot be averaged. Reading order
is measured as order fidelity rather than character error, so wrong order is distinguishable
from wrong characters, and it is graded rather than gated because the platform has no basis
for inventing a pass mark. PDF safety holds correctness expectations only: page count, and
that a searchable PDF was published — active content, rendering and the Unicode text layer
are enforced by the Execution validator, so a Succeeded Trial with that output is the
evidence. A Corpus Report also publishes the axes its revision declares, so a declared axis
with no measurement is named instead of disappearing.

Coverage is a risk matrix, not a number: a critical risk needs two independent materialized
cases with two distinct Content Descriptors and two eligible Trials, where two cases sharing
one document are recorded as a Blocking anomaly rather than counted twice. Platform Default
evidence comes from the Operation Runs that executed the Capability's current Platform
Default revision, whether they reached it by precedence or by pinning it explicitly in a
Variant, so a Challenger revision or an Owner Default run can never be claimed as
calibration. Verdict precedence is fixed and every reason keeps its evidence: coverage
shortfall first, then Blocking anomalies, then anything still awaiting adjudication.

The T29 calibration gate is re-grounded on this resource. `corpus_report` admits only a
published report whose pinned revision matches both the policy and the comparison, whose
Capability is the one being promoted, and whose verdict is `Valid`; `baseline_calibration`
requires at least two runs that the policy names and that report records as eligible
Platform Default runs. Both fail closed with the reason in their evidence string, so an
absent, unknown, Draft, mismatched or unverified report can never be read as calibration.


## T35 Retrieval Acceptance Corpus

`src/retrieval/acceptance-corpus.ts` owns the exported Retrieval Corpus Revision and the
retrieval-specific benchmark manifest, runner, evaluator, and promotion guard. The runner
calls the ordinary Collection read/search interfaces with `requireCurrent`; it does not
bypass the Collection service or create a benchmark-only search implementation.

The Retrieval Corpus Revision pins authored document bytes and SHA-256 digests, Document Revisions,
Collection Memberships, the Collection Revision, questions, graded chunk judgments,
acceptable answers, and holdout flags. The small PR corpus contains exactly 20 questions
covering every Arabic/English/CrossLingual and answerable/no-answer combination, with four
holdouts. Its canonical fingerprint changes with any of those values. The benchmark
binds IDs assigned by ordinary ingestion and Collection membership commands to a separate
materialized revision after verifying each authored document digest; the exported fixture
revision stays immutable. Validated `application/json` Document IR fixtures can enter the
existing Collection service without a benchmark-only ingestion path. The comparison runs
`Balanced` without rerank against `Quality` with T25's exact pinned mMARCO
model/revision and top-20 stage under one immutable warm, serial resource protocol.
It performs one unmeasured warm-up per variant, defaults to three measured repetitions,
and rejects repetition counts below two.

Evaluation first applies eligibility gates for hit provenance, exact Embedding Space,
current verified reindex, and deletion leakage. It then reports Recall@k, MRR, nDCG@k,
acceptable-answer rate, no-answer false positives, latency percentiles, and resource
percentiles as separate axes. Holdouts are measured but excluded from calibration
summaries and promotion value comparisons. Reports cannot mutate defaults: promotion is a separate explicit Owner action
requiring independently calibrated quality and resource gates from that report plus
demonstrated quality value over the no-rerank baseline.

No ADR is added for T35: immutable Corpus revisions, fixed-resource comparison protocols,
independent quality/resource axes, holdout calibration, explicit promotion, and rerank
remaining off by default were already decided by specification #26 and T25–T27.

## T36 Security Corpus and safety gates

`src/experiments/security-corpus.ts` owns the immutable `security-acceptance/security-v1`
declaration, serial evaluator, fail-closed gate aggregation, and redacted
`security-acceptance-report-v1`. `security-corpus-proofs.ts` binds each canonical case
to named executable Contract or Docker Acceptance proofs. `scripts/run-security-corpus.mjs`
runs those lanes and converts only observed test identities and statuses into proof records;
child stdout/stderr is discarded. No alternate fetcher, sandbox, finalizer or deletion path
is introduced.

The revision contains 24 generated-ephemeral cases. Hostile payloads and canary secrets are
never Corpus records. Each case forbids external disclosure and persistence of adversarial
payloads, resolved secrets and raw logs. Evidence that crosses into a report is limited to
an allowlisted kind, opaque reference ID and safe outcome code. Executor exception text is
replaced by `executor_failed`; it is never copied to the report.

Security gates are boolean eligibility invariants, not quality axes. A failed case makes the
report `Invalid`; a missing case makes it `Incomplete`; `Skipped` and `FlakyQuarantined`
are invalid because security and data-integrity gates cannot be bypassed. The runner fixes
`concurrencyLimit: 1` and executes cases serially so hostile fixtures are isolated from one
another. Archive cases currently prove the closed boundary by requiring unsupported archive
media to remain rejected; bounded decompression tests are required before archive ingestion
can ever be accepted.

The Owner-facing full run is `npm run security:corpus`: Contract proofs run first and
the canonical Docker acceptance lane supplies the cross-process proofs. Its report cannot
be `Valid` when a bound proof is absent or failed. `npm run test:security-corpus` remains
the fast deterministic regression suite; `--contract-only` deliberately yields an
`Incomplete` report rather than bypassing Docker-backed gates.

No ADR is added for T36: isolated Security Corpus data, fail-closed gates, independent
critical-risk cases, no flaky quarantine and redacted evidence were already fixed by
specification #26.


Telegram disclosure decisions use an atomic Redis claim owned by the original Telegram
update ID and Platform command idempotency for crash recovery. Rejection checks the plan
nonce and operation version under database locks. Durable safe-code audit writes precede
dispatch and acknowledgement. Web may observe Telegram Operation Runs through the official
read model without acquiring foreign command or download authority (ADR 0040).

Hermes also exposes an executable local JSON Lines bridge: the Owner-controlled
runtime writes tasks to stdin and receives token-free outcomes on stdout. The
bridge calls the same Platform HTTP interface and carries causal context into
platform authorization/audit. Event following uses the bounded JSON form of the
existing event query and official read-model recovery; execution, disclosure,
resource admission, and Workflow coordination remain owned by the platform.
This repository ships the bridge, not an external Hermes engine or Internet
transport. Migration upgrades preserve all narrowed Hermes grants.

## Verified Consistent Backup

The platform provides a verified consistent backup subsystem (`src/backup/service.ts`,
`src/infrastructure/backup.ts`) accessible by the Owner through the Web interface and
Platform Interface (`CreateBackup`, `GetBackup`, `ListBackups`).

The backup takes a consistent relational snapshot in PostgreSQL within a single
`REPEATABLE READ` transaction after acquiring a payload table protection lock,
exporting typed SQL data, JSON tables, and applied migration files. Secrets and pins
are captured in that transaction. Physical GC takes a conflicting table lock before
locking a payload; pins become visible before the snapshot releases protection.
Concurrently, live payload objects referenced by the snapshot are pinned in
`artifacts.backup_payload_pins` to guarantee that concurrent artifact purging or garbage
collection does not physically remove payloads while copying is underway. If an artifact
is purged during a backup, its logical state transitions to `Deleted` while physical file
removal is deferred until the pin is released or expires.

Encrypted platform secrets (`security.encrypted_secrets`) are included in the backup as
AES-256-GCM encrypted envelopes. The recovery key is verified at backup creation time,
but is never stored on disk, never placed in the manifest, and never exposed in responses.
A cryptographic integrity manifest (`manifest.json`) records schema version, application
version, file checksums, live payload digests, and explicit subsystem exclusions (Redis,
Qdrant, staging, quarantine, worker temporary spaces). Post-creation physical verification
inspects every file on disk; a backup is only marked `Completed` if all verification
checks pass. Pins are unconditionally released upon completion or failure (ADR 0041).


Backup leases renew during file copying/verification. Content verification streams
all inventoried files, rejects extra entries and symlinks, and removes failed partial
archives. SQL data import is intended for an isolated database initialized with the
bundled migrations; Docker acceptance checks that every captured table can be loaded.
Owner requests cannot select arbitrary filesystem destinations. The snapshot lock
briefly delays payload writes/physical GC but is released before copying files.

## Verified Restore and Execution Reconciliation

The platform provides a verified restore and execution reconciliation subsystem (`src/backup/restore-service.ts`,
`src/infrastructure/restore.ts`) accessible by the Owner through the Web interface and Platform Interface
(`RestoreBackup`, `GetRestore`, `ListRestores`) as well as the pre-boot CLI (`scripts/restore.mjs`).

### Clean Isolated Destination
Restoration never performs an in-place merge into an active running database. It operates on a clean, isolated
destination:
1. Applies schema migrations (`database/migrations/*.sql`) lexicographically, tracking them in `public.schema_migrations`.
2. Restores typed records, sequences, and foreign key relations from `database/snapshot.sql` in a single transaction, verified against `database/tables.json`.
3. Validates and copies content-addressed payloads into `PAYLOAD_STORAGE_ROOT`, strictly enforcing path containment.
4. Restores and validates encrypted secrets in `security.encrypted_secrets`, verifying live decryption with the Owner-provided recovery key without ever logging or leaking the key.

### Quarantine Protocol for Damaged or Missing Payloads
If a payload file in the archive is missing or fails checksum/size verification:
- The relational records are preserved and the overall database restore continues.
- Affected artifacts referencing the corrupted hash are quarantined in `artifacts.quarantined_artifacts`.
- The artifact disposition is **never** falsified to `Deleted`. `Deleted` represents intentional lifecycle tombstoning, not storage defects.
- Quarantined artifacts are blocked from download grants (`artifact_quarantined`) and excluded from vector indexing, while exposing a structured repair path (`/ingestion-requests/{id}/recovery-attempts`).

### Execution Reconciliation & Lease Fencing
Transient state from Redis or Qdrant is never treated as authoritative:
- **Lease Fencing**: Clears all active lease tokens (`lease_token = NULL`, `leased_until = NULL`) on running/leased jobs.
- **Replay-Safe Reset**: Resets replay-safe jobs with remaining attempt budget and valid deadlines to `Queued` (`lease_generation + 1`).
- **Failure & Cancellation**: Marks expired or non-replay-safe jobs as `Failed` with `lease_expired`, and cancels pending control requests.
- **Unfinalized Results**: Transitions runs with validated candidate results and output manifests to `Succeeded`.
- **Outbox Redispatch**: Redispatches durable pending job messages from `execution.dispatch_intents` to Redis.
- **Workflow & Experiment Resumption**: Reconciles unblocked workflows and trials.

### Projection Rebuilding
- Rebuilds Qdrant vector collections and binds active indices (`collections.active_index_bindings`) directly from PostgreSQL records and intact artifact payloads, skipping quarantined items gracefully. (ADR 0042).

### Restore control and recovered runtime

The Restore runtime factory scopes Artifacts, Execution, Workflows, Experiments and Retrieval to the isolated PostgreSQL/payload/Redis/Qdrant destinations. Restore audit records and command receipts use the separate migrated control database. PostgreSQL/empty-payload locks protect destination creation. Canonical Execution reconciliation rebuilds status/phase and Client Events; Qdrant generations and active bindings are rebuilt from verified payloads, with explicit adapter failures preventing readiness. Target API/Workers start only after `Completed`, using restored PostgreSQL read models. Verified binary Artifact repair clears quarantine without altering lineage or disposition.

### Comprehensive acceptance and readiness (T42)

```mermaid
flowchart LR
  Owner[Owner on WSL] --> Runner[Canonical Docker acceptance runner]
  Runner --> Topology[Isolated real Platform topology]
  Topology --> Journeys[Existing Platform Interface journeys]
  Journeys --> Reporter[Safe Node test event reporter]
  Reporter --> Events[Host events.jsonl]
  Runner --> Stages[Preflight build startup cleanup results]
  Events --> Readiness[Readiness gate reducer]
  Stages --> Readiness
  Readiness --> Report[Host JSON and Markdown report]
```

The runner pins the environment and source/contract/image-definition revisions and
persists results outside the disposable Compose project. Failure dominates coverage
gaps; every critical gate remains individually visible. Domain reports and their
independent quality/resource/slice axes are evidence rather than readiness averages.
External and channel fixtures identify their verification limits. No new HTTP route
or processing authority is introduced by the reporting layer.


## Approved retrieval profile adoption — 2026-10-30

Explicit Owner decision: Balanced is the Platform Default and uses hybrid E5/BM25/RRF followed by independent multilingual MiniLM L6/v6; Quality uses the same retrieval followed by native BGE FP32. Fast retains E5 vector search without reranking. Each request uses at most one reranker; explicit bypass returns upstream results, and failures warn without substituting another model. There is no separate QualityBGE/QualityMiniLM choice. New profile IDs/revisions preserve historical traces.

Historical T25/T35 descriptions above refer to the former no-rerank/mMARCO comparison. Its original evidence remains unchanged. Current explicit quality collection retains a no-rerank override as a diagnostic reference plus the full approved BGE/MiniLM matrix; it is not a new execution of the historical mMARCO protocol. Original comparison readiness gates become diagnostic under the bound Owner scope decision; approved selected-model support and current measurement/publication checks stay required.

Unused mMARCO weights, download and loader are removed from the new image. Both selected adapters retain the unchanged shared pair-scoring function in `rerank_scoring.py`. Existing images with running or reproduction consumers remain retained; model exclusion from the new image does not imply deleting their layers.

### Authenticated Worker Control (#123)

Worker orchestration depends on the internal [Worker Control contract](../contracts/worker-control.md).
Local composition owns database/queue/storage and provisions an independent Worker
Client Identity and rotatable credential for each process start. One immutable
Capability Snapshot is registered at startup; current capacity observation is
separate. Attempt-scoped ExecutionContext resolves opaque Artifact references,
bounds staging, validates Candidate publications and preserves atomic adoption
and lease/cancellation fencing. No public API, remote transport or Owner authority
is added; Runtime Assets remain offline.
The local trust boundary remains the composition root/host; this seam makes its
consumer contract location-neutral without pretending process isolation from its
own database-owning composition root.
