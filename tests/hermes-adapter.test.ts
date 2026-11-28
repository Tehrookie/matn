import assert from "node:assert/strict";
import test from "node:test";
import { hermesActions, type PlatformAction } from "../src/security/access.js";
import { createAccessService, type AccessRepository } from "../src/security/service.js";
import { digestSecret } from "../src/shared/identity.js";
import { HermesAdapter } from "../src/hermes/adapter.js";
import { type HermesPlatformClient, PlatformAuthorizationError, PlatformError } from "../src/hermes/platform-client.js";
import { TestHermesTransport } from "../src/hermes/transport.js";
import type { HermesConfig } from "../src/hermes/config.js";
import type { HermesTask } from "../src/hermes/types.js";
import type { OperationRunView } from "../src/execution/service.js";
import type { WorkflowRunView } from "../src/workflows/service.js";
import type { ArtifactReadModel } from "../src/artifacts/service.js";
import type { SelectionRecommendationRecord } from "../src/experiments/types.js";
import { createPlatformInterface, type ControlPlaneRepository, type RequestContext, type OwnerActionRequestRecord } from "../src/control-plane/platform-interface.js";
import { unavailableDomainServices } from "./support/domain-services.js";

function createInMemoryAccessRepository() {
  const identities = new Map<string, {
    id: string;
    displayName: string;
    channelKind: string;
    instanceId: string;
    channelActions: PlatformAction[];
    revokedAt?: Date;
  }>();

  const credentials = new Map<string, {
    id: string;
    clientIdentityId: string;
    credentialDigest: string;
    revokedAt?: Date;
  }>();

  const grants = new Map<string, {
    id: string;
    clientIdentityId: string;
    grantedActions: PlatformAction[];
    expiresAt?: Date;
    revokedAt?: Date;
  }>();

  const policies = new Map<string, {
    id: string;
    clientIdentityId: string;
    allowedActions: PlatformAction[];
    revokedAt?: Date;
  }>();

  const sessions = new Map<string, {
    id: string;
    clientIdentityId: string;
    authorizationGrantId: string;
    tokenDigest: string;
    expiresAt: Date;
    revokedAt?: Date;
  }>();

  const auditEvents: Array<{
    id: string;
    occurredAt: Date;
    clientIdentityId: string;
    authorizationGrantId: string;
    causeChain: string[];
    action: string;
    outcome: string;
  }> = [];

  const repo: AccessRepository & {
    bootstrapClientIdentity: (input: {
      displayName: string;
      channelKind: string;
      instanceId: string;
      clientCredential: string;
      grantedActions: readonly PlatformAction[];
      policyActions: readonly PlatformAction[];
      channelActions: readonly PlatformAction[];
      now: Date;
      createId: () => string;
    }) => Promise<void>;
    identities: typeof identities;
    grants: typeof grants;
    policies: typeof policies;
    auditEvents: typeof auditEvents;
  } = {
    identities,
    grants,
    policies,
    auditEvents,
    async bootstrapClientIdentity(input) {
      let identity = [...identities.values()].find(
        (i) => i.channelKind === input.channelKind && i.instanceId === input.instanceId,
      );
      if (!identity) {
        const id = input.createId();
        identity = {
          id,
          displayName: input.displayName,
          channelKind: input.channelKind,
          instanceId: input.instanceId,
          channelActions: [...input.channelActions],
        };
        identities.set(id, identity);

        const credId = input.createId();
        credentials.set(credId, {
          id: credId,
          clientIdentityId: id,
          credentialDigest: digestSecret(input.clientCredential),
        });

        const grantId = input.createId();
        grants.set(grantId, {
          id: grantId,
          clientIdentityId: id,
          grantedActions: [...input.grantedActions],
        });

        const policyId = input.createId();
        policies.set(policyId, {
          id: policyId,
          clientIdentityId: id,
          allowedActions: [...input.policyActions],
        });
      }
    },

    async findClientByCredentialDigest(digest) {
      for (const cred of credentials.values()) {
        if (cred.credentialDigest === digest && !cred.revokedAt) {
          const identity = identities.get(cred.clientIdentityId);
          if (!identity || identity.revokedAt) return null;
          const grant = [...grants.values()].find(
            (g) => g.clientIdentityId === identity.id && !g.revokedAt,
          );
          if (!grant) return null;
          const policy = [...policies.values()].find(
            (p) => p.clientIdentityId === identity.id && !p.revokedAt,
          );
          return {
            clientIdentityId: identity.id,
            displayName: identity.displayName,
            authorizationGrantId: grant.id,
            ...(policy ? { authorizationPolicyId: policy.id } : {}),
            grantedActions: grant.grantedActions,
            policyActions: policy ? policy.allowedActions : [],
            channelActions: identity.channelActions,
          };
        }
      }
      return null;
    },

    async createOwnerSession(session, audit) {
      sessions.set(session.id, {
        id: session.id,
        clientIdentityId: session.clientIdentityId,
        authorizationGrantId: session.authorizationGrantId,
        tokenDigest: session.tokenDigest,
        expiresAt: session.expiresAt,
      });
      auditEvents.push(audit);
    },

    async findSessionByTokenDigest(digest, now) {
      for (const session of sessions.values()) {
        if (session.tokenDigest === digest) {
          const identity = identities.get(session.clientIdentityId);
          const grant = grants.get(session.authorizationGrantId);
          const policy = [...policies.values()].find(
            (p) => p.clientIdentityId === session.clientIdentityId && !p.revokedAt,
          );
          const active = !session.revokedAt
            && session.expiresAt > now
            && !identity?.revokedAt
            && !grant?.revokedAt
            && (!grant?.expiresAt || grant.expiresAt > now);
          return {
            channelKind: identity?.channelKind ?? "unknown",
            clientIdentityId: session.clientIdentityId,
            displayName: identity?.displayName ?? "Hermes Agent",
            authorizationGrantId: session.authorizationGrantId,
            ...(policy ? { authorizationPolicyId: policy.id } : {}),
            grantedActions: grant ? grant.grantedActions : [],
            policyActions: policy ? policy.allowedActions : [],
            channelActions: identity ? identity.channelActions : [],
            active,
          };
        }
      }
      return null;
    },

    async appendAuditEvent(event) {
      auditEvents.push(event);
    },
  };

  return repo;
}

