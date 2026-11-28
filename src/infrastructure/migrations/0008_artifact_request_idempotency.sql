ALTER TABLE artifacts.deletion_events
  ADD COLUMN idempotency_key text,
  ADD COLUMN command_result jsonb;

ALTER TABLE artifacts.deletion_events
  ADD CONSTRAINT deletion_event_command_fields_check CHECK (
    (idempotency_key IS NULL AND command_result IS NULL)
    OR (idempotency_key IS NOT NULL AND command_result IS NOT NULL)
  );

CREATE UNIQUE INDEX one_artifact_deletion_event_per_command
  ON artifacts.deletion_events (client_identity_id, stage, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

COMMENT ON COLUMN artifacts.deletion_events.command_result IS
  'Successful request or restoration result committed atomically with its Artifact disposition mutation.';
