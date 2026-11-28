CREATE SCHEMA IF NOT EXISTS security;
CREATE SCHEMA IF NOT EXISTS control_plane;

CREATE TABLE security.client_identities (
  id uuid PRIMARY KEY,
  display_name text NOT NULL,
  channel_kind text NOT NULL,
  instance_id text NOT NULL,
  channel_actions text[] NOT NULL,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz,
  UNIQUE (channel_kind, instance_id)
);

CREATE TABLE security.client_credentials (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  credential_digest char(64) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE security.authorization_grants (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  granted_actions text[] NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz
);

CREATE UNIQUE INDEX one_active_bootstrap_grant_per_client
  ON security.authorization_grants (client_identity_id)
  WHERE revoked_at IS NULL AND expires_at IS NULL;

CREATE TABLE security.authorization_policies (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  allowed_actions text[] NOT NULL,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE UNIQUE INDEX one_active_policy_per_client
  ON security.authorization_policies (client_identity_id)
  WHERE revoked_at IS NULL;

CREATE TABLE security.owner_sessions (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  authorization_grant_id uuid NOT NULL REFERENCES security.authorization_grants(id),
  token_digest char(64) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE control_plane.audit_events (
  id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  authorization_grant_id uuid NOT NULL REFERENCES security.authorization_grants(id),
  cause_chain text[] NOT NULL CHECK (cardinality(cause_chain) > 0),
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allowed', 'denied'))
);

CREATE TABLE control_plane.command_receipts (
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  command_type text NOT NULL,
  idempotency_key text NOT NULL,
  resource_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (client_identity_id, command_type, idempotency_key)
);

COMMENT ON COLUMN security.client_credentials.credential_digest IS
  'SHA-256 digest; the plaintext Client Identity credential is never persisted.';
COMMENT ON COLUMN security.owner_sessions.token_digest IS
  'SHA-256 digest; the plaintext Owner session token is returned once and never persisted.';
COMMENT ON TABLE control_plane.audit_events IS
  'Redacted authorization audit: identity, cause chain, action, and outcome only.';
