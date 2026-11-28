import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { cloudTranscribeModels, defaultCloudTranscribeModel, transcriptionOverride } from "../src/execution/cloud-transcribe-models.js";
import { cloudModelRevision, createCloudTranscribePlan } from "../src/execution/cloud-transcribe-config.js";
import { cloudAudioDuration, runCloudTranscription, cleanupCloudTranscription, reconcileCloudTranscription } from "../src/execution/adapters/cloud-transcribe.js";
import type { CloudSubmission, CloudTranscribeStore } from "../src/infrastructure/cloud-transcribe.js";
import type { ExecutionClaim } from "../src/execution/service.js";
import type { TranscribeOutput } from "../src/execution/adapters/whisper-sandbox.js";
export function wav(): Buffer {
  const bytes = Buffer.alloc(32044);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(32000, 40);
  return bytes;
}
function fixture(modelId = defaultCloudTranscribeModel.id as string) {
  const audio = wav(), operationRunId = randomUUID(), claim = { operationRunId } as ExecutionClaim;
  const plan = createCloudTranscribePlan({ operationRunId, nonce: randomUUID(), providerRevision: `cloud-transcribe-v1:${modelId}`,
    modelId, sha256: createHash("sha256").update(audio).digest("hex"), sizeBytes: audio.length });
  let submission: CloudSubmission | null = null;
  let failure: unknown;
  const receipts:unknown[]=[];
  let allowed = true;
  const store: CloudTranscribeStore = {
    async approvedPlan() {
      if (!allowed)
        throw new Error("cloud_disclosure_not_approved");
      return plan;
    },
    async reserve() {
      if (submission)
        return false;
      submission = { state: "Submitting", evidenceRetained: false, remoteFileId: null, remoteJobId: null, terminalStatus: null, result: null, fileDeleted: false, jobDeleted: false };
      return true;
    },
    async get() { return submission; },
    async remote(_id, ids) { Object.assign(submission!, { ...(ids.fileId ? { remoteFileId: ids.fileId } : {}), ...(ids.jobId ? { remoteJobId: ids.jobId } : {}), ...(ids.terminalStatus ? { terminalStatus: ids.terminalStatus } : {}) }); },
    async complete(_id, result) { submission!.state = "Completed"; submission!.evidenceRetained = true; submission!.result = result; },
    async fail(_id, evidence) {
      if (submission) {
        submission.state = "Failed";
        if (submission.terminalStatus === "error")
          submission.evidenceRetained = true;
      }
      failure = evidence;
    },
    async deleted(_id, kind) {
      if (kind === "job")
        submission!.jobDeleted = true;
      else
        submission!.fileDeleted = true;
    },
    async pendingCleanup() { return []; },
    async pendingReconciliation() { return []; },
    async reconciled(_id, status) { submission!.terminalStatus = status; submission!.evidenceRetained = true; },
    async checkedReconciliation() { },
    async request(_id, _claim, _action, send) {
      if (!allowed)
        throw new Error("cloud_disclosure_revoked");
      return send(async receipt => {receipts.push(receipt);});
    },
  };
  return { audio, claim, store, plan, signal: new AbortController().signal, modelId, resolveSecret: () => "test-secret",
    get submission() { return submission; }, get receipts(){return receipts;}, get failure() { return failure; }, revoke() { allowed = false; } };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
test("cloud default is MAI, explicit six choices are honored, local defaults are isolated", () => {
  assert.equal(transcriptionOverride({ capability: "Transcribe" }), undefined);
  assert.equal(transcriptionOverride({ capability: "Transcribe", transcription: { mode: "local" } }), undefined);
  assert.equal(transcriptionOverride({ capability: "Transcribe", transcription: { mode: "cloud" } })?.providerRevisionId, defaultCloudTranscribeModel.providerRevisionId);
  for (const model of cloudTranscribeModels)
    assert.equal(transcriptionOverride({ capability: "Transcribe", transcription: { mode: "cloud", modelId: model.id } })?.providerRevisionId, model.providerRevisionId);
  assert.throws(() => transcriptionOverride({ capability: "Transcribe", transcription: { mode: "cloud", modelId: "typo" } }), /invalid_transcription_model/);
  assert.throws(() => transcriptionOverride({ capability: "InspectPdf", transcription: { mode: "cloud" } }), /invalid_transcription_selection/);
  assert.throws(() => transcriptionOverride({ capability: "Transcribe", transcription: { mode: "cloud" }, profileRevisionId: "local" }), /invalid_transcription_selection/);
  assert.throws(() => transcriptionOverride({ capability: "Transcribe", transcription: { mode: "local", modelId: "x" } }), /invalid_transcription_selection/);
  assert.throws(() => transcriptionOverride({ capability: "Transcribe", transcription: { mode: "local" }, runOverride: { providerRevisionId: defaultCloudTranscribeModel.providerRevisionId, settings: {} } }), /invalid_transcription_selection/);
});
test("cloud duration rejects unsupported WAV instead of uploading it", () => {
  assert.equal(cloudAudioDuration(wav()), 1);
  for (const offset of [0, 4, 8, 20, 22, 24, 28, 32, 34, 40]) {
    const bytes = wav();
    bytes[offset] = bytes[offset]! ^ 255;
    assert.throws(() => cloudAudioDuration(bytes), /invalid_cloud_audio/);
  }
});
test("OpenRouter sends the exact selected model without hints and preserves cost/raw receipt without fabricated timing", async () => {
  for (const model of cloudTranscribeModels.filter(m => m.channel === "openrouter")) {
    const f = fixture(model.id);
    let count = 0;
    const output = await runCloudTranscription({ ...f, fetchImpl: async (url, init) => {
        count++;
        assert.equal(String(url), "https://openrouter.ai/api/v1/audio/transcriptions");
        assert.equal(init?.redirect, "error");
        const body = JSON.parse(String(init?.body));
        assert.deepEqual(Object.keys(body).sort(), ["input_audio", "model", "response_format", ...(model.format === "verbose_json" ? ["timestamp_granularities"] : [])]);
        assert.equal(body.model, model.id);
        assert.equal(body.response_format, model.format);
        assert.equal(Buffer.from(body.input_audio.data, "base64").compare(f.audio), 0);
        return json({ text: "ما أعصب", usage: { cost: "0.0001" }, segments: [{ text: "native", start: 0, end: 1 }] });
      } });
    assert.equal(output.strictTranscript, "ما أعصب");
    assert.equal(output.normalizedScoringView, "ما اعصب");
    assert.equal(output.result.cloud?.actualCostUsd, .0001);
    assert(Math.abs(output.result.cloud!.actualUsdPerAudioHour! - .36) < 1e-12);
    assert.deepEqual(output.result.segments, []);
    assert.equal(output.result.computeType, null);
    assert.equal(output.evidence.model.revision, cloudModelRevision(model));
    assert.equal((output.evidence.cloud?.rawResponse as any).segments.length, 1);
    assert.equal(f.submission?.state, "Completed");
    const again = await runCloudTranscription({ ...f, fetchImpl: async () => { throw new Error("must not resend"); } });
    assert.deepEqual(again, output);
    assert.equal(count, 1);
  }
});
test("missing, negative, blank and nonfinite billing stays null; actual zero stays zero", async () => {
  for (const cost of [undefined, -1, " ", "NaN", null, 0]) {
    const f = fixture();
    const output = await runCloudTranscription({ ...f, fetchImpl: async () => json({ text: "", usage: { cost } }) });
    assert.equal(output.evidence.cloud?.actualCostUsd, cost === 0 ? 0 : null);
  }
});
test("ambiguous submission and structured failures are durable and never retried or rerouted", async () => {
  for (const status of [400, 429, 503, 0]) {
    const f = fixture();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (status === 0)
        throw new Error("connection lost test-secret");
      return json({ error: "test-secret" }, status);
    };
    await assert.rejects(runCloudTranscription({ ...f, fetchImpl }), /transcription_failed/);
    await assert.rejects(runCloudTranscription({ ...f, fetchImpl }), /cloud_submit_outcome_ambiguous/);
    assert.equal(calls, 1);
    assert(!JSON.stringify(f.failure).includes("test-secret"));
  }
});
test("approval, payload identity and credentials block all network activity", async () => {
  for (const kind of ["approval", "payload", "credential"]) {
    const f = fixture();
    if (kind === "approval")
      f.revoke();
    if (kind === "payload")
      f.audio[100] = 1;
    await assert.rejects(runCloudTranscription({ ...f, resolveSecret: () => kind === "credential" ? "" : "test-secret", fetchImpl: async () => { assert.fail("must not upload"); } }));
    assert.equal(f.submission, null);
  }
});
test("Soniox uses owned UUIDs, exact usage identity and stores evidence before remote deletion", async () => {
  const f = fixture("soniox/stt-async-v5"), fileId = randomUUID(), jobId = randomUUID(), calls: string[] = [];
  const output = await runCloudTranscription({ ...f, fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(`${init?.method} ${path}`);
      if (init?.method === "DELETE") {
        assert.equal(f.submission?.state, "Completed");
        return new Response(null, { status: 204 });
      }
      if (path === "/v1/files") {
        assert(init?.body instanceof FormData);
        return json({ id: fileId });
      }
      if (path === "/v1/transcriptions") {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.file_id, fileId);
        assert.equal(body.client_reference_id, f.claim.operationRunId);
        assert.equal(body.model, "stt-async-v5");
        assert(!("language_hints" in body));
        return json({ id: jobId });
      }
      if (path.endsWith("/transcript"))
        return json({ id: jobId, text: "صوت", tokens: [{ text: "صوت", start_ms: 0, end_ms: 1000 }] });
      if (path === "/v1/usage-logs")
        return json({ usage_logs: [{ client_reference_id: "someone-else", cost_usd: "9", model: "stt-async-v5" }, { client_reference_id: f.claim.operationRunId, model: "stt-async-v5", cost_usd: "0.001" }] });
      return json({ id: jobId, model: "stt-async-v5", file_id:fileId, client_reference_id:f.claim.operationRunId, status: "completed" });
    } });
  assert.equal(output.result.cloud?.actualCostUsd, .001);
  assert(f.submission?.jobDeleted && f.submission.fileDeleted);
  assert(!JSON.stringify(output).includes("someone-else"));
  assert(calls.includes(`DELETE /v1/files/${fileId}`));
});
test("Soniox rejects wrong job identity, retains known IDs, and never guesses deletion targets", async () => {
  const f = fixture("soniox/stt-async-v5"), fileId = randomUUID(), jobId = randomUUID();
  let calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => { calls++; assert.notEqual(init?.method, "DELETE"); return json(calls === 1 ? { id: fileId } : calls === 2 ? { id: jobId } : { id: randomUUID(), model: "stt-async-v5", file_id:fileId, client_reference_id:f.claim.operationRunId, status: "completed" }); };
  await assert.rejects(runCloudTranscription({ ...f, fetchImpl }), /transcription_failed/);
  assert.equal(f.submission?.remoteJobId, jobId);
  await cleanupCloudTranscription({ ...f, operationRunId: f.claim.operationRunId, fetchImpl });
  assert.equal(calls, 3);
});
test("concurrent cleanup cannot delete terminal Soniox output before durable result retention", async () => {
  const f = fixture("soniox/stt-async-v5"), fileId = randomUUID(), jobId = randomUUID();
  let calls = 0, deleted = 0;
  await runCloudTranscription({ ...f, fetchImpl: async (url, init) => {
      if (init?.method === "DELETE") {
        deleted++;
        assert(f.submission?.evidenceRetained);
        return new Response(null, { status: 204 });
      }
      calls++;
      if (calls === 1)
        return json({ id: fileId });
      if (calls === 2)
        return json({ id: jobId });
      if (calls === 3)
        return json({ id: jobId, model: "stt-async-v5", file_id:fileId, client_reference_id:f.claim.operationRunId, status: "completed" });
      if (String(url).endsWith("/transcript")) {
        assert.equal(f.submission?.terminalStatus, "completed");
        assert.equal(f.submission?.evidenceRetained, false);
        await cleanupCloudTranscription({ ...f, operationRunId: f.claim.operationRunId, fetchImpl: async () => assert.fail("concurrent cleanup must wait") });
        return json({ id: jobId, text: "محفوظ" });
      }
      return json({ usage_logs: [] });
    } });
  assert.equal(deleted, 2);
});
test("failed local attempt reconciles known Soniox terminal job without any POST, retains transcript before cleanup", async () => {
  const f = fixture("soniox/stt-async-v5"), fileId = randomUUID(), jobId = randomUUID();
  let calls = 0;
  await assert.rejects(runCloudTranscription({ ...f, fetchImpl: async () => { calls++; if (calls === 1)
      return json({ id: fileId }); if (calls === 2)
      return json({ id: jobId }); throw new Error("timeout"); } }));
  assert.equal(f.submission?.state, "Failed");
  assert.equal(f.submission?.evidenceRetained, false);
  await reconcileCloudTranscription({ ...f, operationRunId: f.claim.operationRunId, fetchImpl: async (url, init) => {
      assert.notEqual(init?.method, "POST");
      if (init?.method === "DELETE") {
        assert(f.submission?.evidenceRetained);
        return new Response(null, { status: 204 });
      }
      return json(String(url).endsWith("/transcript") ? { id: jobId, text: "retained after timeout" } : { id: jobId, model: "stt-async-v5", file_id:fileId, client_reference_id:f.claim.operationRunId, status: "completed" });
    } });
  assert.equal(f.submission?.state, "Failed");
  assert(f.submission?.jobDeleted && f.submission.fileDeleted);
});

