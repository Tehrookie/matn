import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { createClient } from "redis";
import { createApiServer } from "./server.js";
import { createArtifactService } from "../artifacts/service.js";
import { createPlatformInterface } from "../control-plane/platform-interface.js";
import { integerEnvironment, requiredEnvironment } from "../infrastructure/config.js";
import { parseWebClientBootstraps } from "../infrastructure/bootstrap.js";
import { createPostgresControlPlaneRepository } from "../infrastructure/control-plane.js";
import { createPostgresArtifactRepository } from "../infrastructure/artifacts.js";
import { createPostgresIngestionRepository } from "../infrastructure/ingestion.js";
import { createFilePayloadStore } from "../infrastructure/payload-storage.js";
import { createPostgresHealth, createPostgresPool } from "../infrastructure/postgres.js";
import { createRedisClient, createRedisHealth } from "../infrastructure/redis.js";
import { createPostgresAccessRepository } from "../infrastructure/security.js";
import { createPostgresEasyModeRepository } from "../infrastructure/easy-mode.js";
import { createPlatformStatusQuery } from "../control-plane/status.js";
import { createIngestionService } from "../ingestion/service.js";
import { createFetchBroker } from "../ingestion/fetch-broker.js";
import { type PlatformAction, hermesActions } from "../security/access.js";
import { createAccessService } from "../security/service.js";
import { createUuidV7, deriveOpaqueToken } from "../shared/identity.js";
import { createExecutionService } from "../execution/service.js";
import { createPostgresExecutionRepository } from "../infrastructure/execution.js";
import { azureDestination } from "../execution/azure-config.js";
import { createRedisExecutionDispatcher } from "../infrastructure/execution-dispatcher.js";
import { createProviderService } from "../providers/service.js";
import { createPostgresProviderRepository } from "../infrastructure/providers.js";
import { recoverPdf } from "../execution/adapters/pdf-sandbox.js";
import { createWorkflowService } from "../workflows/service.js";
import { createPostgresWorkflowRepository } from "../infrastructure/workflows.js";
import { createRetrievalService } from "../retrieval/service.js";
import { createPostgresRetrievalRepository } from "../infrastructure/retrieval.js";
import { createEmbeddingProvider } from "../retrieval/embedding-provider.js";
import { createRerankProvider } from "../retrieval/rerank-provider.js";
import { QdrantClient } from "../retrieval/qdrant-client.js";
import { createExperimentService } from "../experiments/service.js";
import { createPostgresExperimentRepository } from "../infrastructure/experiments.js";
import { validateDocumentIr, type DocumentIr } from "../documents/document-ir.js";
import { createBackupService } from "../backup/service.js";
import { createPostgresBackupRepository, createFilePayloadCopier } from "../infrastructure/backup.js";
import { createRestoreService, RestoreError } from "../backup/restore-service.js";
import { createRestoreRuntime } from "../backup/restore-runtime.js";
import { createPostgresRestoreRepository } from "../infrastructure/restore.js";
import { createRagHttp } from "../rag/http.js";
import { createRagService } from "../rag/service.js";