test("Hermes Client Identity has scoped grant excluding ApproveDisclosurePlan and SetOwnerDefault", async () => {
  const repo = createInMemoryAccessRepository();
  let idCounter = 1;
  const createId = () => `019a0000-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;

  await repo.bootstrapClientIdentity({
    displayName: "Hermes Agent (local-hermes-1)",
    channelKind: "hermes",
    instanceId: "local-hermes-1",
    clientCredential: "hermes-secret-credential",
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date("2026-10-01T12:00:00.000Z"),
    createId,
  });

  const access = createAccessService({
    repository: repo,
    catalogActions: [...hermesActions, "ApproveDisclosurePlan", "SetOwnerDefault", "ApplyOwnerPromotion"],
    clock: () => new Date("2026-10-01T12:00:00.000Z"),
    createId,
    deriveSessionToken: () => "hermes-session-token",
  });

  const authorizedCred = await access.authorizeClientCredential({
    clientCredential: "hermes-secret-credential",
    action: "OpenOwnerSession",
    causeChain: ["owner:instruction-1"],
  });

  const sessionReceipt = await access.createOwnerSession({
    client: authorizedCred,
    clientCredential: "hermes-secret-credential",
    idempotencyKey: "open-hermes-1",
    sessionId: createId(),
    expiresAt: new Date("2026-10-01T12:15:00.000Z"),
  });

  const client = await access.authorize({
    sessionToken: sessionReceipt.sessionToken,
    action: "GetClientCapabilities",
    causeChain: ["owner:instruction-1", "hermes:step-1"],
  });

  const capabilities = await access.getClientCapabilities(client);
  assert.equal(capabilities.clientIdentityId, authorizedCred.clientIdentityId);

  // Allowed actions in scoped grant
  assert.ok(capabilities.capabilities.includes("StartOperationRun"));
  assert.ok(capabilities.capabilities.includes("GetOperationRun"));
  assert.ok(capabilities.capabilities.includes("StartWorkflowRun"));
  assert.ok(capabilities.capabilities.includes("GetWorkflowRun"));
  assert.ok(capabilities.capabilities.includes("CreateDownloadGrant"));
  assert.ok(capabilities.capabilities.includes("DownloadArtifact"));
  assert.ok(capabilities.capabilities.includes("CreateSelectionRecommendation"));
  assert.ok(capabilities.capabilities.includes("CreateOwnerActionRequest"));

  // Strictly forbidden actions must NOT be in capabilities
  assert.ok(!capabilities.capabilities.includes("ApproveDisclosurePlan"), "Hermes must not possess ApproveDisclosurePlan");
  assert.ok(!capabilities.capabilities.includes("SetOwnerDefault"), "Hermes must not possess SetOwnerDefault");
  assert.ok(!capabilities.capabilities.includes("ApplyOwnerPromotion"), "Hermes must not possess ApplyOwnerPromotion");
  assert.ok(!capabilities.capabilities.includes("ApplyPlatformPromotion"), "Hermes must not possess ApplyPlatformPromotion");
  assert.ok(!capabilities.capabilities.includes("CreateEasyModeGrant"), "Hermes must not possess CreateEasyModeGrant");
  assert.ok(!capabilities.capabilities.includes("PurgeArtifactNow"), "Hermes must not possess PurgeArtifactNow");

  // Attempting unauthorized action must fail closed
  await assert.rejects(
    async () => {
      await access.authorize({
        sessionToken: sessionReceipt.sessionToken,
        action: "ApproveDisclosurePlan",
        causeChain: ["owner:instruction-1", "hermes:attempt-approval"],
      });
    },
    { name: "AccessDeniedError", code: "action_not_authorized" },
  );

  await assert.rejects(
    async () => {
      await access.authorize({
        sessionToken: sessionReceipt.sessionToken,
        action: "SetOwnerDefault",
        causeChain: ["owner:instruction-1", "hermes:attempt-default"],
      });
    },
    { name: "AccessDeniedError", code: "action_not_authorized" },
  );
});

test("Platform Interface explicitly forbids Hermes from approving disclosures even with session", async () => {
  let idCounter = 1;
  const createId = () => `019a0000-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;

  const platform = createPlatformInterface({
    ...unavailableDomainServices(),
    access: {
      authorizeClientCredential: async () => { throw new Error("not needed"); },
      createOwnerSession: async () => { throw new Error("not needed"); },
      getClientCapabilities: async () => ({ clientIdentityId: "hermes-1", displayName: "Hermes Agent", capabilities: [...hermesActions] }),
      authorize: async () => ({
        clientIdentityId: "hermes-1",
        authorizationGrantId: "grant-1",
        displayName: "Hermes Agent",
        channelKind: "hermes",
        causeChain: ["owner-req-1", "hermes-step-1"],
        availableActions: [...hermesActions],
      }),
    },
    queryStatus: async () => { throw new Error("not needed"); },
    repository: {
      resolveCommand: async () => ({
        resourceId: "op-1",
        expiresAt: new Date(Date.now() + 60000),
      }),
      completeCommand: async () => {},
    },
    clock: () => new Date("2026-10-01T12:00:00.000Z"),
    createId,
  });

  await assert.rejects(
    async () => {
      await platform.approveDisclosurePlan!({
        sessionToken: "hermes-session-token",
        operationRunId: "op-1",
        idempotencyKey: "hermes-approve-attempt",
        nonce: "nonce-123",
        expectedVersion: 1,
        context: { causeChain: ["owner-req-1", "hermes-step-1"] },
      });
    },
    { name: "AccessDeniedError", code: "action_not_authorized" },
  );
});

