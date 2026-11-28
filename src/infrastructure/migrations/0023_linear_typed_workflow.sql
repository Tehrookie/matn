CREATE SCHEMA IF NOT EXISTS workflows;

CREATE TABLE workflows.workflow_definitions (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  description text,
  created_at timestamptz NOT NULL
);

CREATE TABLE workflows.workflow_definition_revisions (
  id uuid PRIMARY KEY,
  workflow_definition_id text NOT NULL REFERENCES workflows.workflow_definitions(id) ON DELETE CASCADE,
  command_id uuid NOT NULL UNIQUE,
  revision integer NOT NULL CHECK (revision > 0),
  state text NOT NULL CHECK (state IN ('Active', 'Retired')),
  definition jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (workflow_definition_id, revision)
);

CREATE TABLE workflows.workflow_runs (
  id uuid PRIMARY KEY,
  workflow_definition_revision_id uuid NOT NULL REFERENCES workflows.workflow_definition_revisions(id),
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  status text NOT NULL CHECK (status IN ('Pending', 'Running', 'Succeeded', 'Failed', 'Cancelled')),
  current_step_id text,
  inputs jsonb NOT NULL,
  origin_context jsonb NOT NULL,
  policies jsonb NOT NULL DEFAULT '{}'::jsonb,
  status_reason jsonb,
  output_manifest_id uuid,
  error jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE workflows.workflow_step_instances (
  id uuid PRIMARY KEY,
  workflow_run_id uuid NOT NULL REFERENCES workflows.workflow_runs(id) ON DELETE CASCADE,
  step_id text NOT NULL,
  step_index integer NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (workflow_run_id, step_id)
);

CREATE TABLE workflows.workflow_step_generations (
  id uuid PRIMARY KEY,
  workflow_step_instance_id uuid NOT NULL REFERENCES workflows.workflow_step_instances(id) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation > 0),
  status text NOT NULL CHECK (status IN ('Pending', 'Running', 'Succeeded', 'Failed', 'Cancelled')),
  inputs jsonb NOT NULL,
  operation_run_id uuid REFERENCES execution.operation_runs(id),
  outputs jsonb,
  status_reason jsonb,
  created_at timestamptz NOT NULL,
  completed_at timestamptz,
  UNIQUE (workflow_step_instance_id, generation)
);

CREATE TABLE workflows.workflow_output_manifests (
  id uuid PRIMARY KEY,
  workflow_run_id uuid NOT NULL UNIQUE REFERENCES workflows.workflow_runs(id) ON DELETE CASCADE,
  outputs jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

ALTER TABLE workflows.workflow_runs
  ADD CONSTRAINT workflow_runs_output_manifest_fk
  FOREIGN KEY (output_manifest_id) REFERENCES workflows.workflow_output_manifests(id);

INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES ('DeriveMarkdown', 'Derive Markdown projection from Document IR', 'derive-markdown-v1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'document-ir-markdown',
  'Document IR Markdown Adapter',
  'document-ir-markdown-adapter-v1',
  'built-in'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000080', 'Local Document IR Markdown', 'Enabled', 'Healthy')
ON CONFLICT (id) DO NOTHING;

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000081',
  '01990000-0000-7000-8000-000000000080',
  'local-document-ir-markdown-v1',
  'Active',
  '{"local":true,"package":"builtin-document-ir-markdown"}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000082',
  '01990000-0000-7000-8000-000000000081',
  'DeriveMarkdown',
  'document-ir-markdown',
  'document-ir-markdown-adapter-v1',
  '{"mediaTypes":["application/vnd.ppp.document-ir+json","application/vnd.personal-platform.document-ir+json"],"resourceClass":"light.cpu"}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000081', true, true, now())
ON CONFLICT (provider_revision_id) DO UPDATE SET
  capacity_available = true,
  resources_available = true,
  observed_at = now();

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000083',
  'catalog-2026-09-16-t19',
  '{"capability":{"id":"DeriveMarkdown","contractRevision":"derive-markdown-v1"},"adapter":{"id":"document-ir-markdown","revision":"document-ir-markdown-adapter-v1"},"provider":{"id":"01990000-0000-7000-8000-000000000080","revisionId":"01990000-0000-7000-8000-000000000081","revision":"local-document-ir-markdown-v1"}}'::jsonb,
  now()
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES (
  'DeriveMarkdown',
  '01990000-0000-7000-8000-000000000081',
  '01990000-0000-7000-8000-000000000083',
  'Platform Default'
)
ON CONFLICT (capability_id) DO UPDATE SET
  provider_revision_id = EXCLUDED.provider_revision_id,
  catalog_snapshot_id = EXCLUDED.catalog_snapshot_id,
  reason = EXCLUDED.reason;

ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed', 'ocr_output_validation_failed',
    'input_artifact_unavailable', 'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed'
  )
);

UPDATE security.authorization_grants
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY[
         'PublishWorkflowDefinition',
         'GetWorkflowDefinition',
         'StartWorkflowRun',
         'GetWorkflowRun'
       ]) AS action
   );

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY[
         'PublishWorkflowDefinition',
         'GetWorkflowDefinition',
         'StartWorkflowRun',
         'GetWorkflowRun'
       ]) AS action
   );

UPDATE security.authorization_policies
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY[
         'PublishWorkflowDefinition',
         'GetWorkflowDefinition',
         'StartWorkflowRun',
         'GetWorkflowRun'
       ]) AS action
   );
