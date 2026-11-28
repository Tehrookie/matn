-- Migration 0024: Branched Workflows (T20)
-- Adds support for Workflow Hold, Stale step generations, fan-out step instances, and new workflow control actions.

ALTER TABLE workflows.workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflows.workflow_runs ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('Pending', 'Running', 'Held', 'Succeeded', 'Failed', 'Cancelled'));

ALTER TABLE workflows.workflow_runs ADD COLUMN IF NOT EXISTS hold_requested boolean NOT NULL DEFAULT false;
ALTER TABLE workflows.workflow_runs ADD COLUMN IF NOT EXISTS hold_at_step_id text;

ALTER TABLE workflows.workflow_step_instances ADD COLUMN IF NOT EXISTS definition_step_id text;
ALTER TABLE workflows.workflow_step_instances ADD COLUMN IF NOT EXISTS member_position integer;
UPDATE workflows.workflow_step_instances SET definition_step_id = step_id WHERE definition_step_id IS NULL;
ALTER TABLE workflows.workflow_step_instances ALTER COLUMN definition_step_id SET NOT NULL;
ALTER TABLE workflows.workflow_step_instances ADD CONSTRAINT workflow_step_instances_member_position_check
  CHECK (member_position IS NULL OR member_position > 0);

ALTER TABLE workflows.workflow_step_generations DROP CONSTRAINT IF EXISTS workflow_step_generations_status_check;
ALTER TABLE workflows.workflow_step_generations ADD CONSTRAINT workflow_step_generations_status_check
  CHECK (status IN ('Pending', 'Running', 'Succeeded', 'Failed', 'Cancelled', 'Stale'));

UPDATE security.authorization_grants
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY[
         'CancelWorkflowRun',
         'HoldWorkflowRun',
         'ResumeWorkflowRun',
         'RerunWorkflowStep',
         'RestoreWorkflowStepResult'
       ]) AS action
   )
 WHERE 'StartWorkflowRun' = ANY(granted_actions);

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY[
         'CancelWorkflowRun',
         'HoldWorkflowRun',
         'ResumeWorkflowRun',
         'RerunWorkflowStep',
         'RestoreWorkflowStepResult'
       ]) AS action
   )
 WHERE 'StartWorkflowRun' = ANY(channel_actions);

UPDATE security.authorization_policies
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY[
         'CancelWorkflowRun',
         'HoldWorkflowRun',
         'ResumeWorkflowRun',
         'RerunWorkflowStep',
         'RestoreWorkflowStepResult'
       ]) AS action
   )
 WHERE 'StartWorkflowRun' = ANY(allowed_actions);
