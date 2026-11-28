# Durable module delivery

Scope: #122 / #26 I67, I68, T06 and G07. The contract is at-least-once
observation with one logical effect per committed identity. It does not promise
one transport delivery or one process invocation. PostgreSQL is authoritative;
Redis and process memory cannot acknowledge a domain effect.

A consumer's pending state is its durable inbox when the state machine can
rediscover the source transition, retain its identity and repeat consumption
without appending another logical effect. No generic Event Bus, new Inbox table
or Event Sourcing is required for that path. The following inventory distinguishes
that protocol from dispatch, Commands and Client Events.

## Transition inventory

| Source → consumer | Durable identity and source of truth | Commit / acknowledgement | Replay, loss and old observations |
| --- | --- | --- | --- |
| Ingestion → Artifacts | Ingestion Request ID; `ingestion.requests`, Artifact ID reserved by the request | Artifacts owns acceptance/recovery transactions: Artifact, descriptor, provenance and accepted request commit together | Re-reading the request finds its original Artifact; no independent accepted-event delivery. Failed transactions expose neither half. Upload/fetch payload staging is not an accepted Artifact. |
| Execution → Artifacts / Documents / Media | Operation Run ID, Job Attempt ID and fenced lease generation; Candidate and Raw Evidence | Artifacts' transaction-bound interface adopts outputs in the same PostgreSQL transaction as Output Manifest, cache and terminal Execution state; Documents/Media validate values before adoption | A consumer cannot observe `Succeeded` without the saved manifest. Duplicate/stale attempts fail lease/cancellation checks. The existing second-output failure probe proves rollback of all output records. Payload files staged before SQL commit are not domain publication. |
| Execution → Workflow Capability step (including fan-out members) | Persisted Workflow Step Generation ID is the new Operation Run ID; existing linked IDs are preserved | Pending generation precedes Start; linking, and later saving the successful outputs to that same generation, are separate recoverable steps | Startup and periodic Workflow reconciliation re-read Operation state. A crash after Start but before linking finds the same Operation. Concurrent generation insertion must re-read the winning committed ID. Step completion cannot rewrite a terminal, Stale or superseded generation. No transient completion message is required. |
| Workflow members → fan-in | Parent Step Generation ID + declared output port; ordered member Artifact IDs | Parent generation exists before any bundle; each bundle and all its members commit atomically under Artifacts. Completing the parent generation acknowledges those saved bundles | Bundle identity is UUIDv8 derived from SHA-256 of `["workflow-fan-in-v1", generationId, port]`. Re-consumption returns the existing immutable bundle and original payload descriptor. A new generation receives different IDs. Conflicting members/media type under one ID are rejected. Concurrent staging uses content-addressed paths so a losing writer cannot replace the winner's bytes. |
| Completed Workflow steps → dependent steps / Workflow Output Manifest | `(Workflow Run, step ID, generation)` uniqueness; bound Artifact IDs | Next generation is committed before executing; final manifest and Workflow `Succeeded` commit together after checking the expected latest generations | Polling derives runnable dependencies from persisted generations. Repeated advance cannot create a second instance/generation; an old generation cannot reset the current run through the expected-generation guard. Held/terminal state remains a durable barrier. |
| Workflow Experiment step → Experiments | Step Generation ID reserves the delegated Experiment ID; an existing reserved ID remains unchanged; `experiment_created` is the consumer acknowledgement | Experiment and its complete scheduled Trials commit atomically. `experiment_created` is set only after matching Experiment creation | Repeated/competing creation uses the reserved ID and checks immutable manifest fingerprint, Origin and Client Identity. Crash before acknowledgement reopens the same comparison. The Workflow only observes its result; Experiments owns Trials/Operations. |
| Experiments → Execution | Persisted Trial ID is the new Operation Run and Command ID; a pre-existing `operation_run_id` remains authoritative | Trial `Running` is durable before Start; Operation link follows Start; all Trial outcome/evaluation/eligibility fields commit in one SQL update | PostgreSQL session advisory lock admits one comparison driver. Process death releases the lock, while `Running` remains rediscoverable, including Owner comparisons already explicitly started. Restart looks up the same Operation before Start. Infrastructure exceptions leave the intent for retry; a domain rejection or terminal Operation produces a terminal Trial outcome. Completed Trials are skipped. |
| Execution → Experiment Trial / Experiment completion | Trial ID and its Operation link; complete immutable Experiment schedule | Save terminal Trial outcome first; mark Experiment complete after all scheduled outcomes are saved | Crash before outcome re-observes the Operation; crash after outcome skips it and finishes the schedule. Trial start time, already executed count and the wall-time budget survive Running recovery. Elapsed recovery time is not a new performance-quality approval. Unstarted Owner experiments remain Planned until an explicit Command. Startup/Restore leaves active comparisons durable instead of inventing interrupted Failed outcomes or waiting for stopped Workers. |
| Workflow / Experiment cancellation → owned Operations | Parent `Cancelled` tombstone plus Operation causation/Experiment IDs; pending Execution Control Request | Parent cancellation commits before sending child control; Execution saves its cancellation request before it is considered delivered | Execution exposes an internal IDs-only owner query for active Operations without saved cancellation. Parent reconcilers join those values to their own cancelled records and retry. This also finds an Operation committed before linking, and a late pre-cancel observation after known children were acknowledged. Repeating a pending Execution cancellation returns its saved state without another Control Request/event. |
| Cancelled/superseded Workflow generation → delegated comparison / late Operation | Immutable Workflow Origin and current generation ID, persisted Stale/Cancelled generations | Experiments checks its delegating Workflow/generation through an owner query before driving Trials; Workflow cancellation/stale-generation reconciliation requests control through Execution | Polling catches delegated Experiments created after cancellation or a generation change. Old generation Operation IDs are rediscovered even after a Workflow reached a terminal state. Reopening a Workflow never authorizes an old generation's work. |
| Experiment result / explicit Result Selection → Workflow gate | Pinned Experiment ID / Result Selection ID on one Step Generation | Gate saves released Artifact ID before advancing dependents. Applying a different selection atomically appends its generation, invalidates downstream generations and clears the manifest | Polling never follows “latest selection”. Existing pinned-selection and atomic apply tests cover restart, stale downstream work, explicit reason/authority and selected Artifact availability. |
| Artifact disposition → physical deletion / cache / Retrieval visibility | Artifact ID, disposition/resource version, payload SHA, Retrieval reconciliation-operation ID | Deletion request and visibility change are durable; purge saves deletion intent before external deletion and confirms afterward; Retrieval stores reconciliation operations and activates only a built generation | Existing Artifact purge/retention, cache validity and Retrieval reconciliation tests cover repeated delete, interrupted external projection and hidden/deleted source Artifacts. The projection is rebuilt from authoritative state; its notification is not the source of truth. Owner Commands to initiate a new collection/index are separate from module-event consumption. |
| Provider/default and Security authority → new execution / promotion | Immutable revision IDs, current pointers, live Grants/Disclosure Approval IDs | Revision/default/promotion audit and pointer changes commit together; Execution resolves/validates live authority in its own admission/finalization transactions | Consumers read current authority and fixed historical revisions directly. No provider-changed event is necessary to invalidate a caller's cached grant. Historical snapshots do not approve a new default. |
| Backup/Restore → recovered module reconcilers | Backup/Restore Run, verified snapshot and destination identities | Verified restore commits typed records before re-enabling destination coordination; domain owners reconcile Execution, Workflows, Experiments and projections | ADR0041/0042 and existing real restore journeys cover the independent restore protocol. New recovery preserves Trial/Operation identities; it does not start an unrequested Owner comparison or duplicate its accepted schedule. |

