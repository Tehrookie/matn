-- Migration 0031: Local Experiments and Result Selections

CREATE SCHEMA IF NOT EXISTS experiments;

CREATE TABLE IF NOT EXISTS experiments.experiments (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  description text,
  status text NOT NULL CHECK (status IN ('Planned', 'Running', 'Completed', 'Failed', 'Cancelled')),
  manifest jsonb NOT NULL,
  manifest_fingerprint text NOT NULL,
  created_at timestamptz NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancellation_reason text
);

ALTER TABLE execution.operation_runs
  ADD COLUMN experiment_id uuid REFERENCES experiments.experiments(id);

CREATE TABLE IF NOT EXISTS experiments.trials (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES experiments.experiments(id) ON DELETE CASCADE,
  case_id text NOT NULL,
  variant_id text NOT NULL,
  repetition_index integer NOT NULL,
  schedule_slot integer NOT NULL,
  operation_run_id uuid REFERENCES execution.operation_runs(id),
  status text NOT NULL CHECK (status IN ('Pending', 'Running', 'Succeeded', 'Failed', 'Cancelled', 'Skipped')),
  execution_outcome jsonb,
  evaluation_outcome jsonb,
  eligibility_outcome jsonb,
  created_at timestamptz NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  UNIQUE (experiment_id, case_id, variant_id, repetition_index)
);

CREATE TABLE IF NOT EXISTS experiments.result_selections (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES experiments.experiments(id) ON DELETE CASCADE,
  trial_id uuid REFERENCES experiments.trials(id),
  variant_id text NOT NULL,
  case_id text,
  artifact_id uuid NOT NULL,
  target_purpose text NOT NULL,
  selected_by uuid NOT NULL,
  reason text NOT NULL,
  notes text,
  created_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trials_experiment_status
  ON experiments.trials (experiment_id, status);

CREATE INDEX IF NOT EXISTS idx_trials_operation_run
  ON experiments.trials (operation_run_id);

CREATE INDEX IF NOT EXISTS idx_result_selections_experiment
  ON experiments.result_selections (experiment_id);

-- Update Web Client Identity Grants and Policies with Experiments actions
UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY[
         'CreateExperiment',
         'GetExperiment',
         'StartExperiment',
         'CancelExperiment',
         'CreateResultSelection',
         'GetResultSelections'
       ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.display_name LIKE 'Local Web (%)'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL
   AND grant_record.granted_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY[
         'CreateExperiment',
         'GetExperiment',
         'StartExperiment',
         'CancelExperiment',
         'CreateResultSelection',
         'GetResultSelections'
       ]) AS action
   )
 WHERE channel_kind = 'web'
   AND display_name LIKE 'Local Web (%)'
   AND revoked_at IS NULL
   AND channel_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY[
         'CreateExperiment',
         'GetExperiment',
         'StartExperiment',
         'CancelExperiment',
         'CreateResultSelection',
         'GetResultSelections'
       ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.display_name LIKE 'Local Web (%)'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL
   AND policy.allowed_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];