const defaultHermesConfig: HermesConfig = {
  clientCredential: "hermes-secret-credential",
  clientInstanceId: "local-hermes-1",
  apiInternalUrl: "http://127.0.0.1:3000",
  pollIntervalMs: 10,
  requestTimeoutMs: 5000,
};

function mockOperationRunView(overrides: Partial<OperationRunView> = {}): OperationRunView {
  return {
    schemaVersion: "operation-run-v1",
    id: "op-run-123",
    resourceVersion: 1,
    allowedActions: ["RequestOperationCancellation"],
    capability: "ExtractDigitalPdf",
    status: "Queued",
    phase: "Queued",
    warnings: [],
    selectionDecision: {
      reason: "Platform Default",
      provider: "local-python",
      providerRevision: "rev-1",
      adapter: "pdf-extractor",
      adapterRevision: "rev-1",
      exclusions: [],
      effectiveSettings: {},
    },
    catalogSnapshot: { revision: "rev-1" },
    resultSource: { kind: "Execution" },
    ...overrides,
  };
}

function mockWorkflowRunView(overrides: Partial<WorkflowRunView> = {}): WorkflowRunView {
  return {
    schemaVersion: "workflow-run-v1",
    id: "wf-run-123",
    workflowDefinitionId: "wf-def-1",
    workflowDefinitionRevision: 1,
    workflowDefinitionRevisionId: "wf-rev-1",
    status: "Running",
    currentStepId: "step-1",
    inputs: {},
    originContext: { correlationId: "c1", causationId: "c2", clientIdentityId: "hermes-1" },
    policies: {},
    stepInstances: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function mockArtifactReadModel(overrides: Partial<ArtifactReadModel> = {}): ArtifactReadModel {
  return {
    schemaVersion: "artifact-v1",
    id: "art-1",
    resourceVersion: 1,
    allowedActions: ["DownloadArtifact", "GetArtifact"],
    disposition: "Available",
    contentDescriptor: {
      mediaType: "application/pdf",
      sizeBytes: 1024,
      sha256: "abc123",
    },
    ...overrides,
  };
}

function mockRecommendationRecord(overrides: Partial<SelectionRecommendationRecord> = {}): SelectionRecommendationRecord {
  return {
    id: "rec-1",
    experimentId: "exp-1",
    variantId: "var-1",
    artifactId: "art-1",
    targetPurpose: "experiment_selection",
    recommendedBy: "hermes-1",
    authority: { clientIdentityId: "hermes-1" },
    reason: "Superior accuracy",
    status: "Recommended",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function mockOwnerActionRequest(overrides: Partial<OwnerActionRequestRecord> = {}): OwnerActionRequestRecord {
  return {
    id: "action-req-1",
    actionType: "SetOwnerDefault",
    targetResource: "experiments/exp-1",
    proposedChange: { defaultVariant: "var-1" },
    reason: "Best performing candidate",
    requestedBy: "hermes-1",
    authority: {
      clientIdentityId: "hermes-1",
    },
    status: "PendingOwnerReview",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function createStubHermesPlatformClient(overrides: Partial<HermesPlatformClient> = {}): HermesPlatformClient {
  return {
    ensureSession: async () => "stub-hermes-session-token",
    getStatus: async () => ({ status: "ready", services: { api: "available" } }),
    getCapabilities: async () => [...hermesActions],
    startOperationRun: async (input) => mockOperationRunView({
      id: "op-run-123",
      capability: input.capability as any,
      status: "Queued",
    }),
    getOperationRun: async (id) => mockOperationRunView({
      id,
      status: "Succeeded",
    }),
    cancelOperationRun: async (id, input) => mockOperationRunView({
      id,
      status: "Cancelled",
    }),
    startWorkflowRun: async (input) => mockWorkflowRunView({
      id: "wf-run-123",
      workflowDefinitionId: input.workflowDefinitionId,
      status: "Running",
      inputs: input.inputs,
    }),
    getWorkflowRun: async (id) => mockWorkflowRunView({
      id,
      status: "Succeeded",
      currentStepId: "step-end",
    }),
    cancelWorkflowRun: async (id) => mockWorkflowRunView({
      id,
      status: "Cancelled",
    }),
    holdWorkflowRun: async (id) => mockWorkflowRunView({
      id,
      status: "Held",
    }),
    resumeWorkflowRun: async (id) => mockWorkflowRunView({
      id,
      status: "Running",
    }),
    rerunWorkflowStep: async (id, stepId) => mockWorkflowRunView({
      id,
      status: "Running",
      currentStepId: stepId,
    }),
    getArtifact: async (id) => mockArtifactReadModel({ id }),
    createDownloadGrant: async (artifactId, input) => ({
      id: "grant-receipt-1",
      token: "download-token-xyz",
      artifactId,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      maximumBytes: input.maximumBytes ?? 50 * 1024 * 1024,
    }),
    downloadArtifact: async () => ({
      buffer: Buffer.from("pdf-artifact-data"),
      mediaType: "application/pdf",
    }),
    createSelectionRecommendation: async (experimentId, input) => mockRecommendationRecord({
      id: "rec-1",
      experimentId,
      variantId: input.variantId,
      artifactId: input.artifactId,
      targetPurpose: input.targetPurpose,
      reason: input.reason,
      metrics: input.metrics,
      confidence: input.confidence,
      notes: input.notes,
    }),
    getSelectionRecommendation: async (experimentId, recommendationId) => mockRecommendationRecord({
      id: recommendationId,
      experimentId,
    }),
    getSelectionRecommendations: async (experimentId) => [
      mockRecommendationRecord({ experimentId }),
    ],
    createOwnerActionRequest: async (input) => mockOwnerActionRequest({
      id: "action-req-1",
      actionType: input.actionType,
      targetResource: input.targetResource,
      proposedChange: input.proposedChange,
      reason: input.reason,
      metadata: input.metadata,
    }),
    getOwnerActionRequest: async (id) => mockOwnerActionRequest({ id }),
    listOwnerActionRequests: async () => [],
    approveDisclosurePlan: async () => { throw new PlatformAuthorizationError("action_not_authorized", "Forbidden", 403); },
    ...overrides,
  };
}

test("HermesAdapter executes operations within grant with causal correlation", async () => {
  const platform = createStubHermesPlatformClient();
  const transport = new TestHermesTransport();
  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
    transport,
  });

  const task: HermesTask = {
    kind: "run_operation",
    taskId: "task-op-1",
    ownerRequestId: "owner-request-uuid-1",
    correlationId: "correlation-uuid-1",
    causeChain: ["owner-root-uuid-0"],
    capability: "ExtractDigitalPdf",
    parameters: { mode: "digital" },
  };

  const outcome = await adapter.processTask(task);
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.correlationId, "correlation-uuid-1");
  assert.equal(outcome.causationId, "owner-request-uuid-1");
  assert.deepEqual(outcome.causeChain, ["correlation-uuid-1", "owner-root-uuid-0", "owner-request-uuid-1"]);
  assert.equal((outcome.data as { id: string }).id, "op-run-123");
  assert.equal(transport.getOutcome("task-op-1")?.status, "succeeded");
});

test("HermesAdapter handles AwaitingApproval safely without self-approving and creates OwnerActionRequest", async () => {
  let createdActionRequest = false;
  let attemptedApprove = false;

  const platform = createStubHermesPlatformClient({
    startOperationRun: async () => mockOperationRunView({
      id: "op-awaiting-1",
      capability: "OcrScannedPdf",
      status: "AwaitingApproval",
      phase: "AwaitingApproval",
    }),
    createOwnerActionRequest: async (input) => {
      createdActionRequest = true;
      assert.equal(input.actionType, "ApproveDisclosurePlan");
      assert.equal(input.targetResource, "operation_runs/op-awaiting-1");
      return mockOwnerActionRequest({
        id: "req-disclosure-1",
        actionType: input.actionType,
        targetResource: input.targetResource,
        proposedChange: input.proposedChange,
        reason: input.reason,
      });
    },
    approveDisclosurePlan: async () => {
      attemptedApprove = true;
      throw new Error("Hermes should NEVER call approveDisclosurePlan");
    },
  });

  const transport = new TestHermesTransport();
  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
    transport,
  });

  const task: HermesTask = {
    kind: "run_operation",
    taskId: "task-disclosure-test",
    ownerRequestId: "owner-req-disc",
    capability: "OcrScannedPdf",
  };

  const outcome = await adapter.processTask(task);
  assert.equal(outcome.status, "awaiting_approval");
  assert.equal(createdActionRequest, true, "Must generate OwnerActionRequest alerting Owner");
  assert.equal(attemptedApprove, false, "Must NEVER call approveDisclosurePlan");
});

test("HermesAdapter executes workflow runs and lifecycle controls within grant", async () => {
  const platform = createStubHermesPlatformClient();
  const transport = new TestHermesTransport();
  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
    transport,
  });

  // Start workflow
  const startOutcome = await adapter.processTask({
    kind: "run_workflow",
    taskId: "task-wf-1",
    ownerRequestId: "owner-req-wf",
    workflowDefinitionId: "wf-def-1",
    inputs: { file: "doc.pdf" },
  });
  assert.equal(startOutcome.status, "succeeded");
  assert.equal((startOutcome.data as { id: string }).id, "wf-run-123");

  // Hold workflow
  const holdOutcome = await adapter.processTask({
    kind: "hold_workflow",
    taskId: "task-wf-hold",
    ownerRequestId: "owner-req-hold",
    workflowRunId: "wf-run-123",
    reason: "Hold for inspection",
  });
  assert.equal(holdOutcome.status, "succeeded");
  assert.equal((holdOutcome.data as { status: string }).status, "Held");

  // Resume workflow
  const resumeOutcome = await adapter.processTask({
    kind: "resume_workflow",
    taskId: "task-wf-resume",
    ownerRequestId: "owner-req-resume",
    workflowRunId: "wf-run-123",
  });
  assert.equal(resumeOutcome.status, "succeeded");
  assert.equal((resumeOutcome.data as { status: string }).status, "Running");

  // Rerun step
  const rerunOutcome = await adapter.processTask({
    kind: "rerun_step",
    taskId: "task-wf-rerun",
    ownerRequestId: "owner-req-rerun",
    workflowRunId: "wf-run-123",
    stepId: "step-ocr",
  });
  assert.equal(rerunOutcome.status, "succeeded");

  // Cancel workflow
  const cancelOutcome = await adapter.processTask({
    kind: "cancel_workflow",
    taskId: "task-wf-cancel",
    ownerRequestId: "owner-req-cancel",
    workflowRunId: "wf-run-123",
    reason: "No longer needed",
  });
  assert.equal(cancelOutcome.status, "succeeded");
  assert.equal((cancelOutcome.data as { status: string }).status, "Cancelled");
});

