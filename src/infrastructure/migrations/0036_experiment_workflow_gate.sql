-- Migration 0036: Azure/local comparison through a Workflow (T32)
--
-- An Experiment Step delegates a comparison to an independent Experiment, so a
-- delegated Experiment records who requested it and which Client Identity may drive
-- it. A Result Selection Gate pins one Result Selection identity per generation.

ALTER TABLE experiments.experiments
  ADD COLUMN IF NOT EXISTS origin jsonb NOT NULL DEFAULT '{"kind":"Owner"}'::jsonb;
ALTER TABLE experiments.experiments
  ADD COLUMN IF NOT EXISTS client_identity_id uuid REFERENCES security.client_identities(id);

ALTER TABLE experiments.experiments DROP CONSTRAINT IF EXISTS experiments_status_check;
ALTER TABLE experiments.experiments ADD CONSTRAINT experiments_status_check
  CHECK (status IN ('Planned', 'Running', 'AwaitingApproval', 'Completed', 'Failed', 'Cancelled'));

ALTER TABLE experiments.trials DROP CONSTRAINT IF EXISTS trials_status_check;
ALTER TABLE experiments.trials ADD CONSTRAINT trials_status_check
  CHECK (status IN ('Pending', 'Running', 'AwaitingApproval', 'Succeeded', 'Failed', 'Cancelled', 'Skipped'));

-- `experiment_id` on a step generation is the only Experiment reference a Workflow
-- holds. It intentionally carries no foreign key: the Workflow Step reserves the
-- delegated Experiment identity first so that an interrupted reconciliation retries
-- the same comparison instead of creating a second one, and the Experiments module
-- owns the Experiment row it then creates. `experiment_created` makes the delegation
-- itself idempotent. `selection_id` is a real reference and is only written for a
-- Result Selection that already exists.
ALTER TABLE workflows.workflow_step_generations
  ADD COLUMN IF NOT EXISTS experiment_id uuid;
ALTER TABLE workflows.workflow_step_generations
  ADD COLUMN IF NOT EXISTS experiment_created boolean NOT NULL DEFAULT false;
ALTER TABLE workflows.workflow_step_generations
  ADD COLUMN IF NOT EXISTS selection_id uuid REFERENCES experiments.result_selections(id);

ALTER TABLE workflows.workflow_step_generations
  DROP CONSTRAINT IF EXISTS workflow_step_generations_status_check;
ALTER TABLE workflows.workflow_step_generations
  ADD CONSTRAINT workflow_step_generations_status_check
  CHECK (status IN ('Pending', 'Running', 'AwaitingApproval', 'AwaitingSelection',
                    'Succeeded', 'Failed', 'Cancelled', 'Stale'));

CREATE INDEX IF NOT EXISTS idx_step_generations_experiment
  ON workflows.workflow_step_generations (experiment_id) WHERE experiment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_step_generations_selection
  ON workflows.workflow_step_generations (selection_id) WHERE selection_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_experiments_drivable
  ON experiments.experiments (status, created_at)
  WHERE origin->>'kind' = 'WorkflowStep';

UPDATE security.authorization_grants
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['ApplyResultSelection']) AS action)
 WHERE 'StartWorkflowRun' = ANY(granted_actions);

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['ApplyResultSelection']) AS action)
 WHERE 'StartWorkflowRun' = ANY(channel_actions);

UPDATE security.authorization_policies
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['ApplyResultSelection']) AS action)
 WHERE 'StartWorkflowRun' = ANY(allowed_actions);
