# Operation diagnostics (#130)

`GetOperationRunDiagnostics` is a Query through Platform Interface and
`GET /operation-runs/{id}/diagnostics` (Web proxy: `/api/...`). An Owner Session
and the current Catalog/Grant/policy/channel intersection must explicitly permit
the new action on every request. `GetOperationRun`, `allowedActions`, knowledge of
an ID, and a previous successful diagnosis never grant it. Grant revocation rejects
the same session immediately. Responses, including errors, use `Cache-Control: no-store`.

Diagnostics are **same Client Identity only**. ADR0040 still permits Web's existing
foreign Operation observation with empty allowed actions, but does not extend to
this Query. Missing and foreign resources return the same 404. Existing authorization
errors remain 401/403. Hermes's hard allowlist excludes diagnostics even if stored
authority contains the action. No MCP tool or adapter permission is added.

There is no schema migration and no automatic grant upgrade. The catalog recognizes
the action, but neither factory Web/Telegram grants nor any existing grant/policy/channel
are expanded. Explicit Owner provisioning must add it to all three authority sets
for the intended identity. This release does not provision it on Owner data.
The Web Operation section provides a separate ID field and a submit button. Only
submitting it calls the Query; rendering, polling and event subscriptions never do.
UI hints cannot replace server authorization.

## Version 1 closed projection

`operation-diagnostics-v1` contains only the fields below, in this construction order.
At most one latest Attempt summary and six distinct missing-evidence codes are returned;
the constructed JSON is under 1024 UTF-8 bytes for all permitted combinations.
No history pagination, arbitrary labels/messages, timestamps or free text are emitted.
New fields and new enum values require a separate disclosure eligibility review.

| Field | Allowed values and eligibility |
| --- | --- |
| `schemaVersion` | Fixed `operation-diagnostics-v1`; identifies this projection only. |
| `status` | AwaitingApproval, Queued, Running, Succeeded, Failed, Cancelled, Unknown. Public Operation state only. |
| `phase` | AwaitingApproval, Queued, Inspection, Validation, Completed, Unknown. Public phase only. |
| `reason` | AwaitingApproval, Queued, Executing, Finished, WaitingForCompatibleCapacity, CancellationRequested, HoldRequested, Held, ResumeQueued, Recovering, Reconciled, TimeBudgetExhausted, RetryScheduled, Unknown. Fixed semantic categories; stored reason messages and arbitrary codes are ineligible. Terminal state overrides stale wait reasons. |
| `lastFailure` | ValidationFailed, InputUnavailable, ExecutionUnavailable, LeaseExpired, Timeout, SourceBlocked, SourceUnavailable, InputLimitExceeded, ProcessingFailed, None, Unknown. Operation terminal error takes precedence; otherwise the latest Attempt with a non-null safe error code, ordered by generation descending. No processor/provider text. None means no recorded failure in these facts, not success. |
| `lastAttempt` | Null or `{number, status}`. Latest generation only; positive 32-bit integer and status Running, Succeeded, Failed, Cancelled, Abandoned, Held. No Attempt/Job IDs or resources. |
| `retry` | `{safety, automaticRetryScheduled}`. Safety is the stored ReplaySafe, ReconcileFirst, Unsafe or Unknown. Boolean reports a queued Job with a retry time; it is not permission, a promise of success, or a rerun command. Unknown/Unsafe/ReconcileFirst never imply safe manual replay. |
| `missingEvidence` | Fixed order: StateUnavailable, PhaseUnavailable, ReasonUnavailable, AttemptUnavailable, FailureUnavailable, ReplaySafetyUnavailable; include only applicable codes. No Attempt is normal before dispatch, pending disclosure, or a cache hit; do not invent one. |

The repository reads only state, phase, the reason's code, safe error codes, replay
classification, retry scheduling and bounded latest-generation facts in one SQL
snapshot. A closed constructor maps each value independently. Unknown values,
prototype keys, nested JSON and unexpected scalar values never pass through.
Admission capacity/runtime/asset codes collapse into WaitingForCompatibleCapacity;
processor capability-specific failures collapse into ProcessingFailed. See the
literal maps in `src/execution/diagnostics.ts` for the versioned mapping.

Not eligible: Raw Evidence, logs, SQL, argv, stack, paths/storage keys, secrets,
Provider bodies, input/output contents, settings, Worker's identity, leases,
control tokens, disclosure nonce, Artifact/Job/Attempt IDs or raw JSON objects.
The Query writes only the existing authorization audit. It does not alter Operation,
Job, Attempt, control state, version, evidence, result, or scheduling; absent evidence
and Failed remain absent evidence and Failed.

Verification: hostile synthetic secrets/paths/raw JSON and prototype keys at the
projection boundary; real HTTP/Web/Platform/PostgreSQL reads of an existing small
local failed PDF Operation, no mutation, explicit grant intersection, foreign Web
observation isolation, Hermes denial and revocation. Canonical Docker acceptance
remains mandatory; integration evidence never approves model quality.