const webActions: readonly PlatformAction[] = [
  "OpenOwnerSession",
  "GetPlatformStatus",
  "GetClientCapabilities",
  "GetSelectionRecommendation",
  "GetOwnerActionRequest",
  "CreateIngestionSession",
  "FetchIngestionSource",
  "UploadIngestionPayload",
  "FinalizeIngestion",
  "GetIngestionRequest",
  "CreateDownloadGrant",
  "DownloadArtifact",
  "GetArtifact",
  "GetArtifactDisplay",
  "UpdateArtifactDisplay",
  "PinArtifact",
  "UnpinArtifact",
  "RequestArtifactDeletion",
  "RestoreArtifact",
  "RepairArtifact",
  "StartOperationRun",
  "GetOperationRun",
  "SubscribeOperationRunEvents",
  "RequestOperationCancellation",
  "HoldOperation",
  "ResumeOperation",
  "ApproveDisclosurePlan",
  "CreateEasyModeGrant",
  "ListEasyModeGrants",
  "RevokeEasyModeGrant",
  "GetProviderCatalog",
  "SetOwnerDefault",
  "AttemptPdfRecovery",
  "GetRecoveryAttempt",
  "GetPartialRecoveryReport",
  "PublishWorkflowDefinition",
  "GetWorkflowDefinition",
  "StartWorkflowRun",
  "GetWorkflowRun",
  "CancelWorkflowRun",
  "HoldWorkflowRun",
  "ResumeWorkflowRun",
  "RerunWorkflowStep",
  "RestoreWorkflowStepResult",
  "ApplyResultSelection",
  "CreateCollection",
  "GetCollection",
  "AddDocumentToCollection",
  "RemoveDocumentFromCollection",
  "RebuildCollectionIndex",
  "ReconcileCollectionIndex",
  "SearchCollection",
  "CreateExperiment",
  "GetExperiment",
  "StartExperiment",
  "CancelExperiment",
  "CreateManualReview",
  "GetManualReview",
  "RecordManualJudgment",
  "CreateResultSelection",
  "GetResultSelections",
  "CreatePromotionProposal",
  "GetPromotionProposal",
  "ApplyOwnerPromotion",
  "RegisterCorpusCase",
  "GetCorpusRevision",
  "CreateCorpusReport",
  "GetCorpusReport",
  "PublishCorpusReport",
  "RecordCaseAdjudication",
  "CreateBackup",
  "GetBackup",
  "ListBackups",
  "RestoreBackup",
  "GetRestore",
  "ListRestores",
];
const telegramActions: readonly PlatformAction[] = [
  "OpenOwnerSession",
  "GetPlatformStatus",
  "GetClientCapabilities",
  "GetSelectionRecommendation",
  "GetOwnerActionRequest",
  "CreateIngestionSession",
  "UploadIngestionPayload",
  "FinalizeIngestion",
  "GetIngestionRequest",
  "CreateDownloadGrant",
  "DownloadArtifact",
  "GetArtifact",
  "StartOperationRun",
  "GetOperationRun",
  "RequestOperationCancellation",
  "SubscribeOperationRunEvents",
  "PublishWorkflowDefinition",
  "GetWorkflowDefinition",
  "StartWorkflowRun",
  "GetWorkflowRun",
  "CancelWorkflowRun",
  "HoldWorkflowRun",
  "ResumeWorkflowRun",
  "RerunWorkflowStep",
  "ApproveDisclosurePlan",
];
const catalogActions: readonly PlatformAction[] = [
  ...webActions,
  "GetOperationRunDiagnostics",
  "ApplyPlatformPromotion",
  "PurgeArtifactNow",
  "CreateSelectionRecommendation",
  "CreateOwnerActionRequest",
];

const pool = createPostgresPool(requiredEnvironment("DATABASE_URL"));
const redis = createRedisClient(requiredEnvironment("REDIS_URL"));
redis.on("error", () => undefined);
await redis.connect();

const accessRepository = createPostgresAccessRepository(pool);
const controlPlaneRepository = createPostgresControlPlaneRepository(pool);
const payloadStore = createFilePayloadStore(requiredEnvironment("PAYLOAD_STORAGE_ROOT"));
const platformTokenSecret = requiredEnvironment("PLATFORM_TOKEN_SECRET");
const artifacts = createArtifactService({
  repository: createPostgresArtifactRepository(pool),
  payloadStore,
  clock: () => new Date(),
  createId: createUuidV7,
  createToken: (grantId) => deriveOpaqueToken(
    platformTokenSecret,
    `DownloadGrant:${grantId}`,
  ),
});

async function readArtifactBytes(artifactId: string): Promise<Buffer | undefined> {
  try {
    const artifact = await artifacts.getAvailable(artifactId);
    const stream = await payloadStore.read(artifact.storageKey);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  } catch {
    return undefined;
  }
}