Sources: `src/infrastructure/{artifacts,execution,workflows,experiments,ingestion,retrieval,providers,restore}.ts`,
`src/{workflows,experiments,retrieval,artifacts}/service.ts`,
[transaction ownership](module-ownership.md), and [local architecture](../architecture/local-platform.md).

## Distinct delivery protocols

- **Dispatch:** `execution.dispatch_intents` commits with its Job; Redis carries
  only Job/Operation IDs. `BRPOP` is destructive. Lost notifications are recovered
  from queued PostgreSQL state and redispatched. A lease/fencing check, rather
  than dequeuing a message, authorizes execution. This alone does not prove
  Workflow or Experiment consumption.
- **Commands:** `(Client Identity, command type, idempotency key)` resolves to a
  durable reserved resource ID and request digest. Saving a receipt follows the
  effect, so the owner must also deduplicate a replay after that effect. Experiment
  creation and Result Selection now use the reserved ID. Result Selection insert
  conflicts return the original immutable selection after checking its binding.
  This is a Command guarantee, not a substitute for Trial/Workflow recovery.
- **Client Events/SSE:** transition and safe projection commit together;
  event/resource version and replay cursor drive client recovery. SSE has no
  authority to complete a Job, Workflow generation or Trial.

## Failure boundaries and proof

The canonical integration suite includes the real-process delivery journey in
`tests/acceptance/module-delivery.ts` and its isolated consumer process. It uses
small ExtractDigitalPdf fixtures, production repositories, PostgreSQL, Redis, Worker and
payload storage. Fault decorators pause at actual production calls; they do not
replace persistence or Execution with mocks.

It injects a PostgreSQL failure between Experiment and Trial insertion, verifies
complete rollback and retries the same identities. It kills a live consumer with
SIGKILL before Operation creation, after its commit but before the Trial link,
and before/after saving the successful Trial outcome. The after-Operation case
also deletes the sole notification from a private Redis queue; normal PostgreSQL
redispatch recovers it. A competing driver is refused while the consumer lives.
Redelivery of the completed Job IDs does not append a second Job Attempt or
Artifact. Saved outcomes, Operation provenance and the scheduled identity survive.

Fan-in probes kill before/after parent acknowledgement, verify saved bundle
members and payload SHA, restart and consume again, then reject writes from the
superseded generation. Cancellation probes also kill after parent cancellation commits but before child control is saved, restart the reconciler, and deliver a late child after prior acknowledgements; both Workflow and Experiment tombstones cancel it before any Job Attempt. Command probes clear only the test receipt after a real
saved effect, and replay Experiment/Selection creation concurrently. Existing
canonical tests retain the independent Execution transaction/fencing/crash,
Workflow delegation/gate, Artifact deletion and Retrieval projection coverage.

Limitations: delivery relies on eventual database/Worker availability and periodic
reconciliation. An external provider with non-replay-safe submission has its own
reconciliation contract; this ticket does not authorize a second external send.
Pre-commit staging payloads, including a losing concurrent bundle staging write,
can remain unreferenced; they are not duplicate logical Artifacts and are not
silently deleted here. Integration results do not approve model quality, live
cloud access, a default or the historical readiness snapshot for new code.
