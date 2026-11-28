function operationIsTerminal(operationRun) {
  return ["Succeeded", "Failed", "Cancelled"].includes(operationRun.status);
}

export function classifyClientEvent(clientEvent, cursor, deliveredEventIds) {
  if (deliveredEventIds.has(clientEvent.eventId) || clientEvent.sequence <= cursor) {
    return "duplicate";
  }
  return clientEvent.sequence === cursor + 1 ? "next" : "gap";
}

export async function followOperationEvents({
  operationRunId,
  readOperation,
  readEvents,
  onOperation,
  onEvent = () => undefined,
  initialCursor = 0,
}) {
  let cursor = initialCursor;
  const delivered = new Set();

  const reconcile = async () => {
    const operationRun = await readOperation(operationRunId);
    onOperation(operationRun);
    return { cursor: operationRun.resourceVersion, terminal: operationIsTerminal(operationRun) };
  };

  for (;;) {
    const response = await readEvents(operationRunId, cursor);
    if (response.status === 409) {
      const reconciled = await reconcile();
      cursor = reconciled.cursor;
      if (reconciled.terminal) return { cursor, deliveredEventIds: delivered };
      continue;
    }
    if (!response.ok || !response.body) throw new Error("Operation Run events unavailable");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let refresh = false;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
      const messages = buffer.split("\n\n");
      buffer = messages.pop() ?? "";
      for (const message of messages) {
        const data = message.split("\n").find((line) => line.startsWith("data: "));
        if (!data) continue;
        const clientEvent = JSON.parse(data.slice("data: ".length));
        const classification = classifyClientEvent(clientEvent, cursor, delivered);
        if (classification === "duplicate") continue;
        if (classification === "gap") {
          refresh = true;
          break;
        }
        delivered.add(clientEvent.eventId);
        cursor = clientEvent.sequence;
        onEvent(clientEvent);
        const reconciled = await reconcile();
        if (reconciled.terminal) return { cursor: reconciled.cursor, deliveredEventIds: delivered };
      }
      if (refresh) {
        await reader.cancel();
        break;
      }
    }
    const reconciled = await reconcile();
    cursor = reconciled.cursor;
    if (reconciled.terminal) return { cursor, deliveredEventIds: delivered };
  }
}