async function readPublishedDocumentIr(artifactId: string): Promise<DocumentIr | undefined> {
  const bytes = await readArtifactBytes(artifactId);
  if (!bytes) return undefined;
  try {
    return validateDocumentIr(JSON.parse(bytes.toString("utf8")));
  } catch {
    return undefined;
  }
}

const ingestion = createIngestionService({
  repository: createPostgresIngestionRepository(pool),
  payloadStore,
  artifacts,
  fetchBroker: createFetchBroker({
    maximumBytes: 100 * 1_024 * 1_024,
    timeoutMilliseconds: 30_000,
    maximumRedirects: 5,
  }),
  maximumPayloadBytes: 100 * 1_024 * 1_024,
  clock: () => new Date(),
  pdfSandbox: { recoverPdf },
});
const webClients = process.env.WEB_CLIENT_IDENTITIES_JSON
  ? parseWebClientBootstraps(process.env.WEB_CLIENT_IDENTITIES_JSON)
  : [{
    instanceId: requiredEnvironment("WEB_CLIENT_INSTANCE_ID"),
    credential: requiredEnvironment("WEB_CLIENT_CREDENTIAL"),
  }];
for (const webClient of webClients) {
  await accessRepository.bootstrapClientIdentity({
    displayName: `Local Web (${webClient.instanceId})`,
    channelKind: "web",
    instanceId: webClient.instanceId,
    clientCredential: webClient.credential,
    grantedActions: webActions,
    policyActions: webActions,
    channelActions: webActions,
    now: new Date(),
    createId: createUuidV7,
  });
}

const telegramInstanceId = process.env.TELEGRAM_CLIENT_INSTANCE_ID || "local-telegram-1";
const telegramCredential = process.env.TELEGRAM_CLIENT_CREDENTIAL || "local-telegram-development-credential";
await accessRepository.bootstrapClientIdentity({
  displayName: `Telegram Bot (${telegramInstanceId})`,
  channelKind: "telegram",
  instanceId: telegramInstanceId,
  clientCredential: telegramCredential,
  grantedActions: telegramActions,
  policyActions: telegramActions,
  channelActions: telegramActions,
  now: new Date(),
  createId: createUuidV7,
});

const hermesInstanceId = process.env.HERMES_CLIENT_INSTANCE_ID || "local-hermes-1";
const hermesCredential = process.env.HERMES_CLIENT_CREDENTIAL || "local-hermes-development-credential";
await accessRepository.bootstrapClientIdentity({
  displayName: `Hermes Agent (${hermesInstanceId})`,
  channelKind: "hermes",
  instanceId: hermesInstanceId,
  clientCredential: hermesCredential,
  grantedActions: hermesActions,
  policyActions: hermesActions,
  channelActions: hermesActions,
  now: new Date(),
  createId: createUuidV7,
});

const queryStatus = createPlatformStatusQuery({
  database: createPostgresHealth(pool),
  cache: createRedisHealth(redis),
});
const access = createAccessService({
  repository: accessRepository,
  catalogActions,
  clock: () => new Date(),
  createId: createUuidV7,
  deriveSessionToken: ({ clientCredential, idempotencyKey, sessionId }) => deriveOpaqueToken(
    clientCredential,
    `OpenOwnerSession:${idempotencyKey}:${sessionId}`,
  ),
});
const execution = createExecutionService({
  repository: createPostgresExecutionRepository(pool, { checkpointStore: payloadStore, payloadExists: payloadStore.exists,
    ...(process.env.AZURE_DI_ENDPOINT ? { azureDestination: azureDestination(process.env) } : {}) }),
  dispatcher: createRedisExecutionDispatcher(redis),
  clock: () => new Date(),
  createId: createUuidV7,
});
const providers = createProviderService({
  repository: createPostgresProviderRepository(pool),
  clock: () => new Date(),
  createId: createUuidV7,
});
const qdrantUrl = process.env.QDRANT_URL ?? "http://127.0.0.1:6333";
const qdrant = new QdrantClient(qdrantUrl);
const embeddingProvider = createEmbeddingProvider();
const rerankProvider = createRerankProvider();
const retrievalRepository = createPostgresRetrievalRepository(pool);
const retrieval = createRetrievalService({
  repository: retrievalRepository,
  artifacts,
  payloadStore,
  qdrant,
  embeddingProvider,
  rerankProvider,
  clock: () => new Date(),
  createId: createUuidV7,
});

