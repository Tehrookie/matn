# Internal Worker Control

Issue #123 introduces an internal, location-neutral TypeScript seam in
`src/execution/worker-control.ts`. It does not publish an HTTP API or add a remote
transport. Composition roots own PostgreSQL, Redis, storage and configured cloud
brokers; Worker logic and processor Adapters receive only contract values and
Attempt-local paths. The coordinator and IDs-only Redis transport remain as
accepted in ADR0043.

A trusted local composition root provisions a fresh `Worker` Client Identity,
random 256-bit credential and minimal Worker Authorization Grant for every process
start. `WORKER_INSTANCE_ID` is an operational label; the actual Instance ID appends
a fresh UUID. Only the credential digest is persisted. Credentials stay in memory,
never in Jobs, dispatch messages, argv, snapshots, audit or logs. Provisioning does
not require another Owner secret and is unavailable through Worker Control.
`rotateWorkerCredential` is a trusted maintenance operation that revokes old
credentials; existing handles fail closed and a newly bound Control uses the same
Instance/Snapshot. Revoking its Identity, credential or Grant prevents further
claims and data/control operations. The coordinator recovers abandoned leases.
This in-process seam does not isolate a compromised host/composition root or
grant Worker code the ability to maintain credentials or Owner permissions.

`register` authenticates the Instance and records one immutable Capability Snapshot
containing runtime, Adapter revisions, Runtime Assets, Resource Classes and static
capacity. It is sampled once at process start; current availability and its
observation timestamp are sampled separately before each claim. New runtime/assets
require restarting into a new authenticated Instance, retaining the old snapshot
and Attempt history. Re-registering changed capabilities for the same Instance is
rejected. Admission loads the registered snapshot itself, matches all requirements
before leasing and preserves memory headroom and existing allocation limits.
Runtime Assets remain pinned and offline; this feature downloads no models.

`claim` authenticates before receiving a notification and inside the claiming
transaction. It returns a public WorkerClaim and ExecutionContext, never a storage
key, database object or arbitrary Artifact lookup. The Context closes over the
server's claim and binds Identity/Grant, Instance, Attempt, lease token and
generation. Client-supplied claims, timestamps or capability changes cannot replace
that binding. Heartbeats use server time and the configured lease duration.
Grant/credential/Identity authorization locks serialize revocation with mutation;
final adoption repeats authorization and existing lease/cancellation/disclosure
fences in its transaction. An internal repository call without the bound Worker
principal cannot mutate an authenticated Attempt even if it knows its lease token.

ExecutionContext provides:

- `stageInput(reference, fileName)`: resolve only that Attempt's opaque input or
  ordered Bundle member references; recheck Artifact availability, exact size and
  Content Descriptor digest. Stage a new file in its private workspace, rejecting
  traversal, existing files and symlinks. Arbitrary Artifact IDs are not references.
- `stageOutput(bytes | {path})`: stage a Candidate payload in Attempt quarantine,
  compute its size/digest and return a fresh opaque reference. File sources must be
  regular, nonsymlink files confined to this workspace. Aggregate staged bytes
  cannot exceed the Attempt's allocated temporary storage; structured publication
  buffers are additionally bounded by 64 MiB (512 MiB for the sandbox-bounded
  searchable PDF) and half its memory allocation. Staging/publishing is serialized
  within each Context so concurrent calls cannot exceed the aggregate allowance.
  At most 32 input/output staging files may be created over a Context's lifetime,
  including empty payloads. File opens are nonblocking before regular-file
  verification, so FIFOs/devices cannot hang staging while holding a lease lock.
- `heartbeat`, `observeControl`, `beginValidation`, `rejectCandidate`, `failAttempt`
  and `publishCandidate`: only for the authenticated fenced lease. Cancellation and
  stale leases stop further input/output access. Failure diagnostics retain their
  existing private Raw Evidence policy.
- `publishCandidate`: resolve only this Context's staged references, verify actual
  payload size/digest, validate semantic results and the declared ports/media types,
  and check derived Markdown/RAG/transcript outputs and OCR evidence before payload
  promotion and atomic adoption through Artifacts. Reused content-addressed objects
  are rechecked for size/digest after promotion too; existing corrupt bytes cannot
  bypass validation through deduplication. Candidate validation never
  creates a partial Output Manifest. The repository retains atomic
  Job/Attempt/Operation/Artifact/Provenance/Manifest adoption and cache behavior.
- `checkpoint` / `restoreCheckpoint`: the [Execution control contract](execution-control.md)
  defines bounded durable state, schema/integrity/compatibility verification and
  fenced save/resume. No installed production processor declares this support;
  unsupported calls still fail closed. Real test-process proof does not imply
  OCR/ASR resumability. Workflow Definition step checkpoints remain separate.
- `close`: discard this Context's unadopted quarantine and private scratch. Accepted
  content-addressed payloads and shared Runtime Assets are not deleted.

Safe authorization audit records only Identity/Grant IDs, Instance cause chain,
Worker action, time and outcome. No input/output contents, credential, storage
path or user-supplied diagnostic is included. Existing Owner APIs and capability
contract revisions are unchanged. Migration 0060 leaves historical unauthenticated
Attempt rows intact and binds new Worker Attempts to Security identities/grants.

Real verification is in `tests/acceptance/worker-control.ts`, invoked by canonical
Docker acceptance, alongside existing crash/cancellation/cache/atomic adoption,
Media, offline runtime and backup/restore coverage. Unit processor fixtures are
not evidence for the Control authorization boundary.