test("HermesAdapter creates SelectionRecommendation and does NOT mutate defaults directly", async () => {
  let createdRecommendation = false;
  const platform = createStubHermesPlatformClient({
    createSelectionRecommendation: async (experimentId, input) => {
      createdRecommendation = true;
      assert.equal(experimentId, "exp-ocr-1");
      assert.equal(input.variantId, "candidate-variant-a");
      assert.equal(input.reason, "Candidate variant A showed 15% better accuracy");
      assert.equal(input.confidence, 0.98);
      return mockRecommendationRecord({
        id: "rec-999",
        experimentId,
        variantId: input.variantId,
        artifactId: input.artifactId,
        targetPurpose: input.targetPurpose,
        reason: input.reason,
        metrics: input.metrics,
        confidence: input.confidence,
        notes: input.notes,
      });
    },
  });

  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
  });

  const outcome = await adapter.processTask({
    kind: "create_recommendation",
    taskId: "task-rec-1",
    ownerRequestId: "owner-req-rec",
    experimentId: "exp-ocr-1",
    candidateResultId: "candidate-variant-a",
    reason: "Candidate variant A showed 15% better accuracy",
    metrics: { accuracy: 0.98, cer: 0.02 },
    confidence: 0.98,
    notes: "Tested on 50 scanned legal documents",
  });

  assert.equal(outcome.status, "succeeded");
  assert.equal(createdRecommendation, true);
  assert.equal((outcome.data as { id: string }).id, "rec-999");
});

