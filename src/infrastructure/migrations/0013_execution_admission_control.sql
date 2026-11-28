ALTER TABLE execution.jobs
  ADD COLUMN priority text NOT NULL DEFAULT 'Normal'
    CHECK (priority IN ('Interactive', 'Normal', 'Background')),
  ADD COLUMN resource_requirement jsonb,
  ADD COLUMN resource_escalation_reason text;

UPDATE execution.jobs
   SET resource_requirement = jsonb_build_object(
     'resourceClass', COALESCE(binding.constraints->>'resourceClass', 'light.cpu'),
     'cpuCores', CASE COALESCE(binding.constraints->>'resourceClass', 'light.cpu')
       WHEN 'io' THEN 0.25 WHEN 'light.cpu' THEN 0.75
       WHEN 'standard.cpu' THEN 2 WHEN 'heavy.cpu' THEN 4 END,
     'memoryBytes', CASE COALESCE(binding.constraints->>'resourceClass', 'light.cpu')
       WHEN 'io' THEN 268435456 WHEN 'light.cpu' THEN 402653184
       WHEN 'standard.cpu' THEN 3221225472 WHEN 'heavy.cpu' THEN 6442450944 END,
     'temporaryStorageBytes', CASE COALESCE(binding.constraints->>'resourceClass', 'light.cpu')
       WHEN 'io' THEN 536870912 WHEN 'light.cpu' THEN 268435456
       WHEN 'standard.cpu' THEN 2147483648 WHEN 'heavy.cpu' THEN 4294967296 END,
     'adapter', jsonb_build_object('id', binding.adapter_id, 'revision', binding.adapter_revision),
     'runtimeRevision', 'node-22.19.0-python-3.12',
     'runtimeAssets', jsonb_build_array(jsonb_build_object('id', 'pypdf', 'revision', '5.9.0'))
   )
  FROM execution.operation_runs operation_run
  JOIN providers.capability_bindings binding ON binding.id = operation_run.capability_binding_id
 WHERE execution.jobs.operation_run_id = operation_run.id;

ALTER TABLE execution.jobs
  ALTER COLUMN resource_requirement SET NOT NULL,
  ADD CONSTRAINT jobs_resource_requirement_object
    CHECK (jsonb_typeof(resource_requirement) = 'object');

CREATE TABLE execution.worker_capability_snapshots (
  id uuid PRIMARY KEY,
  worker_instance_id text NOT NULL,
  execution_environment text NOT NULL CHECK (execution_environment = 'Local'),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

ALTER TABLE execution.job_attempts
  ADD COLUMN worker_capability_snapshot_id uuid
    REFERENCES execution.worker_capability_snapshots(id),
  ADD COLUMN resource_requirement jsonb,
  ADD COLUMN resource_allocation jsonb,
  ADD COLUMN actual_resource_usage jsonb,
  ADD COLUMN resource_escalation_reason text;

ALTER TABLE execution.job_attempts
  ADD CONSTRAINT job_attempts_resource_requirement_object
    CHECK (resource_requirement IS NULL OR jsonb_typeof(resource_requirement) = 'object'),
  ADD CONSTRAINT job_attempts_resource_allocation_object
    CHECK (resource_allocation IS NULL OR jsonb_typeof(resource_allocation) = 'object'),
  ADD CONSTRAINT job_attempts_actual_resource_usage_object
    CHECK (actual_resource_usage IS NULL OR jsonb_typeof(actual_resource_usage) = 'object');

ALTER TABLE execution.operation_runs
  DROP CONSTRAINT operation_runs_status_reason_object,
  ADD CONSTRAINT operation_runs_status_reason_object CHECK (
    status_reason IS NULL OR (
      jsonb_typeof(status_reason) = 'object'
      AND status_reason->>'kind' IN ('Retry', 'Cancellation', 'Reconciliation', 'Admission')
    )
  );

ALTER TABLE execution.client_events
  DROP CONSTRAINT client_events_event_type_check,
  ADD CONSTRAINT client_events_event_type_check CHECK (event_type IN (
    'OperationQueued', 'OperationAdmissionDeferred', 'OperationStarted',
    'OperationPhaseChanged', 'OperationProgressed', 'OperationRetryScheduled',
    'OperationCancellationRequested', 'OperationReconciled', 'OperationSucceeded',
    'OperationFailed', 'OperationCancelled'
  ));
