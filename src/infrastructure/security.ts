import type { Pool, PoolClient } from "pg";

import type { PlatformAction } from "../security/access.js";
import { digestSecret } from "../shared/identity.js";
import type {
  AccessRepository,
  AuditEventRecord,
  ClientCredentialPrincipal,
  OwnerSessionRecord,
  SessionPrincipal,
} from "../security/service.js";

interface ClientCredentialRow {
  client_identity_id: string;
  display_name: string;
  authorization_grant_id: string;
  authorization_policy_id: string | null;
  granted_actions: PlatformAction[];
  policy_actions: PlatformAction[];
  channel_actions: PlatformAction[];
}

interface ActiveSessionRow {
  channel_kind: string;
  client_identity_id: string;
  display_name: string;
  authorization_grant_id: string;
  authorization_policy_id: string | null;
  granted_actions: PlatformAction[];
  policy_actions: PlatformAction[];
  channel_actions: PlatformAction[];
  active: boolean;
}

interface ClientIdentityRow {
  id: string;
}

export interface BootstrapClientInput {
  displayName: string;
  channelKind: string;
  instanceId: string;
  clientCredential: string;
  grantedActions: readonly PlatformAction[];
  policyActions: readonly PlatformAction[];
  channelActions: readonly PlatformAction[];
  now: Date;
  createId: () => string;
}

export interface PostgresAccessRepository extends AccessRepository {
  bootstrapClientIdentity(input: BootstrapClientInput): Promise<void>;
}