test("HermesAdapter creates OwnerActionRequest instead of modifying platform defaults", async () => {
  let createdRequest = false;
  const platform = createStubHermesPlatformClient({
    createOwnerActionRequest: async (input) => {
      createdRequest = true;
      assert.equal(input.actionType, "SetOwnerDefault");
      assert.equal(input.targetResource, "experiments/exp-ocr-1");
      assert.equal(input.reason, "Recommend setting default provider to Azure DI");
      return mockOwnerActionRequest({
        id: "oar-123",
        actionType: input.actionType,
        targetResource: input.targetResource,
        proposedChange: input.proposedChange,
        reason: input.reason,
      });
    },
  });

  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
  });

  const outcome = await adapter.processTask({
    kind: "create_owner_action_request",
    taskId: "task-oar-1",
    ownerRequestId: "owner-req-oar",
    title: "Set Default",
    description: "Set default provider for OCR",
    actionType: "SetOwnerDefault",
    targetResource: { type: "experiments", id: "exp-ocr-1" },
    proposedPayload: { defaultProvider: "azure-di" },
    reason: "Recommend setting default provider to Azure DI",
  });

  assert.equal(outcome.status, "succeeded");
  assert.equal(createdRequest, true);
  assert.equal((outcome.data as { id: string }).id, "oar-123");
});

