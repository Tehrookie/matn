-- Migration 0030: Reindex, Deletion Reconciliation, and Security Grants

CREATE TABLE IF NOT EXISTS collections.reconciliation_operations (
  id uuid PRIMARY KEY,
  collection_id uuid NOT NULL REFERENCES collections.collections(id) ON DELETE CASCADE,
  document_revision_id uuid NOT NULL,
  membership_identity_id uuid,
  operation_kind text NOT NULL CHECK (operation_kind IN ('MembershipRemoval', 'ArtifactDeletion')),
  status text NOT NULL CHECK (status IN ('Pending', 'Completed', 'Failed')),
  points_deleted integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL,
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_operations_collection_status
  ON collections.reconciliation_operations (collection_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reconciliation_artifact_deletion
  ON collections.reconciliation_operations (collection_id, document_revision_id)
  WHERE operation_kind = 'ArtifactDeletion';

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY[
         'RemoveDocumentFromCollection',
         'ReconcileCollectionIndex'
       ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.display_name LIKE 'Local Web (%)'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL
   AND grant_record.granted_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY[
         'RemoveDocumentFromCollection',
         'ReconcileCollectionIndex'
       ]) AS action
   )
  WHERE channel_kind = 'web'
    AND display_name LIKE 'Local Web (%)'
    AND revoked_at IS NULL
    AND channel_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY[
         'RemoveDocumentFromCollection',
         'ReconcileCollectionIndex'
       ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.display_name LIKE 'Local Web (%)'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL
   AND policy.allowed_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];