test("cleanup audit omits credential echoes across truncation and stream boundaries",async()=>{
  for(const split of [4093,4096]){
    const f=fixture("soniox/stt-async-v5");await f.store.reserve(f.claim.operationRunId);
    await f.store.remote(f.claim.operationRunId,{jobId:randomUUID(),fileId:randomUUID(),terminalStatus:"error"});
    await f.store.fail(f.claim.operationRunId,{reason:"terminal error retained"});
    const prefix="x".repeat(split)+"test-se";
    await assert.rejects(cleanupCloudTranscription({...f,operationRunId:f.claim.operationRunId,fetchImpl:async()=>new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(prefix));controller.enqueue(new TextEncoder().encode("cret"));controller.close();}}),{status:503})}),/cloud_cleanup_failed/);
    const serialized=JSON.stringify(f.receipts);assert(!serialized.includes("test-se"));assert(!serialized.includes("test-secret"));assert(serialized.includes('"bodyOmitted":true'));
  }
});

test("Soniox matching job ID and model cannot authorize cleanup of a different client reference",async()=>{
  const f=fixture("soniox/stt-async-v5"),jobId=randomUUID(),fileId=randomUUID();let calls=0;
  const fetchImpl:typeof fetch=async(_url,options)=>{assert.notEqual(options?.method,"DELETE");calls++;return json(calls===1?{id:fileId}:calls===2?{id:jobId}:{id:jobId,model:"stt-async-v5",file_id:fileId,client_reference_id:"another-job",status:"completed"});};
  await assert.rejects(runCloudTranscription({...f,fetchImpl}),/transcription_failed/);
  await assert.rejects(reconcileCloudTranscription({...f,operationRunId:f.claim.operationRunId,fetchImpl}),/cloud_job_identity_mismatch/);
  assert.equal(f.submission?.evidenceRetained,false);assert.equal(f.submission?.jobDeleted,false);
});
