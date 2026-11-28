ALTER TABLE execution.operation_runs
  ADD COLUMN execution_fingerprint char(64)
    CHECK (execution_fingerprint IS NULL OR execution_fingerprint ~ '^[0-9a-f]{64}$'),
  ADD COLUMN result_source text NOT NULL DEFAULT 'Execution'
    CHECK (result_source IN ('Execution', 'ResultCache')),
  ADD COLUMN source_operation_run_id uuid REFERENCES execution.operation_runs(id),
  ADD CONSTRAINT operation_run_result_source_consistent CHECK (
    (result_source = 'Execution' AND source_operation_run_id IS NULL)
    OR (result_source = 'ResultCache' AND source_operation_run_id IS NOT NULL)
  );

CREATE TABLE execution.result_cache_entries (
  execution_fingerprint char(64) PRIMARY KEY
    CHECK (execution_fingerprint ~ '^[0-9a-f]{64}$'),
  source_operation_run_id uuid NOT NULL REFERENCES execution.operation_runs(id),
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL
);

CREATE INDEX result_cache_source_operation_run
  ON execution.result_cache_entries (source_operation_run_id);
