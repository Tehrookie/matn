export interface OperationEventFollowerOptions {
  operationRunId: string;
  readOperation(operationRunId: string): Promise<{ status: string; resourceVersion: number }>;
  readEvents(operationRunId: string, cursor: number): Promise<Response>;
  onOperation(operationRun: unknown): void;
  onEvent?(clientEvent: { eventId: string; sequence: number }): void;
  initialCursor?: number;
}

export function classifyClientEvent(
  clientEvent: { eventId: string; sequence: number },
  cursor: number,
  deliveredEventIds: ReadonlySet<string>,
): "duplicate" | "next" | "gap";

export function followOperationEvents(options: OperationEventFollowerOptions): Promise<{
  cursor: number;
  deliveredEventIds: Set<string>;
}>;
