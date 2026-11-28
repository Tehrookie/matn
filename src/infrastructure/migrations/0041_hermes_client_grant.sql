-- Migration 0041: Hermes Client Grant, Selection Recommendations, and Owner Action Requests

CREATE TABLE IF NOT EXISTS experiments.selection_recommendations (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES experiments.experiments(id),
  variant_id text NOT NULL,
  case_id text,
  trial_id uuid REFERENCES experiments.trials(id),
  artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  target_purpose text NOT NULL,
  reason text NOT NULL,
  metrics jsonb,
  confidence numeric,
  notes text,
  recommended_by uuid NOT NULL REFERENCES security.client_identities(id),
  authority jsonb NOT NULL,
  status text NOT NULL DEFAULT 'Recommended',
  created_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_selection_recommendations_experiment
  ON experiments.selection_recommendations (experiment_id);

CREATE TABLE IF NOT EXISTS control_plane.owner_action_requests (
  id uuid PRIMARY KEY,
  action_type text NOT NULL,
  target_resource text NOT NULL,
  proposed_change jsonb NOT NULL,
  reason text NOT NULL,
  metadata jsonb,
  requested_by uuid NOT NULL REFERENCES security.client_identities(id),
  authority jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PendingOwnerReview',
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  decision text,
  decision_reason text
);

CREATE INDEX IF NOT EXISTS idx_owner_action_requests_status
  ON control_plane.owner_action_requests (status);

-- Existing grants and policies deliberately remain unchanged. New Hermes identities
-- receive their initial least-privilege grant through bootstrapClientIdentity only.
