// Real consumer process used only by the delivery fault probes. Decorators pause
// at actual repository boundaries; persistence and Execution remain production.
import { Pool } from "pg";
import { createExperimentService, ExperimentError } from "../../src/experiments/service.js";
import { createExecutionService } from "../../src/execution/service.js";
import { createWorkflowService } from "../../src/workflows/service.js";
import { createArtifactService } from "../../src/artifacts/service.js";
import { createPostgresExperimentRepository } from "../../src/infrastructure/experiments.js";
import { createPostgresExecutionRepository } from "../../src/infrastructure/execution.js";
import { createPostgresWorkflowRepository } from "../../src/infrastructure/workflows.js";
import { createPostgresArtifactRepository } from "../../src/infrastructure/artifacts.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createRedisExecutionDispatcher } from "../../src/infrastructure/execution-dispatcher.js";
import { createRedisClient } from "../../src/infrastructure/redis.js";
import { createUuidV7 } from "../../src/shared/identity.js";

const input = JSON.parse(process.env.DELIVERY_INPUT!);
const fault = process.env.DELIVERY_FAULT;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const redis = createRedisClient(process.env.REDIS_URL!);
await redis.connect();
const payloadStore = createFilePayloadStore(process.env.PAYLOAD_STORAGE_ROOT!);
async function pause(point: string) {
  if (fault !== point) return;
  process.send!({ point });
  await new Promise<void>(() => {});
}
// The cancellation probe's parent holds the real admission lock after the
// Experiment/Workflow has claimed its parent, but before a child can be queued.
async function guardBeforeOperation() {
  if (process.env.DELIVERY_GUARD_BEFORE_OPERATION !== "1") return;
  await new Promise<void>((resolve, reject) => {
    process.once("message", message => {
      if (typeof message === "object" && message !== null
        && "point" in message && message.point === "operation-guarded") resolve();
      else reject(new Error("Unexpected delivery guard acknowledgement"));
    });
    process.send!({ point: "before-operation-guard" });
  });
}

const baseExecution = createExecutionService({
  repository: createPostgresExecutionRepository(pool, { payloadExists: payloadStore.exists }),
  dispatcher: createRedisExecutionDispatcher(redis, process.env.DELIVERY_QUEUE), clock: () => new Date(), createId: createUuidV7,
});
const baseRepository = createPostgresExperimentRepository(pool);
const experiments = createExperimentService({
  isWorkflowCancelled: async origin => {
    const run = await workflowRepository.getWorkflowRun(origin.workflowRunId);
    const step = run?.stepInstances.find(item => item.stepId === origin.stepId);
    return !run || ["Failed", "Cancelled"].includes(run.status) || !step || ["Stale", "Cancelled"].includes(step.status)
      || await workflowRepository.findStepGenerationId(run.id, step.stepId, step.generation) !== origin.stepGenerationId;
  },
  repository: { ...baseRepository,
    async updateExperimentStatus(id, status, update) {
      await baseRepository.updateExperimentStatus(id, status, update);
      if (status === "Cancelled") await pause("after-experiment-cancel-intent");
    },
    async updateTrial(id, update) {
      if (update.status === "Succeeded") await pause("before-trial-outcome");
      await baseRepository.updateTrial(id, update);
      if (update.status === "Succeeded") await pause("after-trial-outcome");
    },
  },
  executionService: { ...baseExecution,
    async start(request) {
      await pause("before-operation");
      await guardBeforeOperation();
      const result = await baseExecution.start(request);
      await pause("after-operation");
      return result;
    },
  }, clock: () => new Date(), createId: createUuidV7,
});
const artifactRepository = createPostgresArtifactRepository(pool);
const artifacts = createArtifactService({
  repository: artifactRepository, payloadStore, clock: () => new Date(), createId: createUuidV7, createToken: () => createUuidV7(),
});
const workflowRepository = createPostgresWorkflowRepository(pool);
const workflows = createWorkflowService({
  repository: { ...workflowRepository,
    async updateWorkflowRunStatus(request) {
      await workflowRepository.updateWorkflowRunStatus(request);
      if (request.status === "Cancelled") await pause("after-workflow-cancel-intent");
    },
    async completeStepGeneration(request) {
      if (request.stepGenerationId === input.parentGenerationId) await pause("before-fan-in-ack");
      const result = await workflowRepository.completeStepGeneration(request);
      if (request.stepGenerationId === input.parentGenerationId) await pause("after-fan-in-ack");
      return result;
    },
  },
  executionService: { ...baseExecution, async start(request) {
    // This small cancellation fixture must create a queued Job, even when the
    // same PDF was already processed by an earlier probe.
    await guardBeforeOperation();
    const result = await baseExecution.start({ ...request, forceExecution: true }); await pause("after-operation"); return result;
  } }, artifactService: artifacts,
  profileRevisionIsActive: async (capability, id) => (await pool.query(
    `SELECT 1 FROM providers.profile_revisions r JOIN providers.profiles p ON p.id = r.profile_id
      WHERE p.capability_id = $1 AND r.id = $2 AND r.state = 'Active'`, [capability, id])).rowCount === 1,
  experimentService: experiments, clock: () => new Date(), createId: createUuidV7,
});
try {
  if (input.kind === "cancel-experiment") {
    await experiments.cancel({ clientIdentityId: input.clientIdentityId, experimentId: input.id });
  } else if (input.kind === "reconcile-experiments") {
    await experiments.reconcile();
  } else if (input.kind === "cancel-workflow") {
    await workflows.cancel({ clientIdentityId: input.clientIdentityId, workflowRunId: input.id, commandId: input.id, correlationId: input.id });
  } else if (input.kind === "reconcile-workflows") {
    await workflows.reconcile(100, { strict: true });
  } else if (input.kind === "late-operation") {
    await baseExecution.start({ clientIdentityId: input.clientIdentityId, operationRunId: input.operationRunId,
      commandId: input.operationRunId, capability: "ExtractDigitalPdf", artifactId: input.artifactId,
      causality: { correlationId: input.id, causationId: input.id }, ...(input.experimentId ? { experimentId: input.experimentId } : {}), forceExecution: true });
  } else if (input.kind === "experiment") {
    await experiments.recoverInterrupted();
    for (;;) {
      try { await experiments.start({ clientIdentityId: input.clientIdentityId, experimentId: input.id }); break; }
      catch (error) {
        if (!(error instanceof ExperimentError) || error.code !== "experiment_busy") throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  } else {
    const run = await workflowRepository.getWorkflowRun(input.id);
    if (run?.status === "Held") {
      await workflowRepository.clearHold({ workflowRunId: input.id, now: new Date() });
      await workflowRepository.updateWorkflowRunStatus({ workflowRunId: input.id, status: "Running", now: new Date() });
    }
    await workflows.get({ workflowRunId: input.id, clientIdentityId: input.clientIdentityId });
  }
} finally {
  await redis.quit();
  await pool.end();
}