const workflowRepository = createPostgresWorkflowRepository(pool);
const experiments = createExperimentService({
  workflowService: {
    getDefinition: input => workflows.getDefinition(input),
    startExperimentTrial: input => workflows.startExperimentTrial(input),
    observeExperimentTrial: input => workflows.observeExperimentTrial(input),
    cancel: input => workflows.cancel(input),
  },
  isWorkflowCancelled: async origin => {
    const run = await workflowRepository.getWorkflowRun(origin.workflowRunId);
    const step = run?.stepInstances.find(item => item.stepId === origin.stepId);
    return !run || ["Failed", "Cancelled"].includes(run.status) || !step || ["Stale", "Cancelled"].includes(step.status)
      || await workflowRepository.findStepGenerationId(run.id, step.stepId, step.generation) !== origin.stepGenerationId;
  },
  repository: createPostgresExperimentRepository(pool),
  executionService: execution,
  clock: () => new Date(),
  createId: createUuidV7,
  extractTextFromArtifact: async (documentIrArtifactId: string) => {
    const artifact = await artifacts.getAvailable(documentIrArtifactId);
    if (["text/plain", "text/markdown"].includes(artifact.mediaType.split(";")[0]!)) {
      const bytes = await readArtifactBytes(documentIrArtifactId);
      return bytes ? Buffer.from(bytes).toString("utf8") : undefined;
    }
    const document = await readPublishedDocumentIr(documentIrArtifactId);
    if (!document) return undefined;
    return document.elements.flatMap((element) => element.textRuns.map((run) => run.text)).join(" ");
  },
  readArtifactContent: async (artifactId: string) => {
    try {
      const artifact = await artifacts.getAvailable(artifactId);
      return { sha256: artifact.sha256, mediaType: artifact.mediaType };
    } catch {
      return undefined;
    }
  },
  resolvePlatformDefaultRevision: async (capability: string) => {
    try {
      const catalog = await providers.getCatalog({ capability });
      const pinned = catalog.defaults.platform.providerRevisionId;
      const revision = catalog.providers
        .flatMap((provider) => provider.revisions)
        .find((item) => item.id === pinned);
      return revision?.revision;
    } catch {
      return undefined;
    }
  },
  // The Corpus measures the published Document IR itself, not the flattened text the
  // evaluator reads, so structure, reading order and tables are compared as legal IR.
  observeDocumentRun: async ({ outputs }) => {
    const documentIr = outputs.find((output) => output.port === "documentIr");
    if (!documentIr) return undefined;
    const document = await readPublishedDocumentIr(documentIr.artifactId);
    if (!document) return undefined;
    const searchablePdf = outputs.find((output) => output.port === "searchablePdf");
    return {
      documentIr: document,
      searchablePdfPublished: searchablePdf !== undefined
        && (await readArtifactBytes(searchablePdf.artifactId)) !== undefined,
    };
  },
});
await experiments.recoverInterrupted();

const workflows = createWorkflowService({
  repository: workflowRepository,
  executionService: execution,
  artifactService: artifacts,
  // Experiment Steps delegate their comparison to Experiments and wait for it. The
  // Workflow never owns the delegated Trials or their Operation Runs.
  experimentService: experiments,
  profileRevisionIsActive: async (capability, profileRevisionId) => {
    const catalog = await providers.getCatalog({ capability });
    return catalog.profiles.some((profile) => profile.revisions.some(
      (revision) => revision.id === profileRevisionId && revision.state === "Active",
    ));
  },
  clock: () => new Date(),
  createId: createUuidV7,
});

