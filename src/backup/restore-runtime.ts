import type { Pool } from "pg";
import type { RedisClientType } from "redis";
import { createArtifactService } from "../artifacts/service.js";
import { validateDocumentIr } from "../documents/document-ir.js";
import { createExecutionService } from "../execution/service.js";
import { createExperimentService } from "../experiments/service.js";
import { createPostgresArtifactRepository } from "../infrastructure/artifacts.js";
import { createPostgresExecutionRepository } from "../infrastructure/execution.js";
import { createRedisExecutionDispatcher } from "../infrastructure/execution-dispatcher.js";
import { createPostgresExperimentRepository } from "../infrastructure/experiments.js";
import { createFilePayloadStore } from "../infrastructure/payload-storage.js";
import { createPostgresProviderRepository } from "../infrastructure/providers.js";
import { createPostgresRestoreRepository } from "../infrastructure/restore.js";
import { createPostgresRetrievalRepository } from "../infrastructure/retrieval.js";
import { createPostgresWorkflowRepository } from "../infrastructure/workflows.js";
import { createProviderService } from "../providers/service.js";
import { createEmbeddingProvider } from "../retrieval/embedding-provider.js";
import { createRerankProvider } from "../retrieval/rerank-provider.js";
import { QdrantClient } from "../retrieval/qdrant-client.js";
import { createRetrievalService } from "../retrieval/service.js";
import { createUuidV7 } from "../shared/identity.js";
import { createWorkflowService } from "../workflows/service.js";
import { createRestoreService, RestoreError } from "./restore-service.js";

/** Build every recovered runtime collaborator against the isolated destination. */
export function createRestoreRuntime(input: {
  controlPool: Pool;
  targetPool: Pool;
  payloadStorageRoot: string;
  backupStorageRoot: string;
  redis: RedisClientType;
  qdrantUrl: string;
  defaultRecoveryKey?: string | undefined;
  preflight?: (() => Promise<void>) | undefined;
  queueName?: string | undefined;
  clock?: (() => Date) | undefined;
}) {
  const clock = input.clock ?? (() => new Date());
  const artifactRepository = createPostgresArtifactRepository(input.targetPool);
  const payloadStore = createFilePayloadStore(input.payloadStorageRoot);
  const artifacts = createArtifactService({
    repository: artifactRepository, payloadStore, clock, createId: createUuidV7,
    createToken: () => createUuidV7(),
  });
  const dispatcher = createRedisExecutionDispatcher(input.redis, input.queueName);
  const execution = createExecutionService({
    repository: createPostgresExecutionRepository(input.targetPool, { checkpointStore: payloadStore, payloadExists: payloadStore.exists }),
    dispatcher, clock, createId: createUuidV7,
  });
  const providers = createProviderService({
    repository: createPostgresProviderRepository(input.targetPool), clock, createId: createUuidV7,
  });
  const retrieval = createRetrievalService({
    repository: createPostgresRetrievalRepository(input.targetPool), artifacts, payloadStore,
    qdrant: new QdrantClient(input.qdrantUrl), embeddingProvider: createEmbeddingProvider(),
    rerankProvider: createRerankProvider(), clock, createId: createUuidV7,
  });
  async function readArtifactBytes(id: string) {
    try {
      const artifact = await artifacts.getAvailable(id);
      const chunks: Buffer[] = [];
      for await (const chunk of await payloadStore.read(artifact.storageKey)) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    } catch { return undefined; }
  }
  async function readPublishedDocumentIr(id: string) {
    const bytes = await readArtifactBytes(id);
    if (!bytes) return undefined;
    try { return validateDocumentIr(JSON.parse(bytes.toString("utf8"))); }
    catch { return undefined; }
  }
  const workflowRepository = createPostgresWorkflowRepository(input.targetPool);
  const experiments = createExperimentService({
    isWorkflowCancelled: async origin => {
    const run = await workflowRepository.getWorkflowRun(origin.workflowRunId);
    const step = run?.stepInstances.find(item => item.stepId === origin.stepId);
    return !run || ["Failed", "Cancelled"].includes(run.status) || !step || ["Stale", "Cancelled"].includes(step.status)
      || await workflowRepository.findStepGenerationId(run.id, step.stepId, step.generation) !== origin.stepGenerationId;
  },
    repository: createPostgresExperimentRepository(input.targetPool), executionService: execution,
    clock, createId: createUuidV7,
    extractTextFromArtifact: async id => {
      const document = await readPublishedDocumentIr(id);
      return document?.elements.flatMap(element => element.textRuns.map(run => run.text)).join(" ");
    },
    readArtifactContent: async id => {
      try {
        const artifact = await artifacts.getAvailable(id);
        return { sha256: artifact.sha256, mediaType: artifact.mediaType };
      } catch { return undefined; }
    },
    resolvePlatformDefaultRevision: async capability => {
      const catalog = await providers.getCatalog({ capability });
      return catalog.providers.flatMap(provider => provider.revisions)
        .find(revision => revision.id === catalog.defaults.platform.providerRevisionId)?.revision;
    },
    observeDocumentRun: async ({ outputs }) => {
      const output = outputs.find(item => item.port === "documentIr");
      if (!output) return undefined;
      const documentIr = await readPublishedDocumentIr(output.artifactId);
      if (!documentIr) return undefined;
      const pdf = outputs.find(item => item.port === "searchablePdf");
      return { documentIr, searchablePdfPublished: pdf !== undefined && await readArtifactBytes(pdf.artifactId) !== undefined };
    },
  });
  const workflows = createWorkflowService({
    repository: workflowRepository, executionService: execution,
    artifactService: artifacts, experimentService: experiments, clock, createId: createUuidV7,
    profileRevisionIsActive: async (capability, id) => {
      const catalog = await providers.getCatalog({ capability });
      return catalog.profiles.some(profile => profile.revisions.some(revision => revision.id === id && revision.state === "Active"));
    },
  });
  return createRestoreService({
    repository: createPostgresRestoreRepository(input.controlPool), artifactRepository,
    pool: input.targetPool, payloadStorageRoot: input.payloadStorageRoot,
    backupStorageRoot: input.backupStorageRoot, clock, createId: createUuidV7,
    defaultRecoveryKey: input.defaultRecoveryKey, dispatcher, retrieval,
    workflows: { async reconcile() { return workflows.reconcile(Number.MAX_SAFE_INTEGER, { strict: true }); } },
    targetPreflight: async () => {
      try {
        if (input.preflight) await input.preflight();
        if (await input.redis.dbSize() !== 0) throw new Error("nonempty_redis");
        const response = await fetch(`${input.qdrantUrl.replace(/\/$/, "")}/collections`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error("qdrant_unavailable");
        const state = await response.json() as { result?: { collections?: unknown[] } };
        if (!Array.isArray(state.result?.collections) || state.result.collections.length !== 0) {
          throw new Error("nonempty_qdrant");
        }
      } catch {
        throw new RestoreError("invalid_restore_state", "Restore requires reachable, clean Redis and Qdrant destinations.");
      }
    },
    // Planned experiments remain durable for the recovered API coordinator after cutover.
    // Running comparisons retain durable Trial identities for the recovered coordinator, without waiting for stopped Workers.
    experiments: { async reconcile() { return experiments.recoverInterrupted(); } },
  });
}
