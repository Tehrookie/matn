-- One-time upgrade of eligible Telegram clients. Bootstrapping must never
-- restore actions the Owner subsequently removes from a grant or policy.
WITH eligible AS (
  SELECT identity.id, grant_record.id AS grant_id, policy.id AS policy_id
  FROM security.client_identities identity
  JOIN security.authorization_grants grant_record ON grant_record.client_identity_id = identity.id
  JOIN security.authorization_policies policy ON policy.client_identity_id = identity.id
  WHERE identity.channel_kind = 'telegram' AND identity.revoked_at IS NULL
    AND grant_record.revoked_at IS NULL AND grant_record.expires_at IS NULL
    AND policy.revoked_at IS NULL
    AND 'RequestOperationCancellation' = ANY(identity.channel_actions)
    AND 'RequestOperationCancellation' = ANY(grant_record.granted_actions)
    AND 'RequestOperationCancellation' = ANY(policy.allowed_actions)
    AND NOT ('ApproveDisclosurePlan' = ANY(identity.channel_actions))
    AND NOT ('ApproveDisclosurePlan' = ANY(grant_record.granted_actions))
    AND NOT ('ApproveDisclosurePlan' = ANY(policy.allowed_actions))
), identities AS (
  UPDATE security.client_identities SET channel_actions = array_append(channel_actions, 'ApproveDisclosurePlan')
  WHERE id IN (SELECT id FROM eligible) RETURNING id
), grants AS (
  UPDATE security.authorization_grants SET granted_actions = array_append(granted_actions, 'ApproveDisclosurePlan')
  WHERE id IN (SELECT grant_id FROM eligible) RETURNING id
), policies AS (
  UPDATE security.authorization_policies SET allowed_actions = array_append(allowed_actions, 'ApproveDisclosurePlan')
  WHERE id IN (SELECT policy_id FROM eligible) RETURNING id
)
INSERT INTO control_plane.audit_events
  (id, occurred_at, client_identity_id, authorization_grant_id, cause_chain, action, outcome)
SELECT gen_random_uuid(), now(), id, grant_id,
  ARRAY['migration:0040_telegram_disclosure_approval'], 'ApproveDisclosurePlan', 'allowed'
FROM eligible;