async function findOrCreateClientIdentity(
  client: PoolClient,
  input: BootstrapClientInput,
): Promise<{ id: string; created: boolean }> {
  const existing = await client.query<ClientIdentityRow>(
    `SELECT id
      FROM security.client_identities
      WHERE channel_kind = $1 AND instance_id = $2`,
    [input.channelKind, input.instanceId],
  );
  if (existing.rows[0]) {
    return { id: existing.rows[0].id, created: false };
  }

  const id = input.createId();
  await client.query(
    `INSERT INTO security.client_identities
       (id, display_name, channel_kind, instance_id, channel_actions, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      input.displayName,
      input.channelKind,
      input.instanceId,
      [...input.channelActions],
      input.now,
    ],
  );
  return { id, created: true };
}

export function createPostgresAccessRepository(pool: Pool): PostgresAccessRepository {
  return {
    async bootstrapClientIdentity(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const identity = await findOrCreateClientIdentity(client, input);
        const clientIdentityId = identity.id;
        const credentialDigest = digestSecret(input.clientCredential);

        if (!identity.created) {
          const configuredCredential = await client.query(
            `SELECT 1
               FROM security.client_credentials
              WHERE client_identity_id = $1
                AND credential_digest = $2
                AND revoked_at IS NULL`,
            [clientIdentityId, credentialDigest],
          );
          if (!configuredCredential.rowCount) {
            throw new Error("Configured Web Client Identity credential does not match the active credential.");
          }
          await client.query("COMMIT");
          return;
        }

        await client.query(
          `INSERT INTO security.client_credentials
             (id, client_identity_id, credential_digest, created_at)
           VALUES ($1, $2, $3, $4)`,
          [input.createId(), clientIdentityId, credentialDigest, input.now],
        );

        await client.query(
          `INSERT INTO security.authorization_grants
             (id, client_identity_id, granted_actions, created_at)
           VALUES ($1, $2, $3, $4)`,
          [input.createId(), clientIdentityId, [...input.grantedActions], input.now],
        );
        await client.query(
          `INSERT INTO security.authorization_policies
             (id, client_identity_id, allowed_actions, created_at)
           VALUES ($1, $2, $3, $4)`,
          [input.createId(), clientIdentityId, [...input.policyActions], input.now],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async findClientByCredentialDigest(credentialDigest): Promise<ClientCredentialPrincipal | null> {
      const result = await pool.query<ClientCredentialRow>(
        `SELECT identity.id AS client_identity_id,
                identity.display_name,
                authorization_grant.id AS authorization_grant_id,
                policy.id AS authorization_policy_id,
                authorization_grant.granted_actions,
                COALESCE(policy.allowed_actions, ARRAY[]::text[]) AS policy_actions,
                identity.channel_actions
           FROM security.client_credentials credential
           JOIN security.client_identities identity
             ON identity.id = credential.client_identity_id
           JOIN security.authorization_grants authorization_grant
             ON authorization_grant.client_identity_id = identity.id
           LEFT JOIN security.authorization_policies policy
             ON policy.client_identity_id = identity.id AND policy.revoked_at IS NULL
          WHERE credential.credential_digest = $1
            AND credential.revoked_at IS NULL
            AND identity.revoked_at IS NULL
            AND authorization_grant.revoked_at IS NULL
            AND (authorization_grant.expires_at IS NULL OR authorization_grant.expires_at > now())
          ORDER BY authorization_grant.created_at DESC
          LIMIT 1`,
        [credentialDigest],
      );
      const row = result.rows[0];
      return row ? {
        clientIdentityId: row.client_identity_id,
        displayName: row.display_name,
        authorizationGrantId: row.authorization_grant_id,
        ...(row.authorization_policy_id ? { authorizationPolicyId: row.authorization_policy_id } : {}),
        grantedActions: row.granted_actions,
        policyActions: row.policy_actions,
        channelActions: row.channel_actions,
      } : null;
    },

    async createOwnerSession(session: OwnerSessionRecord, audit: AuditEventRecord) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO security.owner_sessions
             (id, client_identity_id, authorization_grant_id, token_digest, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [
            session.id,
            session.clientIdentityId,
            session.authorizationGrantId,
            session.tokenDigest,
            audit.occurredAt,
            session.expiresAt,
          ],
        );
        await client.query(
          `INSERT INTO control_plane.audit_events
             (id, occurred_at, client_identity_id, authorization_grant_id, cause_chain, action, outcome)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            audit.id,
            audit.occurredAt,
            audit.clientIdentityId,
            audit.authorizationGrantId,
            audit.causeChain,
            audit.action,
            audit.outcome,
          ],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async findSessionByTokenDigest(tokenDigest, now): Promise<SessionPrincipal | null> {
      const result = await pool.query<ActiveSessionRow>(
        `SELECT identity.id AS client_identity_id,
                identity.display_name, identity.channel_kind,
                authorization_grant.id AS authorization_grant_id,
                policy.id AS authorization_policy_id,
                authorization_grant.granted_actions,
                COALESCE(policy.allowed_actions, ARRAY[]::text[]) AS policy_actions,
                identity.channel_actions,
                (session.revoked_at IS NULL
                  AND session.expires_at > $2
                  AND identity.revoked_at IS NULL
                  AND authorization_grant.revoked_at IS NULL
                  AND (authorization_grant.expires_at IS NULL OR authorization_grant.expires_at > $2)) AS active
           FROM security.owner_sessions session
           JOIN security.client_identities identity ON identity.id = session.client_identity_id
           JOIN security.authorization_grants authorization_grant
             ON authorization_grant.id = session.authorization_grant_id
           LEFT JOIN security.authorization_policies policy
             ON policy.client_identity_id = identity.id AND policy.revoked_at IS NULL
          WHERE session.token_digest = $1
          LIMIT 1`,
        [tokenDigest, now],
      );
      const row = result.rows[0];
      return row ? {
        channelKind: row.channel_kind,
        clientIdentityId: row.client_identity_id,
        displayName: row.display_name,
        authorizationGrantId: row.authorization_grant_id,
        ...(row.authorization_policy_id ? { authorizationPolicyId: row.authorization_policy_id } : {}),
        grantedActions: row.granted_actions,
        policyActions: row.policy_actions,
        channelActions: row.channel_actions,
        active: row.active,
      } : null;
    },

    async appendAuditEvent(event: AuditEventRecord) {
      await pool.query(
        `INSERT INTO control_plane.audit_events
           (id, occurred_at, client_identity_id, authorization_grant_id, cause_chain, action, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          event.id,
          event.occurredAt,
          event.clientIdentityId,
          event.authorizationGrantId,
          event.causeChain,
          event.action,
          event.outcome,
        ],
      );
    },
  };
}
