/** Real child process. Only this test Adapter understands this checkpoint schema. */
let state: { next: number; sum: number };
process.on("message", (message: { type: string; payload?: string }) => {
  if (message.type === "start") {
    state = message.payload ? JSON.parse(Buffer.from(message.payload,"base64").toString("utf8")) : { next: 1, sum: 0 };
    if (!Number.isInteger(state.next) || state.next < 1 || state.next > 11 || state.sum !== state.next*(state.next-1)/2)
      throw new Error("counter_checkpoint_invalid");
    process.send!({ type: "ready", ...state });
  } else if (message.type === "step") {
    state.sum += state.next++;
    process.send!({ type: "advanced", ...state });
  } else if (message.type === "hold") {
    process.send!({ type: "checkpoint", payload: Buffer.from(JSON.stringify(state)).toString("base64") });
  } else if (message.type === "finish") {
    while (state.next <= 10) state.sum += state.next++;
    process.send!({ type: "result", sum: state.sum }, () => process.exit(0));
  } else if (message.type === "stop") process.exit(0);
});