test("HermesAdapter downloads artifact within download grant", async () => {
  const platform = createStubHermesPlatformClient();
  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
  });

  const outcome = await adapter.processTask({
    kind: "download_artifact",
    taskId: "task-dl-1",
    ownerRequestId: "owner-req-dl",
    artifactId: "art-pdf-123",
    maximumBytes: 1024 * 1024,
  });

  assert.equal(outcome.status, "succeeded");
  const data = outcome.data as { grantReceipt: { id: string }; mediaType: string; byteSize: number };
  assert.equal(data.grantReceipt.id, "grant-receipt-1");
  assert.equal(data.mediaType, "application/pdf");
  assert.ok(data.byteSize > 0);
  assert.equal("token" in data.grantReceipt, false);
  assert.equal(Buffer.from((data as unknown as { contentBase64: string }).contentBase64, "base64").toString(), "pdf-artifact-data");
});

test("HermesAdapter in-flight grant narrowing rejects subsequent tasks closed", async () => {
  const platform = createStubHermesPlatformClient({
    startWorkflowRun: async () => {
      throw new PlatformAuthorizationError("action_not_authorized", "Grant does not permit StartWorkflowRun", 403);
    },
  });

  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
  });

  const outcome = await adapter.processTask({
    kind: "run_workflow",
    taskId: "task-wf-narrowed",
    ownerRequestId: "owner-req-narrowed",
    workflowDefinitionId: "wf-def-1",
    inputs: {},
  });

  assert.equal(outcome.status, "rejected");
  assert.equal(outcome.error?.code, "action_not_authorized");
  assert.equal(outcome.error?.statusCode, 403);
});

