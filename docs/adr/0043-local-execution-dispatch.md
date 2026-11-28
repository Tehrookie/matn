# ADR 0043: Keep the current Execution coordinator and Redis dispatcher

Status: Accepted by Owner, 2026-11-01.

## Context

Specification #26 originally named Celery with Redis as the local baseline
(implementation decisions I69/I70). The actual application coordinates durable
Jobs and Job Attempts in Execution, stores their authoritative state and leases
in PostgreSQL, and sends IDs-only dispatch messages through Redis lists. The
retained canonical acceptance verifies that implementation's tested recovery,
fencing, cancellation and finalization behavior. Audit gap G08 recorded the lack
of an explicit decision replacing the original technology choice.

## Decision

The Owner explicitly chose to retain the current implementation:

> نحتفظ بالحل الحالي ونوثقها لو مستقبلًا نبي نجرب نضيف Celery مستقبلًا كخيار بديل لو ظهرت مشاكل مع الحل الحالي

Recorded Owner decision.

- Keep the current Execution coordinator, Node Worker and Redis dispatcher.
- PostgreSQL remains the authority for Job/Attempt identity, leases, state,
  dispatch intent and reconciliation. Redis is a replaceable transport, not
  proof that work completed.
- Preserve IDs-only messages, existing authorization and resource constraints,
  fencing, atomic adoption and recovery behavior. This decision does not waive
  G07's event-delivery proof or G05's Worker Control/identity requirements.
- Do not install Celery, change the task protocol, run a comparison, add a new
  selectable production transport or enable automatic fallback for this decision.

## Future alternative

Celery remains a possible alternative if a reproducible problem or concrete
requirement justifies investigation. A future ticket must name that trigger,
compare the current solution and candidate under the same pinned conditions, and
verify duplicate/lost delivery, restart, retries, cancellation, authorization,
resource admission and atomic result adoption against the same domain contracts.
It must retain failures and obey the experiment cleanup register. A comparison
does not itself approve migration, deployment or a new default. No such experiment
is started or required to close the present specification.

## Consequences

I69/I70's technology choice and G08 are explicitly superseded. No runtime bytes,
dependencies, image or behavior change here, so this documentation decision does
not require a new Docker acceptance run or create new readiness evidence. The
original #26 text and historical references to Celery remain preserved. Current
architecture documentation links here; the retained 23 Passed and 9
AcceptedForCurrentUse still bind their original sources and snapshots.
