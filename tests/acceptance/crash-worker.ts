import { createLocalWorkerControl } from "../../src/infrastructure/worker-control.js";
import { provisionLocalWorker } from "../../src/infrastructure/worker-security.js";
import { inspectPdfWithPypdf } from "../../src/execution/adapters/pdf-sandbox.js";
import { createExecutionWorker } from "../../src/execution/worker.js";
import { requiredEnvironment } from "../../src/infrastructure/config.js";
import { createRedisExecutionDispatcher } from "../../src/infrastructure/execution-dispatcher.js";
import { createPostgresExecutionRepository } from "../../src/infrastructure/execution.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createPostgresPool } from "../../src/infrastructure/postgres.js";
import { createRedisClient } from "../../src/infrastructure/redis.js";
import { createUuidV7 } from "../../src/shared/identity.js";
import type { DispatchMessage } from "../../src/execution/service.js";
import { crashIsolationAsset } from "./crash-isolation.js";

const pool = createPostgresPool(requiredEnvironment("DATABASE_URL"));
const redis = createRedisClient(requiredEnvironment("REDIS_URL"));
const payloadStore = createFilePayloadStore(requiredEnvironment("PAYLOAD_STORAGE_ROOT"));
redis.on("error", () => undefined);
await redis.connect();

const faultPoint = process.env.EXECUTION_FAULT_POINT;
const repository = createPostgresExecutionRepository(pool, { payloadExists: payloadStore.exists });
let claimedFaultJob: { jobId: string; attemptId: string; leaseGeneration: number } | undefined;
async function triggerFault(point: "before-processor" | "after-processor"): Promise<void> {
  if (faultPoint !== point) return;
  if (!claimedFaultJob || !process.send) throw new Error("fault_setup_requires_claim_and_ipc");
  await new Promise<void>((resolve) => {
    process.once("message", (message: unknown) => {
      if (!message || typeof message !== "object" || (message as { type?: string }).type !== "trigger-fault") {
        throw new Error("invalid_fault_trigger");
      }
      resolve();
    });
    process.send!({ type: "fault-ready", faultPoint: point, ...claimedFaultJob });
  });
  process.kill(process.pid, "SIGKILL");
}
const dispatcher = createRedisExecutionDispatcher(redis, requiredEnvironment("EXECUTION_QUEUE_NAME"));
let receivedMessage: DispatchMessage | null = null;
let lastClaimDeferred = false;
const credential = await provisionLocalWorker(pool, requiredEnvironment("WORKER_INSTANCE_ID"));
const localControl = await createLocalWorkerControl({
  pool, credential, scheduleEligibleJobs: false,
  leaseDurationMilliseconds: Number(process.env.EXECUTION_LEASE_DURATION_MS ?? "120000"),
  repository: { ...repository,
    async claim(input) {
      const claim = await repository.claim(input);
      lastClaimDeferred = claim === null;
      if (claim) claimedFaultJob = { jobId: claim.jobId, attemptId: claim.attemptId,
        leaseGeneration: claim.leaseGeneration };
      return claim;
    },
  },
  dispatcher: { ...dispatcher,
    async receive(timeoutSeconds) {
      receivedMessage = await dispatcher.receive(timeoutSeconds);
      return receivedMessage;
    },
  },
  payloadStore,
});
const worker = createExecutionWorker({
  control: { ...localControl, async register(snapshot) {
    await localControl.register({ ...snapshot, runtimeAssets: [...snapshot.runtimeAssets, crashIsolationAsset] });
  } },
  inspectPdf: async (input) => {
    await triggerFault("before-processor");
    const result = await inspectPdfWithPypdf(input);
    await triggerFault("after-processor");
    return result;
  },
  clock: () => new Date(),
  createId: createUuidV7,
  workerInstanceId: credential.workerInstanceId,
  leaseDurationMilliseconds: Number(process.env.EXECUTION_LEASE_DURATION_MS ?? "120000"),
  heartbeatIntervalMilliseconds: Math.min(15_000,
    Math.floor(Number(process.env.EXECUTION_LEASE_DURATION_MS ?? "120000") / 3)),
});

const retryDeadline = Date.now() + 60_000;
let processed = false;
do {
  receivedMessage = null;
  lastClaimDeferred = false;
  processed = await worker.runOnce(5);
  // Admission deferral consumed the isolated message but never started an attempt.
  // Retry through the real dispatcher; only a claimed attempt can reach the fault hook.
  if (lastClaimDeferred && receivedMessage) await dispatcher.dispatch(receivedMessage);
} while ((!processed || lastClaimDeferred) && Date.now() < retryDeadline);
if (lastClaimDeferred) processed = false;
await Promise.allSettled([pool.end(), redis.quit()]);
if (process.connected) process.disconnect();
if (!processed) process.exitCode = 2;
