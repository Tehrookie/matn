import {
  AccessDeniedError,
  hermesActions,
  type AuthorizedClient,
  type AuthorizedClientCredential,
  type PlatformAction,
  type PlatformAccess,
} from "./access.js";
import { digestSecret } from "../shared/identity.js";

export interface AuthorizationPrincipal {
  channelKind?: string;
  clientIdentityId: string;
  authorizationGrantId: string;
  authorizationPolicyId?: string;
  grantedActions: PlatformAction[];
  policyActions: PlatformAction[];
  channelActions: PlatformAction[];
}

export interface ClientCredentialPrincipal extends AuthorizationPrincipal {
  displayName: string;
}

export interface SessionPrincipal extends AuthorizationPrincipal {
  active: boolean;
  displayName?: string;
}

type AuditPrincipal = Pick<AuthorizationPrincipal, "clientIdentityId" | "authorizationGrantId">;

export interface OwnerSessionRecord {
  id: string;
  clientIdentityId: string;
  authorizationGrantId: string;
  tokenDigest: string;
  expiresAt: Date;
}

export interface AuditEventRecord {
  id: string;
  occurredAt: Date;
  clientIdentityId: string;
  authorizationGrantId: string;
  causeChain: string[];
  action: PlatformAction;
  outcome: "allowed" | "denied";
}

export interface AccessRepository {
  findClientByCredentialDigest(digest: string): Promise<ClientCredentialPrincipal | null>;
  createOwnerSession(session: OwnerSessionRecord, audit: AuditEventRecord): Promise<void>;
  findSessionByTokenDigest(
    digest: string,
    now: Date,
  ): Promise<SessionPrincipal | null>;
  appendAuditEvent(event: AuditEventRecord): Promise<void>;
}

interface AccessServiceDependencies {
  repository: AccessRepository;
  catalogActions: readonly PlatformAction[];
  clock: () => Date;
  createId: () => string;
  deriveSessionToken: (input: {
    clientCredential: string;
    idempotencyKey: string;
    sessionId: string;
  }) => string;
}

export function createAccessService(dependencies: AccessServiceDependencies): PlatformAccess {
  async function availableActions(principal: ClientCredentialPrincipal | SessionPrincipal): Promise<PlatformAction[]> {
    const actions: PlatformAction[] = [];
    for (const action of dependencies.catalogActions) {
      if (
        (principal.channelKind !== "hermes" || hermesActions.includes(action))
        && principal.grantedActions.includes(action)
        && principal.policyActions.includes(action)
        && principal.channelActions.includes(action)
      ) {
        actions.push(action);
      }
    }
    return actions;
  }

  function auditEvent(
    principal: AuditPrincipal,
    causeChain: string[],
    action: PlatformAction,
    outcome: "allowed" | "denied",
    occurredAt = dependencies.clock(),
  ): AuditEventRecord {
    return {
      id: dependencies.createId(),
      occurredAt,
      clientIdentityId: principal.clientIdentityId,
      authorizationGrantId: principal.authorizationGrantId,
      causeChain,
      action,
      outcome,
    };
  }

  return {
    async authorizeClientCredential({ clientCredential, action, causeChain }) {
      const principal = await dependencies.repository.findClientByCredentialDigest(
        digestSecret(clientCredential),
      );
      if (!principal) throw new AccessDeniedError("invalid_client_credential");

      const now = dependencies.clock();
      const allowed = await availableActions(principal);
      if (!allowed.includes(action)) {
        await dependencies.repository.appendAuditEvent(
          auditEvent(principal, causeChain, action, "denied", now),
        );
        throw new AccessDeniedError("action_not_authorized");
      }

      return {
        ...(principal.channelKind ? { channelKind: principal.channelKind } : {}),
        clientIdentityId: principal.clientIdentityId,
        authorizationGrantId: principal.authorizationGrantId,
        ...(principal.authorizationPolicyId ? { authorizationPolicyId: principal.authorizationPolicyId } : {}),
        displayName: principal.displayName,
        causeChain,
        availableActions: allowed,
      } satisfies AuthorizedClientCredential;
    },

    async createOwnerSession({
      client,
      clientCredential,
      idempotencyKey,
      sessionId,
      expiresAt,
    }) {
      const sessionToken = dependencies.deriveSessionToken({
        clientCredential,
        idempotencyKey,
        sessionId,
      });
      const now = dependencies.clock();
      const audit = auditEvent(client, client.causeChain, "OpenOwnerSession", "allowed", now);
      await dependencies.repository.createOwnerSession({
        id: sessionId,
        clientIdentityId: client.clientIdentityId,
        authorizationGrantId: client.authorizationGrantId,
        tokenDigest: digestSecret(sessionToken),
        expiresAt,
      }, audit);

      return {
        sessionToken,
        expiresAt: expiresAt.toISOString(),
        clientIdentity: {
          id: client.clientIdentityId,
          displayName: client.displayName,
        },
      };
    },

    async authorize({ sessionToken, action, causeChain }): Promise<AuthorizedClient> {
      const principal = await dependencies.repository.findSessionByTokenDigest(
        digestSecret(sessionToken),
        dependencies.clock(),
      );
      if (!principal) throw new AccessDeniedError("invalid_owner_session");

      if (!principal.active) {
        await dependencies.repository.appendAuditEvent(
          auditEvent(principal, causeChain, action, "denied"),
        );
        throw new AccessDeniedError("invalid_owner_session");
      }

      const allowed = await availableActions(principal);
      const outcome = allowed.includes(action) ? "allowed" : "denied";
      await dependencies.repository.appendAuditEvent(
        auditEvent(principal, causeChain, action, outcome),
      );
      if (outcome === "denied") throw new AccessDeniedError("action_not_authorized");

      return {
        ...(principal.channelKind ? { channelKind: principal.channelKind } : {}),
        clientIdentityId: principal.clientIdentityId,
        ...(principal.displayName ? { displayName: principal.displayName } : {}),
        authorizationGrantId: principal.authorizationGrantId,
        ...(principal.authorizationPolicyId ? { authorizationPolicyId: principal.authorizationPolicyId } : {}),
        causeChain,
        availableActions: allowed,
      };
    },

    async getClientCapabilities(client) {
      return {
        clientIdentityId: client.clientIdentityId,
        capabilities: client.availableActions,
      };
    },
  };
}
