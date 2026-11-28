# Execution Hold, checkpoints and independent time bounds (#124)

The Owner commands `HoldOperation` and `ResumeOperation` use
`POST /operation-runs/{id}/hold-requests` and `.../resume-requests`. Both require an
Owner Session, the explicit action in the current Catalog/Grant/policy/channel
intersection, `Idempotency-Key`, and `{expectedVersion, reason}`. Replaying the same
command returns its persisted receipt; changing its body conflicts. Authorization
is checked again on replay. A domain Control Request is keyed by Command ID, so a
crash between its commit and receipt persistence cannot repeat its effect.

`PauseUnsupported` (HTTP 409) rejects an Adapter revision that does not explicitly
declare a compatible checkpoint protocol, including every installed production
OCR/ASR/PDF/Media Adapter. This rejection changes no Job, Attempt, Control Request,
resource version, lease or processor. Rejection receipts and security audit remain
durable. No production model or default becomes resumable through this change.

A supported running Job accepts a durable pending Hold. Heartbeat/observeControl
returns `Hold`; the processor continues until it can provide actual resumable
state. Progress never creates a checkpoint. Result adoption is fenced while Hold
is pending. A supported processor calls `ExecutionContext.checkpoint` with its
explicit schema ID/version and bounded state. Execution rechecks Identity/Grant,
lease token/generation, Attempt, cancellation and time bounds; verifies the state;
enforces its declared bounded JSON Schema (closed required scalar fields; unsupported schemas fail closed); saves and verifies durable content-addressed bytes outside Attempt scratch; then
commits checkpoint lineage, terminal **Held Attempt**, **Held Job** and applied
Control Request in one transaction. A storage failure or stale fence leaves no
Held claim or partial Output Manifest. Unreferenced promoted bytes after an
aborted transaction follow the same retention rule as other unadopted payloads;
this feature does not delete shared objects.

Operation Run remains nonterminal `Running` while its Job is Held. The explicit
`executionControl.state` distinguishes `Active`, `HoldRequested`, `Held` and
`ResumeQueued`, with `pauseSupport: Checkpoint | PauseUnsupported` and filtered
allowed actions. Safe Control Client Events and fixed messages disclose no state
contents, storage keys, credentials, lease tokens or Worker paths. Workflow Hold
between steps remains a separate contract.

Resume checks exact schema/version, payload size/SHA256, a fingerprint of the
checkpoint metadata, originating Held Attempt/generation and compatibility with
Operation/input ID and digest, Execution Fingerprint, settings, Provider/Adapter
revision, runtime/assets and frozen protocol. Missing/corrupt/incompatible state
returns `checkpoint_invalid` without dispatch or mutation. It queues the **same
Job**, with the existing durable dispatch intent. A new lease and Attempt retain
`resumed_from_checkpoint_id`; the original Attempt/checkpoint remain unchanged.
The new Context verifies the payload again under its lease before staging or
publication is enabled. The Adapter validates its own state semantics before
continuing processing. Restart cannot silently fall back to fresh processing.

Cancellation wins any later write through the common fence. It cancels Held or
queued Resume immediately, and a running processor observes it through Control.
Pending Hold is superseded on cancellation, retry or terminal failure. A save
that commits first may retain a Held checkpoint followed by Cancellation; it
cannot publish results. A cancellation that commits first blocks save/resume.
Success versus Cancellation retains the existing single atomic adoption rule.
Non-ReplaySafe external work cannot checkpoint, retry or acquire a new submit
through these commands. Existing unknown-external-outcome reconciliation remains
in the Azure/cloud brokers.

## Independent time policies

| Bound | Meaning and retained/default value | Enforcement |
| --- | --- | --- |
| Lease Start Timeout | 120 s to start an issued lease; queue waiting is excluded | Current claim/start is atomic. Legacy unstarted Leased Jobs return to scheduling at the independent start bound, capped by lease expiry. |
| Lease TTL | 120 s, renewable; existing explicitly shorter Control leases remain supported | Persisted Job bound caps issuance/heartbeat; renewal cannot renew execution or Job budgets. |
| Attempt Execution Timeout | Fixed absolute deadline per Attempt; existing processor bounds: pypdf 35 s, Fast OCR 180 s, Surya 3600 s, local ASR/normalization 300 s, fetch 120 s, Azure 23 h, cloud 690 s; derivation 60 s | Persisted deadline; Worker abort timer, Control staging/publication fence, heartbeat and reconciler. Fresh resumed Attempts get a new execution bound, with unchanged Job/elapsed bounds. |
| Provider Operation Timeout | Provider/protocol-specific, independent of lease: Azure HTTP 30 s/remote poll 23 h; cloud HTTP 90 s/async poll 600 s; local processor budgets above remain unchanged | Existing Adapter request/operation timers, remote handles and reconciliation; no duplicate submit on an unknown outcome. |
| Cancellation Grace Period | Fixed 5 s after SIGTERM/SIGINT; the persisted policy accepts this implemented value only | Sandbox forwards the signal to its processor group, then escalates to SIGKILL after grace. Timeout promises settle after actual child exit. Database fencing takes effect before physical exit. |
| Job Deadline | Absolute `created_at + 24 h` | Claim, Control, staging/publication, heartbeat and reconciliation; Hold/Resume/renewal do not extend it. |
| Elapsed Retry Budget | Separate persisted Job interval, default 24 h, independently reducible and capped at 24 h; includes queue/backoff/held time | Claim, retry scheduling/backoff, Control and reconciliation; exact boundary is exhausted, with `elapsed_retry_budget_exhausted`. |

Technical failure count excludes Held Attempts; lease generation still increases
on every Attempt. At most three technical attempts and existing exponential
backoff/ReplaySafety remain in force. `attempt_execution_timed_out` distinguishes
the Attempt deadline from an Adapter's `processor_timed_out` and Job deadline.
No duration estimate is fabricated: Read Models return
`estimate: {status: "EstimateUnavailable"}` until an actual estimate exists.

The synthetic counter is a test-only real child process in
`tests/support/checkpoint-counter.ts`; it computes and serializes real continuation
state through Control, exits, and a new process restores that state. Its isolated
Adapter/catalog exists only in the acceptance database. It proves the protocol,
not model resumability or quality. Canonical Docker acceptance remains required.
