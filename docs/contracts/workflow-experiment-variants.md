# Workflow Variants in Experiments (#128)

A Variant is either the existing single Operation (`kind` omitted or `Operation`),
or `kind: Workflow`. Existing v1 manifests, fingerprints and reports retain their
shape and remain readable. No historical record is rewritten.

A Workflow Variant pins `workflow.definitionId`, numeric `revision`, `revisionId`,
and the exact published `definition`. It also pins `catalogSnapshotIds` by step ID,
`inputBindings` (every declared Workflow input maps to the Input Case's
`inputArtifact`), `evaluationOutput` (a declared Workflow output), and explicit
`policies` (`timeoutMs` and/or `priority`, or an empty object). These values, the
step Provider Revisions/settings, evaluation contract, selection policy and reuse
policy participate in the canonical Manifest fingerprint. The service checks the
published revision and each step's Capability/Provider binding in its pinned
Catalog Snapshot before creating the Experiment. There is no resolution of Latest.

The finite typed DAG validator checks ports, media types, dependencies, cycles and
achievable outputs. Workflow Variants allow Capability steps with explicit
Provider Revisions and empty overrides, including optional checkpoints. Dynamic
profiles, fan-out/fan-in, arbitrary nested Workflows and Experiment steps are
rejected before execution. This prohibits cyclic or unlimited delegation, including
an Experiment indirectly returning to itself. No script, loop or expression runner
is introduced. An ordinary outer Workflow may still delegate an Experiment whose
Variants are these finite Capability-only DAGs.

The current automated Workflow evaluator accepts Document IR or text/Markdown as
its declared evaluation output, for document Evaluation Targets. Supported metrics
are CER/WER (requiring text Ground Truth for every case), character/word counts and
elapsed wall duration/latency. Other metrics, including unmeasured CPU/peak memory
and ASR observations, are rejected for Workflow comparisons before execution.
Missing observations remain null. Elapsed Workflow duration runs from creation to
its final owner timestamp and includes any Owner decision wait; it is not CPU time
or an end-to-end benchmark quality approval.

Experiments owns the schedule and Trial outcomes. Workflows owns its Run, steps,
generations, Jobs through Execution, and Workflow Output Manifest. Experiments uses
only `getDefinition`, `startExperimentTrial`, `observeExperimentTrial` and `cancel`
through the Workflows service; it never reads or writes Workflow step tables. The
owner observation returns declared outputs (including adopted partial outputs on
failure), terminal Execution Outcome or a precise approval/hold waiting reason.
It never fabricates a successful Workflow Output Manifest for a partial run.

The committed Trial ID reserves its sole WorkflowRun ID before dispatch. Restart
or a lost response replays that identity and observes the existing Run; technical
attempt retries preserve the Trial and Workflow Run. SQL prevents a Trial having
both Operation and Workflow references and prevents sharing a Workflow Run between
Trials. Step operations inherit Experiment identity, per-step Catalog Snapshot and
Force Execution, so existing local runner admission, balanced repetitions and
resource reservations apply. No cache reuse is enabled. A parked Workflow cannot advance or lease an approved Job while another Trial owns the active measurement slot; Workflows observes the Experiment state and Execution admission fences parked Workflow Trial references. Manual rerun/restore of a
Trial's Workflow is rejected; a changed comparison requires a new Experiment.

Approval and checkpoint holds park a Trial with no evaluation/eligibility outcome.
`Held` and `AwaitingApproval` keep the local reservation. Explicit StartExperiment
resumes an Owner comparison; delegated comparisons remain driven by reconciliation.
Decision waiting does not consume the next active budget window. Max Trial and wall
budgets apply to the whole Workflow Trial. Starting a Trial reserves one `maxTrials` slot durably, including while it waits for approval or a checkpoint decision. The same accounting bounds mixed Operation/Workflow comparisons. Resume reuses that slot rather than freeing it or charging it twice; pending Trials beyond the ceiling are skipped. Budget reservation is separate from executed/succeeded coverage. Cancellation reaches the Workflow and
its operations, including a Run created after cancellation or recovered after a
process loss. Partial failure preserves adopted declared outputs but stays
Disqualified, with output metrics missing; these outputs cannot be selected.

A Result Selection records its Trial, Artifact, reason, purpose, authenticated
actor/authority and, for a Workflow Trial, `workflowOutput: {workflowRunId,
outputName}`. `workflowOutputName` may be supplied on the selection Command and is
required when an Artifact appears on more than one output. Wrong Run/Trial/port or
an ineligible result is rejected. The review exposes output choice and previews the
pinned evaluation Artifact through normal Download Grants. Workflow choices cannot
be promoted as single-Provider defaults. A Result Selection Gate still consumes one
explicit Selection identity and exact Artifact; subsequent selections do not move
the gate or change any Default.

Verification: focused validation/schedule/lost-response/outcome tests are in
`tests/workflow-experiment-variants.test.ts`. The existing real API process-loss
acceptance journey also compares two published local ExtractDigitalPdf →
DeriveMarkdown definitions (one with InspectPdf), twice on the same Artifact. It
kills/restarts the actual API after the Trial's Workflow and first operation have
committed, verifies four original Trials/four Runs/ten operations with no cache or
duplicates, evaluates published Markdown, persists a precise Selection and verifies
unchanged Defaults. A second real comparison expires only its DeriveMarkdown Job,
retains the adopted Document IR and proves explicit partial failure/ineligibility.
The canonical Docker acceptance command remains required, without filters.
