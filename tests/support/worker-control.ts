/** Unit-only bridge preserving existing processor behavior fixtures. Real Control is tested in Docker. */
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerControl } from "../../src/execution/worker-control.js";
import type { ExecutionRepository } from "../../src/execution/service.js";

export function workerControlFixture(input: {
  repository: Partial<ExecutionRepository>;
  dispatcher: { receive(timeout: number): Promise<unknown>; dispatch?: (message: never) => Promise<void> };
  payloadStore: { read(key: string): Promise<AsyncIterable<Uint8Array>>;
    writeQuarantine?(key: string, bytes: AsyncIterable<Uint8Array>, limit: number): Promise<void>;
    acceptQuarantine?(key: string, digest: string): Promise<string>;
    discardQuarantine?(key: string): Promise<void> };
}): WorkerControl {
  return {
    async register() {},
    async claim(request) {
      const message = await input.dispatcher.receive(request.timeoutSeconds);
      if (!message) return { received: false };
      const claim = await input.repository.claim!({ message } as Parameters<ExecutionRepository["claim"]>[0]);
      if (!claim) return { received: true, execution: null };
      const workDirectory = await mkdtemp(join(tmpdir(), "worker-fixture-"));
      const { inputStorageKey, inputBundleMembers, workerAuthorization, ...info } = claim;
      const outputs = new Map<string, string>();
      return { received: true, execution: { claim: { ...info, input: { reference: "input", sizeBytes: claim.inputSizeBytes } }, context: {
        workDirectory,
        async stageInput(_reference, name) {
          const chunks = [];
          for await (const chunk of await input.payloadStore.read(inputStorageKey)) chunks.push(Buffer.from(chunk));
          const path = join(workDirectory, name);
          await writeFile(path, Buffer.concat(chunks));
          return path;
        },
        async stageOutput(source) {
          const bytes = source instanceof Uint8Array ? source : await readFile(source.path);
          const reference = randomUUID();
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          await input.payloadStore.writeQuarantine!(reference, (async function* () { yield bytes; })(), bytes.byteLength);
          outputs.set(reference, await input.payloadStore.acceptQuarantine!(reference, sha256));
          await input.payloadStore.discardQuarantine!(reference);
          return reference;
        },
        heartbeat: args => input.repository.heartbeat!({ ...args, claim }),
        observeControl: async () => "Continue",
        beginValidation: args => input.repository.beginValidation!({ ...args, claim }),
        rejectCandidate: args => input.repository.rejectCandidate!({ ...args, claim }),
        failAttempt: args => input.repository.failAttempt!({ ...args, claim }),
        publishCandidate: args => input.repository.finalizeSuccess!({ ...args, claim,
          outputStorageKey: outputs.get(args.outputReference)!, additionalOutputs: (args.additionalOutputs ?? []).map(item => ({ ...item, storageKey: outputs.get(item.reference)! })) }),
        checkpoint: async () => { throw new Error("checkpoint_not_supported"); },
        close: () => rm(workDirectory, { recursive: true, force: true }),
      } } };
    },
  };
}
