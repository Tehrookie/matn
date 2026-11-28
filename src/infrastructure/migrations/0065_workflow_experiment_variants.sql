-- Cross-module references remain opaque; Workflows owns its Run and steps.
ALTER TABLE experiments.trials ADD COLUMN workflow_run_id uuid;
ALTER TABLE experiments.trials ADD COLUMN waiting_reason jsonb;
ALTER TABLE experiments.trials ADD CONSTRAINT trials_single_execution CHECK (num_nonnulls(operation_run_id, workflow_run_id) <= 1);
CREATE UNIQUE INDEX trials_workflow_run ON experiments.trials(workflow_run_id) WHERE workflow_run_id IS NOT NULL;
ALTER TABLE experiments.trials DROP CONSTRAINT trials_status_check;
ALTER TABLE experiments.trials ADD CONSTRAINT trials_status_check CHECK (status IN ('Pending','Running','AwaitingApproval','Held','Succeeded','Failed','Cancelled','Skipped'));
ALTER TABLE experiments.experiments DROP CONSTRAINT experiments_status_check;
ALTER TABLE experiments.experiments ADD CONSTRAINT experiments_status_check CHECK (status IN ('Planned','Running','AwaitingApproval','Held','Completed','Failed','Cancelled'));
ALTER TABLE experiments.result_selections ADD COLUMN workflow_output jsonb;
ALTER TABLE experiments.selection_recommendations ADD COLUMN workflow_output jsonb;
