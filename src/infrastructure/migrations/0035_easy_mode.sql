CREATE TABLE security.easy_mode_grants (
  id uuid PRIMARY KEY,
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  data_category text NOT NULL CHECK (data_category = 'application/pdf'),
  destination text,
  region text,
  created_by uuid NOT NULL REFERENCES security.client_identities(id),
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  CHECK ((destination IS NULL) <> (region IS NULL)),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);
ALTER TABLE execution.disclosure_plans ADD COLUMN easy_mode_grant_id uuid
  REFERENCES security.easy_mode_grants(id);
ALTER TABLE execution.disclosure_plans ADD CONSTRAINT one_disclosure_authority
  CHECK (approved_at IS NULL OR easy_mode_grant_id IS NULL);
ALTER TABLE execution.external_audit DROP CONSTRAINT external_audit_event_type_check;
ALTER TABLE execution.external_audit ADD CONSTRAINT external_audit_event_type_check
  CHECK (event_type IN ('SubmitAttempt', 'SubmitAccepted', 'SubmitAmbiguous', 'Fetch',
    'DeleteAttempt', 'DeleteSucceeded', 'DeleteFailed', 'Usage', 'EasyModeMatched',
    'StrictModeRequired', 'EasyModeRevoked', 'DisclosureBlocked', 'StrictModeApproved'));
UPDATE security.client_identities SET channel_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(channel_actions || ARRAY[
    'CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant']) AS action)
 WHERE channel_kind = 'web' AND revoked_at IS NULL;
UPDATE security.authorization_grants grant_record SET granted_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(granted_actions || ARRAY[
    'CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant']) AS action)
 FROM security.client_identities identity WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;
UPDATE security.authorization_policies policy SET allowed_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY[
    'CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant']) AS action)
 FROM security.client_identities identity WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
