import type { RedisClientType } from "redis";

import type { DispatchMessage, ExecutionDispatcher } from "../execution/service.js";

const defaultQueueName = "execution:jobs";

function isUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function parseMessage(value: string): DispatchMessage {
  const parsed: unknown = JSON.parse(value);
  if (
    typeof parsed !== "object" || parsed === null
    || Object.keys(parsed).sort().join(",") !== "jobId,operationRunId"
    || !("jobId" in parsed) || !isUuid(parsed.jobId)
    || !("operationRunId" in parsed) || !isUuid(parsed.operationRunId)
  ) throw new Error("invalid_execution_dispatch_message");
  return { jobId: parsed.jobId, operationRunId: parsed.operationRunId };
}

export function createRedisExecutionDispatcher(
  redis: RedisClientType,
  queueName = defaultQueueName,
): ExecutionDispatcher {
  return {
    async dispatch(message) {
      await redis.lPush(queueName, JSON.stringify(message));
    },

    async receive(timeoutSeconds) {
      const item = await redis.brPop(queueName, timeoutSeconds);
      return item ? parseMessage(item.element) : null;
    },
  };
}
