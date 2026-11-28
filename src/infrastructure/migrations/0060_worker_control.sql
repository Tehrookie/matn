-- Historical attempts remain unchanged. New authenticated attempts bind Identity and Grant.
ALTER TABLE execution.job_attempts
  ADD COLUMN worker_client_identity_id uuid REFERENCES security.client_identities(id),
  ADD COLUMN worker_authorization_grant_id uuid REFERENCES security.authorization_grants(id),
  ADD CONSTRAINT worker_attempt_authority_pair CHECK
    ((worker_client_identity_id IS NULL) = (worker_authorization_grant_id IS NULL));

ALTER TABLE execution.worker_capability_snapshots
  ADD COLUMN client_identity_id uuid REFERENCES security.client_identities(id);
CREATE UNIQUE INDEX one_capability_snapshot_per_authenticated_instance
  ON execution.worker_capability_snapshots(worker_instance_id) WHERE client_identity_id IS NOT NULL;