test("HermesAdapter redacts secrets and raw tokens in error messages", async () => {
  const platform = createStubHermesPlatformClient({
    getArtifact: async () => {
      throw new PlatformError(
        "upstream_failure",
        "Failed fetching artifact: Authorization: Bearer secret_token_xyz_12345 clientCredential=super-secret-password-999",
        500,
      );
    },
  });

  const adapter = new HermesAdapter({
    config: defaultHermesConfig,
    platform,
  });

  const outcome = await adapter.processTask({
    kind: "get_artifact",
    taskId: "task-art-redact",
    ownerRequestId: "owner-req-redact",
    artifactId: "art-sensitive",
  });

  assert.equal(outcome.status, "failed");
  assert.ok(!outcome.error?.message.includes("secret_token_xyz_12345"), "Must not leak raw bearer token");
  assert.ok(!outcome.error?.message.includes("super-secret-password-999"), "Must not leak raw client credential");
  assert.ok(outcome.error?.message.includes("Bearer [REDACTED]"));
  assert.ok(outcome.error?.message.includes("clientCredential=[REDACTED]"));
});

test("Hermes Client Identity startup resilience: bootstrap does not re-widen revoked grants", async () => {
  const repo = createInMemoryAccessRepository();
  let idCounter = 1;
  const createId = () => `019a0000-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;

  // 1. Initial bootstrap
  await repo.bootstrapClientIdentity({
    displayName: "Hermes Agent (local-hermes-1)",
    channelKind: "hermes",
    instanceId: "local-hermes-1",
    clientCredential: "hermes-secret-credential",
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date("2026-10-01T12:00:00.000Z"),
    createId,
  });

  // Verify initial grant has StartWorkflowRun
  const initialGrant = [...repo.grants.values()][0]!;
  assert.ok(initialGrant.grantedActions.includes("StartWorkflowRun"));

  // 2. Owner narrows grant at runtime by revoking StartWorkflowRun
  initialGrant.grantedActions = initialGrant.grantedActions.filter((a) => a !== "StartWorkflowRun");
  assert.ok(!initialGrant.grantedActions.includes("StartWorkflowRun"));

  // 3. Platform restarts and re-runs bootstrapClientIdentity
  await repo.bootstrapClientIdentity({
    displayName: "Hermes Agent (local-hermes-1)",
    channelKind: "hermes",
    instanceId: "local-hermes-1",
    clientCredential: "hermes-secret-credential",
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date("2026-10-01T12:30:00.000Z"),
    createId,
  });

  // 4. Verify StartWorkflowRun is NOT re-added (runtime narrowing preserved across restarts)
  const postRestartGrant = [...repo.grants.values()][0]!;
  assert.ok(
    !postRestartGrant.grantedActions.includes("StartWorkflowRun"),
    "Startup bootstrap must NOT re-widen or restore narrowed actions",
  );
});

test("TestHermesTransport test stub simulates queueing, polling, disconnects, and reconnects", async () => {
  const transport = new TestHermesTransport();

  const task: HermesTask = {
    kind: "get_operation",
    taskId: "t-1",
    ownerRequestId: "o-1",
    operationRunId: "op-1",
  };

  transport.enqueueTask(task);
  const polled = await transport.pollNextTask();
  assert.equal(polled?.taskId, "t-1");

  // Empty queue returns null
  assert.equal(await transport.pollNextTask(), null);

  // Publish outcome
  await transport.publishOutcome({
    taskId: "t-1",
    ownerRequestId: "o-1",
    status: "succeeded",
    correlationId: "o-1",
    causationId: "o-1",
    causeChain: ["o-1"],
    completedAt: new Date().toISOString(),
  });
  assert.equal(transport.getOutcome("t-1")?.status, "succeeded");

  // Simulate disconnect
  transport.setDisconnected(true);
  await assert.rejects(async () => transport.pollNextTask(), /Transport disconnected/);
  await assert.rejects(async () => transport.publishOutcome({
    taskId: "t-2",
    ownerRequestId: "o-2",
    status: "failed",
    correlationId: "o-2",
    causationId: "o-2",
    causeChain: ["o-2"],
    completedAt: new Date().toISOString(),
  }), /Transport disconnected/);

  // Reconnect
  transport.setDisconnected(false);
  assert.equal(await transport.pollNextTask(), null);
});



test("Hermes retries an interrupted outcome delivery without executing the accepted task again", async () => {
  let executions = 0, deliveries = 0;
  let delivered!: () => void;
  const delivery = new Promise<void>(resolve => { delivered = resolve; });
  const transport = new TestHermesTransport();
  transport.enqueueTask({ kind: "get_operation", taskId: "retry-outcome", ownerRequestId: "owner-request", operationRunId: "operation" });
  const publish = transport.publishOutcome.bind(transport);
  transport.publishOutcome = async outcome => {
    if (++deliveries === 1) throw new Error("network interruption");
    await publish(outcome); delivered();
  };
  const adapter = new HermesAdapter({ config: defaultHermesConfig, transport,
    platform: createStubHermesPlatformClient({ getOperationRun: async () => { executions++; return mockOperationRunView(); } }) });
  await adapter.start();
  await delivery;
  await adapter.stop();
  assert.equal(executions, 1);
  assert.equal(transport.getOutcome("retry-outcome")?.status, "succeeded");
});
