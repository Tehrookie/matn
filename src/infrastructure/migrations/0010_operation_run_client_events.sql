ALTER TABLE control_plane.command_receipts
  ADD COLUMN command_id uuid,
  ADD COLUMN request_digest char(64),
  ADD COLUMN correlation_id uuid;

ALTER TABLE execution.operation_runs
  ADD COLUMN schema_version text NOT NULL DEFAULT 'operation-run-v1'
    CHECK (schema_version = 'operation-run-v1'),
  ADD COLUMN resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  ADD COLUMN correlation_id uuid,
  ADD COLUMN causation_id uuid;

UPDATE execution.operation_runs
   SET correlation_id = COALESCE(correlation_id, id),
       causation_id = COALESCE(causation_id, id);

ALTER TABLE execution.operation_runs
  ALTER COLUMN correlation_id SET NOT NULL,
  ALTER COLUMN causation_id SET NOT NULL;

CREATE TABLE execution.client_events (
  event_id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  operation_run_id uuid NOT NULL REFERENCES execution.operation_runs(id),
  event_type text NOT NULL CHECK (event_type IN (
    'OperationQueued', 'OperationStarted', 'OperationPhaseChanged',
    'OperationSucceeded', 'OperationFailed', 'OperationCancelled'
  )),
  event_version integer NOT NULL DEFAULT 1 CHECK (event_version = 1),
  resource_version bigint NOT NULL CHECK (resource_version > 0),
  correlation_id uuid NOT NULL,
  causation_id uuid NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at timestamptz NOT NULL,
  UNIQUE (operation_run_id, resource_version)
);

CREATE INDEX client_events_replay
  ON execution.client_events (client_identity_id, operation_run_id, resource_version);

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY['SubscribeOperationRunEvents']) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY['SubscribeOperationRunEvents']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY['SubscribeOperationRunEvents']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