const defaultRecoveryKey = process.env.PLATFORM_RECOVERY_KEY ?? process.env.AZURE_DI_OWNER_KEY;
const backup = createBackupService({
  repository: createPostgresBackupRepository(pool),
  copier: createFilePayloadCopier(requiredEnvironment("PAYLOAD_STORAGE_ROOT")),
  backupStorageRoot: process.env.BACKUP_STORAGE_ROOT ?? "/var/lib/personal-platform/backups",
  clock: () => new Date(),
  createId: createUuidV7,
  ...(defaultRecoveryKey ? { defaultRecoveryKey } : {}),
});

const targetDatabaseUrl = process.env.TARGET_DATABASE_URL;
const targetPayloadRoot = process.env.TARGET_PAYLOAD_STORAGE_ROOT;
const targetRedisUrl = process.env.TARGET_REDIS_URL;
const targetQdrantUrl = process.env.TARGET_QDRANT_URL;
const targetConfigured = Boolean(targetDatabaseUrl && targetPayloadRoot && targetRedisUrl && targetQdrantUrl);

function restoreEndpoint(value: string, kind: "postgres" | "redis" | "qdrant") {
  const url = new URL(value);
  if (!(kind === "postgres" ? ["postgres:", "postgresql:"]
    : kind === "redis" ? ["redis:", "rediss:"] : ["http:", "https:"]).includes(url.protocol)) {
    throw new Error("invalid_restore_endpoint");
  }
  if (!url.hostname || (kind === "redis"
    && (!/^\/\d*$/.test(url.pathname || "/") || !Number.isSafeInteger(Number(url.pathname.slice(1) || "0"))))) {
    throw new Error("invalid_restore_endpoint");
  }
  const host = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())
    ? "loopback" : url.hostname.toLowerCase();
  const defaultPort = kind === "postgres" ? "5432" : kind === "redis" ? "6379" : url.protocol === "https:" ? "443" : "80";
  const path = kind === "redis" ? `/${Number(url.pathname.slice(1) || "0")}`
    : decodeURIComponent(url.pathname).replace(/\/$/, "");
  return `${host}:${url.port || defaultPort}${path}`;
}

function restoreConfigurationIsIsolated() {
  if (!targetConfigured) return false;
  try {
    return restoreEndpoint(targetDatabaseUrl!, "postgres") !== restoreEndpoint(requiredEnvironment("DATABASE_URL"), "postgres")
      && restoreEndpoint(targetRedisUrl!, "redis") !== restoreEndpoint(requiredEnvironment("REDIS_URL"), "redis")
      && restoreEndpoint(targetQdrantUrl!, "qdrant") !== restoreEndpoint(qdrantUrl, "qdrant");
  } catch { return false; }
}

async function validateRestoreDestination() {
  if (!restoreConfigurationIsIsolated()) throw new RestoreError("invalid_restore_state");
  // Resolve existing roots as well as lexical paths to catch aliases through parent symlinks.
  async function canonicalPath(path: string): Promise<string> {
    const absolute = resolve(path);
    try { return await realpath(absolute); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = resolve(absolute, "..");
      if (parent === absolute) return absolute;
      return resolve(await canonicalPath(parent), absolute.slice(parent.length + (parent === sep ? 0 : 1)));
    }
  }
  const target = await canonicalPath(targetPayloadRoot!);
  for (const root of [requiredEnvironment("PAYLOAD_STORAGE_ROOT"), process.env.BACKUP_STORAGE_ROOT ?? "/var/lib/personal-platform/backups"]) {
    const source = await canonicalPath(root);
    if (target === source || target.startsWith(source === sep ? sep : `${source}${sep}`) || source.startsWith(target === sep ? sep : `${target}${sep}`)) {
      throw new RestoreError("invalid_restore_state");
    }
  }
}

