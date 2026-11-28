CREATE SCHEMA IF NOT EXISTS providers;
CREATE SCHEMA IF NOT EXISTS execution;

CREATE TABLE providers.capabilities (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  contract_revision text NOT NULL
);

CREATE TABLE providers.adapters (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  revision text NOT NULL,
  implementation text NOT NULL
);

CREATE TABLE providers.providers (
  id uuid PRIMARY KEY,
  display_name text NOT NULL,
  administrative_state text NOT NULL CHECK (administrative_state IN ('Enabled', 'Disabled')),
  health text NOT NULL CHECK (health IN ('Unknown', 'Healthy', 'Degraded', 'Unavailable'))
);

CREATE TABLE providers.provider_revisions (
  id uuid PRIMARY KEY,
  provider_id uuid NOT NULL REFERENCES providers.providers(id),
  revision text NOT NULL,
  state text NOT NULL CHECK (state IN ('Active', 'Retired', 'Revoked')),
  configuration jsonb NOT NULL,
  UNIQUE (provider_id, revision)
);

CREATE TABLE providers.capability_bindings (
  id uuid PRIMARY KEY,
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  adapter_id text NOT NULL REFERENCES providers.adapters(id),
  adapter_revision text NOT NULL,
  constraints jsonb NOT NULL,
  UNIQUE (provider_revision_id, capability_id)
);

CREATE TABLE providers.catalog_snapshots (
  id uuid PRIMARY KEY,
  revision text NOT NULL UNIQUE,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE providers.platform_defaults (
  capability_id text PRIMARY KEY REFERENCES providers.capabilities(id),
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  reason text NOT NULL
);

INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES ('InspectPdf', 'Inspect PDF', 'inspect-pdf-v1');

INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES ('pypdf', 'pypdf Adapter', 'pypdf-adapter-v1', 'pypdf==5.9.0');

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000001', 'Local pypdf', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000002',
  '01990000-0000-7000-8000-000000000001',
  'local-pypdf-5.9.0-v1',
  'Active',
  '{"local":true,"package":"pypdf","version":"5.9.0"}'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000003',
  '01990000-0000-7000-8000-000000000002',
  'InspectPdf',
  'pypdf',
  'pypdf-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"light.cpu"}'::jsonb
);

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000004',
  'catalog-2026-09-06',
  '{"capability":{"id":"InspectPdf","contractRevision":"inspect-pdf-v1"},"adapter":{"id":"pypdf","revision":"pypdf-adapter-v1"},"provider":{"id":"01990000-0000-7000-8000-000000000001","revisionId":"01990000-0000-7000-8000-000000000002","revision":"local-pypdf-5.9.0-v1"}}'::jsonb,
  now()
);

INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES (
  'InspectPdf',
  '01990000-0000-7000-8000-000000000002',
  '01990000-0000-7000-8000-000000000004',
  'Platform Default'
);

CREATE TABLE execution.operation_runs (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  input_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  capability_binding_id uuid NOT NULL REFERENCES providers.capability_bindings(id),
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  status text NOT NULL CHECK (status IN ('Queued', 'Running', 'Succeeded', 'Failed', 'Cancelled')),
  phase text NOT NULL CHECK (phase IN ('Queued', 'Inspection', 'Validation', 'Completed')),
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  safe_error_code text CHECK (safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'input_artifact_unavailable', 'lease_expired'
  )),
  created_at timestamptz NOT NULL,
  started_at timestamptz,
  completed_at timestamptz
);

CREATE TABLE execution.jobs (
  id uuid PRIMARY KEY,
  operation_run_id uuid NOT NULL UNIQUE REFERENCES execution.operation_runs(id),
  status text NOT NULL CHECK (status IN ('Queued', 'Leased', 'Running', 'Succeeded', 'Failed', 'Cancelled')),
  lease_generation integer NOT NULL DEFAULT 0,
  lease_token uuid,
  leased_until timestamptz,
  created_at timestamptz NOT NULL,
  completed_at timestamptz
);

CREATE TABLE execution.selection_decisions (
  id uuid PRIMARY KEY,
  operation_run_id uuid NOT NULL UNIQUE REFERENCES execution.operation_runs(id),
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  capability_binding_id uuid NOT NULL REFERENCES providers.capability_bindings(id),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  reason text NOT NULL,
  exclusions jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE execution.dispatch_intents (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES execution.jobs(id),
  message jsonb NOT NULL,
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL,
  CHECK (jsonb_typeof(message) = 'object'),
  CHECK (message ? 'jobId' AND message ? 'operationRunId'),
  CHECK (message - 'jobId' - 'operationRunId' = '{}'::jsonb)
);

CREATE TABLE execution.job_attempts (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES execution.jobs(id),
  worker_instance_id text NOT NULL,
  lease_generation integer NOT NULL,
  status text NOT NULL CHECK (status IN ('Running', 'Succeeded', 'Failed', 'Cancelled')),
  sandbox_network text NOT NULL CHECK (sandbox_network = 'Denied'),
  argv jsonb NOT NULL,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  safe_error_code text CHECK (safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'input_artifact_unavailable', 'lease_expired'
  )),
  UNIQUE (job_id, lease_generation)
);

CREATE TABLE execution.raw_evidence (
  id uuid PRIMARY KEY,
  operation_run_id uuid NOT NULL REFERENCES execution.operation_runs(id),
  job_attempt_id uuid NOT NULL REFERENCES execution.job_attempts(id),
  media_type text NOT NULL,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE execution.candidate_results (
  id uuid PRIMARY KEY,
  operation_run_id uuid NOT NULL UNIQUE REFERENCES execution.operation_runs(id),
  job_attempt_id uuid NOT NULL REFERENCES execution.job_attempts(id),
  raw_evidence_id uuid NOT NULL REFERENCES execution.raw_evidence(id),
  status text NOT NULL CHECK (status IN ('Validated', 'Rejected')),
  normalized_result jsonb NOT NULL,
  validation_error_code text CHECK (
    validation_error_code IS NULL OR validation_error_code = 'candidate_validation_failed'
  ),
  created_at timestamptz NOT NULL,
  validated_at timestamptz
);

CREATE TABLE execution.output_manifests (
  id uuid PRIMARY KEY,
  operation_run_id uuid NOT NULL UNIQUE REFERENCES execution.operation_runs(id),
  outputs jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE artifacts.operation_provenance (
  artifact_id uuid PRIMARY KEY REFERENCES artifacts.artifacts(id),
  operation_run_id uuid NOT NULL REFERENCES execution.operation_runs(id),
  input_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  output_port text NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (operation_run_id, output_port, artifact_id)
);

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['StartOperationRun', 'GetOperationRun']) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['StartOperationRun', 'GetOperationRun']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['StartOperationRun', 'GetOperationRun']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
