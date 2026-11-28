-- External providers are selectable only through an explicit Run Override.
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES ('azure-document-intelligence', 'Azure Document Intelligence Adapter',
        'azure-document-intelligence-2024-11-30-v1', 'REST API 2024-11-30');

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-0000000000c0', 'Azure Document Intelligence', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES
 ('01990000-0000-7000-8000-0000000000c1', '01990000-0000-7000-8000-0000000000c0',
  'azure-di-read-2024-11-30-v1', 'Active',
  '{"local":false,"selectionRole":"Challenger","modelId":"prebuilt-read","apiVersion":"2024-11-30"}'::jsonb),
 ('01990000-0000-7000-8000-0000000000c2', '01990000-0000-7000-8000-0000000000c0',
  'azure-di-layout-2024-11-30-v1', 'Active',
  '{"local":false,"selectionRole":"Challenger","modelId":"prebuilt-layout","apiVersion":"2024-11-30"}'::jsonb);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES
 ('01990000-0000-7000-8000-0000000000c3', '01990000-0000-7000-8000-0000000000c1',
  'ExtractDigitalPdf', 'azure-document-intelligence', 'azure-document-intelligence-2024-11-30-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"light.cpu","requiresDisclosure":true}'::jsonb),
 ('01990000-0000-7000-8000-0000000000c4', '01990000-0000-7000-8000-0000000000c2',
  'ExtractDigitalPdf', 'azure-document-intelligence', 'azure-document-intelligence-2024-11-30-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"light.cpu","requiresDisclosure":true}'::jsonb);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-0000000000c1', true, true, now()),
       ('01990000-0000-7000-8000-0000000000c2', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '01990000-0000-7000-8000-0000000000c5', 'catalog-t30-azure-di-2024-11-30',
       jsonb_set(snapshot.snapshot, '{providers}',
         COALESCE(snapshot.snapshot->'providers', jsonb_build_array(snapshot.snapshot->'provider')) ||
         '[{"id":"01990000-0000-7000-8000-0000000000c0","revisionId":"01990000-0000-7000-8000-0000000000c1","revision":"azure-di-read-2024-11-30-v1","selectionRole":"Challenger"},{"id":"01990000-0000-7000-8000-0000000000c0","revisionId":"01990000-0000-7000-8000-0000000000c2","revision":"azure-di-layout-2024-11-30-v1","selectionRole":"Challenger"}]'::jsonb),
       now()
  FROM providers.current_catalog_snapshots pointer
  JOIN providers.catalog_snapshots snapshot ON snapshot.id = pointer.catalog_snapshot_id
 WHERE pointer.capability_id = 'ExtractDigitalPdf';
UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id = '01990000-0000-7000-8000-0000000000c5'
 WHERE capability_id = 'ExtractDigitalPdf';

ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_status_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_status_check
  CHECK (status IN ('AwaitingApproval', 'Queued', 'Running', 'Succeeded', 'Failed', 'Cancelled'));
ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_phase_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_phase_check
  CHECK (phase IN ('AwaitingApproval', 'Queued', 'Inspection', 'Validation', 'Completed'));
ALTER TABLE execution.client_events DROP CONSTRAINT client_events_event_type_check;
ALTER TABLE execution.client_events ADD CONSTRAINT client_events_event_type_check CHECK (event_type IN (
  'OperationAwaitingApproval', 'DisclosureApproved', 'OperationQueued',
  'OperationAdmissionDeferred', 'OperationStarted', 'OperationPhaseChanged',
  'OperationProgressed', 'OperationRetryScheduled', 'OperationCancellationRequested',
  'OperationReconciled', 'OperationSucceeded', 'OperationFailed', 'OperationCancelled'
));

CREATE TABLE execution.disclosure_plans (
  operation_run_id uuid PRIMARY KEY REFERENCES execution.operation_runs(id),
  nonce uuid NOT NULL UNIQUE,
  plan jsonb NOT NULL,
  approved_by uuid REFERENCES security.client_identities(id),
  approved_at timestamptz,
  CHECK ((approved_by IS NULL) = (approved_at IS NULL))
);

CREATE TABLE security.secret_references (
  name text PRIMARY KEY,
  revision text NOT NULL,
  purpose text NOT NULL
);
INSERT INTO security.secret_references (name, revision, purpose)
VALUES ('azure-di-primary', 'owner-envelope-v1', 'Azure Document Intelligence API key');

CREATE TABLE execution.external_submissions (
  operation_run_id uuid PRIMARY KEY REFERENCES execution.operation_runs(id),
  state text NOT NULL CHECK (state IN ('Submitting', 'Submitted', 'Ambiguous', 'Completed', 'CleanupPending')),
  remote_result_id uuid,
  submitted_at timestamptz NOT NULL,
  completed_at timestamptz,
  deleted_at timestamptz
);

CREATE TABLE execution.external_audit (
  id bigserial PRIMARY KEY,
  operation_run_id uuid NOT NULL REFERENCES execution.operation_runs(id),
  event_type text NOT NULL CHECK (event_type IN ('SubmitAttempt', 'SubmitAccepted', 'SubmitAmbiguous', 'Fetch', 'DeleteAttempt', 'DeleteSucceeded', 'DeleteFailed', 'Usage')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX external_audit_one_usage_per_run
  ON execution.external_audit (operation_run_id) WHERE event_type = 'Usage';

UPDATE security.client_identities SET channel_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['ApproveDisclosurePlan']) AS action)
 WHERE channel_kind = 'web' AND revoked_at IS NULL;
UPDATE security.authorization_grants grant_record SET granted_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['ApproveDisclosurePlan']) AS action)
 FROM security.client_identities identity WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;
UPDATE security.authorization_policies policy SET allowed_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['ApproveDisclosurePlan']) AS action)
 FROM security.client_identities identity WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