const restorePool = restoreConfigurationIsIsolated() ? createPostgresPool(targetDatabaseUrl!) : undefined;
const restoreRedis = restorePool ? createClient({
  RESP: 2, url: targetRedisUrl!, socket: { connectTimeout: 2_000, reconnectStrategy: false },
}) : undefined;
restoreRedis?.on("error", () => undefined);
const restore = restorePool && restoreRedis
  ? createRestoreRuntime({
    controlPool: pool, targetPool: restorePool, redis: restoreRedis,
    payloadStorageRoot: targetPayloadRoot!, qdrantUrl: targetQdrantUrl!,
    backupStorageRoot: process.env.BACKUP_STORAGE_ROOT ?? "/var/lib/personal-platform/backups",
    defaultRecoveryKey,
    preflight: async () => {
      await validateRestoreDestination();
      if (!restoreRedis.isReady) await restoreRedis.connect();
    },
  })
  : createRestoreService({
    repository: createPostgresRestoreRepository(pool),
    artifactRepository: createPostgresArtifactRepository(pool), pool,
    payloadStorageRoot: requiredEnvironment("PAYLOAD_STORAGE_ROOT"),
    backupStorageRoot: process.env.BACKUP_STORAGE_ROOT ?? "/var/lib/personal-platform/backups",
    clock: () => new Date(), createId: createUuidV7, defaultRecoveryKey,
    targetPreflight: async () => { throw new RestoreError("invalid_restore_state"); },
  });

const server = createApiServer({
  rag: createRagHttp({
    service: createRagService({ retrieval, redis, env: process.env }),
    authorizeOwner: (sessionToken, action, causeChain) => access.authorize({ sessionToken, action, causeChain }),
  }),
  platform: createPlatformInterface({
    paginationKey: createHash("sha256").update("list-pagination-v1\0").update(platformTokenSecret).digest(),
    access,
    easyMode: createPostgresEasyModeRepository(pool),
    queryStatus,
    repository: controlPlaneRepository,
    clock: () => new Date(),
    createId: createUuidV7,
    ingestion,
    artifacts,
    execution,
    providers,
    workflows,
    retrieval,
    experiments,
    backup,
    restore,
  }),
  queryHealth: queryStatus,
});

const port = integerEnvironment("API_PORT", 3000);
server.listen(port, "0.0.0.0");
async function reconcileArtifactDeletion() {
  try {
    if (process.env.ARTIFACT_RETENTION_ENABLED === "1") await artifacts.reconcileRetention();
    await artifacts.purgeDue();
  } catch { console.error("Artifact deletion reconciliation failed."); }
}
const deletionReconciliation = setInterval(() => { void reconcileArtifactDeletion(); }, 60_000);
deletionReconciliation.unref();
void reconcileArtifactDeletion();
const executionDispatchReconciliation = setInterval(() => {
  void execution.redispatchPending().catch(() => console.error("Execution dispatch reconciliation failed."));
}, 5_000);
executionDispatchReconciliation.unref();
void execution.redispatchPending().catch(() => console.error("Execution dispatch reconciliation failed."));
const workflowReconciliation = setInterval(() => {
  void workflows.reconcile().catch(() => console.error("Workflow reconciliation failed."));
}, 5_000);
workflowReconciliation.unref();
void workflows.reconcile().catch(() => console.error("Workflow reconciliation failed."));
// Experiments drives the comparisons a Workflow Experiment Step delegated, including
// resuming a Trial parked on a matching Disclosure Approval and an interrupted Running comparison.
const experimentReconciliation = setInterval(() => {
  void experiments.reconcile().catch(() => console.error("Experiment reconciliation failed."));
}, 5_000);
experimentReconciliation.unref();
void experiments.reconcile().catch(() => console.error("Experiment reconciliation failed."));

async function shutdown(): Promise<void> {
  clearInterval(deletionReconciliation);
  clearInterval(executionDispatchReconciliation);
  clearInterval(workflowReconciliation);
  clearInterval(experimentReconciliation);
  server.close();
  await Promise.allSettled([embeddingProvider.close?.(), rerankProvider.close?.(), pool.end(), redis.quit(), restorePool?.end(), restoreRedis?.quit()]);
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
