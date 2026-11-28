import { providerOperationTimeouts } from "../timeouts.js";
import { createHash } from "node:crypto";
import type { ExecutionClaim } from "../service.js";
import type { CloudTranscribeStore } from "../cloud-transcribe-store.js";
import { cloudTranscribeModel, cloudTranscribeAdapterId, cloudTranscribeAdapterRevision, type CloudTranscribeModel } from "../cloud-transcribe-models.js";
import { cloudDestination, cloudModelRevision, cloudTranscribeMaximumBytes } from "../cloud-transcribe-config.js";
import { isValidTranscribeOutput, type TranscribeOutput } from "../../media/transcribe.js";
import { normalizeScoringText } from "../../media/transcribe-normalization.js";
const responseLimit = 16 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
type Json = Record<string, unknown>;
export class CloudTranscribeFailure extends Error {
  constructor(readonly rawEvidence: unknown) { super("transcription_failed"); }
}
function ownedSonioxJob(data:Json,jobId:string,fileId:string|null,reference:string):boolean {
  return data.id===jobId && data.model==="stt-async-v5" && data.file_id===fileId && data.client_reference_id===reference;
}
async function readCloudResponse(response: Response, secret: string): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body)
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > responseLimit) {
        throw new CloudTranscribeFailure({ httpStatus: response.status, reason: "response_too_large" });
      }
      chunks.push(Buffer.from(chunk));
    }
  const raw = Buffer.concat(chunks).toString("utf8").replaceAll(secret, "[REDACTED]");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  }
  catch {
    throw new CloudTranscribeFailure({ httpStatus: response.status, body: raw, reason: "invalid_json" });
  }
  if (!response.ok || typeof data !== "object" || data === null || Array.isArray(data))
    throw new CloudTranscribeFailure({ httpStatus: response.status, body: data });
  return data as Json;
}
/** Accept only the platform's normalized PCM WAV; do not trust a remote duration. */
export function cloudAudioDuration(audio: Uint8Array): number {
  const bytes = Buffer.from(audio);
  if (bytes.length > cloudTranscribeMaximumBytes || bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF"
    || bytes.toString("ascii", 8, 12) !== "WAVE" || bytes.readUInt32LE(4) + 8 !== bytes.length)
    throw new Error("invalid_cloud_audio");
  let byteRate = 0, dataBytes = 0, formatFound = false, dataFound = false;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const kind = bytes.toString("ascii", offset, offset + 4), size = bytes.readUInt32LE(offset + 4), start = offset + 8;
    if (start + size > bytes.length)
      throw new Error("invalid_cloud_audio");
    if (kind === "fmt ") {
      if (formatFound || size < 16 || bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 2) !== 1
        || bytes.readUInt32LE(start + 4) !== 16000 || bytes.readUInt16LE(start + 14) !== 16
        || bytes.readUInt16LE(start + 12) !== 2 || bytes.readUInt32LE(start + 8) !== 32000)
        throw new Error("invalid_cloud_audio");
      formatFound = true;
      byteRate = 32000;
    }
    if (kind === "data") {
      if (dataFound || size % 2)
        throw new Error("invalid_cloud_audio");
      dataFound = true;
      dataBytes = size;
    }
    offset = start + size + (size % 2);
  }
  if (!formatFound || !dataFound || dataBytes === 0)
    throw new Error("invalid_cloud_audio");
  return dataBytes / byteRate;
}
export interface CloudTranscribeDependencies {
  store: CloudTranscribeStore;
  resolveSecret: (channel: CloudTranscribeModel["channel"]) => string;
  fetchImpl?: typeof fetch;
  pollMilliseconds?: number;
}
function modelOutput(model: CloudTranscribeModel, text: string, duration: number, audioHash: string, raw: unknown, cost: number | null): TranscribeOutput {
  const normalized = normalizeScoringText(text);
  // No invented VAD, beam, precision, language confidence, or utterance matching.
  return { strictTranscript: text, normalizedScoringView: normalized, warnings: ["cloud_native_utterance_timing_unavailable", ...(cost === null ? ["cloud_actual_cost_unavailable"] : [])],
    result: { schemaVersion: "transcribe-v1", transcript: text, normalizedScoringView: normalized, segments: [], language: "und", languageProbability: null,
      durationSeconds: duration, profile: "Cloud", model: model.id, computeType: null, vad: null, beamSize: null,
      cloud: { timing: "Unavailable", channel: model.channel, actualCostUsd: cost, actualUsdPerAudioHour: cost === null ? null : cost * 3600 / duration } },
    evidence: { schemaVersion: "transcribe-evidence-v1", adapter: { id: cloudTranscribeAdapterId, revision: cloudTranscribeAdapterRevision },
      runtime: { package: "remote-stt-api", version: "cloud-transcribe-rest-v1" }, model: { name: model.id, revision: cloudModelRevision(model), computeType: null },
      vad: { enabled: null, config: null }, beamSize: null, language: "und", languageProbability: null, durationSeconds: duration, segmentCount: 0,
      strictTranscriptSha256: hash(text), strictTranscriptSizeBytes: Buffer.byteLength(text), scoringViewSha256: hash(normalized), scoringViewSizeBytes: Buffer.byteLength(normalized),
      sandboxNetwork: "Brokered", transcribedAt: new Date().toISOString(),
      cloud: { channel: model.channel, modelId: model.id, actualCostUsd: cost, timing: "Unavailable", rawResponse: raw, inputSha256: audioHash } } };
}
function validCost(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string")
    return null;
  const number = Number(value);
  return (typeof value !== "string" || /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) && Number.isFinite(number) && number >= 0 ? number : null;
}
export async function runCloudTranscription(input: CloudTranscribeDependencies & {
  claim: Pick<ExecutionClaim, "operationRunId" | "jobId" | "attemptId" | "leaseToken" | "leaseGeneration">;
  audio: Uint8Array;
  modelId: string;
  signal: AbortSignal;
}): Promise<TranscribeOutput> {
  const { store, claim } = input, model = cloudTranscribeModel(input.modelId), id = claim.operationRunId;
  const duration = cloudAudioDuration(input.audio), audioHash = hash(input.audio), plan = await store.approvedPlan(id);
  if (plan.destination !== cloudDestination(model) || plan.metadata.modelId !== model.id || plan.payload.sha256 !== audioHash
    || plan.payload.sizeBytes !== input.audio.byteLength)
    throw new Error("cloud_plan_mismatch");
  const secret = input.resolveSecret(model.channel);
  if (!secret || /\s/u.test(secret))
    throw new Error("cloud_credential_unavailable");
  const redact = (s: string) => s.replaceAll(secret, "[REDACTED]");
  const fetchImpl = input.fetchImpl ?? fetch;
  const request = async (method: string, path: string, body?: BodyInit, contentType?: string): Promise<Json> => {
    input.signal.throwIfAborted();
    const result = await store.request(id, claim, method === "POST" ? "Send" : "Fetch", async (receipt) => {
      const response = await fetchImpl(cloudDestination(model) + path, { method, headers: { Authorization: `Bearer ${secret}`, ...(contentType ? { "Content-Type": contentType } : {}) },
        ...(body !== undefined ? { body } : {}), redirect: "error", signal: AbortSignal.any([input.signal, AbortSignal.timeout(providerOperationTimeouts.cloudRequestMilliseconds)]) });
      await receipt({ httpStatus: response.status, path: path.split("?")[0]! });
      return readCloudResponse(response, secret);
    }, path.split("?")[0]);
    return result;
  };
  const previous = await store.get(id);
  if (previous?.state === "Completed" && previous.result)
    return previous.result;
  input.signal.throwIfAborted();
  if (!await store.reserve(id))
    throw new Error("cloud_submit_outcome_ambiguous");
  try {
    let raw: Json, cost: number | null = null;
    if (model.channel === "openrouter") {
      raw = await request("POST", "/audio/transcriptions", JSON.stringify({ model: model.id, input_audio: { data: Buffer.from(input.audio).toString("base64"), format: "wav" }, response_format: model.format,
        ...(model.format === "verbose_json" ? { timestamp_granularities: ["segment", "word"] } : {}) }), "application/json");
      cost = validCost((raw.usage as Json | undefined)?.cost);
    }
    else {
      const form = new FormData();
      form.append("file", new Blob([Uint8Array.from(input.audio)], { type: "audio/wav" }), "audio.wav");
      const uploaded = await request("POST", "/files", form);
      if (typeof uploaded.id !== "string" || !uuid.test(uploaded.id))
        throw new CloudTranscribeFailure({ reason: "invalid_upload_id", body: uploaded });
      await store.remote(id, { fileId: uploaded.id });
      const createdAt = new Date(Date.now() - 60000).toISOString();
      const job = await request("POST", "/transcriptions", JSON.stringify({ model: "stt-async-v5", file_id: uploaded.id, client_reference_id: id, enable_language_identification: true, enable_speaker_diarization: false }), "application/json");
      if (typeof job.id !== "string" || !uuid.test(job.id))
        throw new CloudTranscribeFailure({ reason: "invalid_job_id", body: job });
      const jobId = job.id;
      await store.remote(id, { jobId });
      let terminal: Json;
      const deadline = Date.now() + providerOperationTimeouts.cloudOperationMilliseconds;
      for (;;) {
        terminal = await request("GET", `/transcriptions/${jobId}`);
        if (!ownedSonioxJob(terminal,jobId,uploaded.id,id))
          throw new CloudTranscribeFailure({ reason: "job_identity_mismatch", body: terminal });
        if (terminal.status === "completed" || terminal.status === "error")
          break;
        if (!["queued", "processing"].includes(String(terminal.status)) || Date.now() > deadline)
          throw new Error("cloud_job_timeout_or_unknown_status");
        await new Promise<void>((resolve, reject) => {
          const cancel = () => { clearTimeout(timer); reject(new Error("cloud_transcription_cancelled")); };
          const timer = setTimeout(() => { input.signal.removeEventListener("abort", cancel); resolve(); }, input.pollMilliseconds ?? 2000);
          if (input.signal.aborted)
            cancel();
          else
            input.signal.addEventListener("abort", cancel, { once: true });
        });
      }
      await store.remote(id, { terminalStatus: String(terminal.status) });
      if (terminal.status !== "completed")
        throw new CloudTranscribeFailure({ reason: "remote_processing_error", body: terminal });
      raw = await request("GET", `/transcriptions/${jobId}/transcript`);
      if (raw.id !== jobId)
        throw new CloudTranscribeFailure({ reason: "transcript_identity_mismatch", body: raw });
      const end = new Date(Date.now() + 1000).toISOString();
      let cursor: unknown;
      const matching: Json[] = [];
      try {
        for (let page = 0; page < 5; page++) {
          const query = new URLSearchParams({ start_time: createdAt, end_time: end, limit: "1000", sort: "end_time_asc", ...(typeof cursor === "string" ? { cursor } : {}) });
          const usage = await request("GET", `/usage-logs?${query}`);
          if (!Array.isArray(usage.usage_logs))
            break;
          matching.push(...usage.usage_logs.filter((x: Json) => x.client_reference_id === id && x.model === "stt-async-v5"));
          cursor = usage.next_page_cursor;
          if (!cursor)
            break;
        }
        if (!cursor && matching.length === 1)
          cost = validCost(matching[0]!.cost_usd);
      }
      catch { /* Missing billing remains explicitly unknown; never resend transcription. */ }
      raw = { ...raw, billing: matching.length === 1 ? matching[0] : null };
    }
    if (typeof raw.text !== "string" || raw.error != null)
      throw new CloudTranscribeFailure({ reason: "missing_transcript", body: raw });
    const output = modelOutput(model, raw.text, duration, audioHash, raw, cost);
    if (!isValidTranscribeOutput(output, { profile: "Cloud", model: model.id, modelRevision: cloudModelRevision(model), computeType: null, beamSize: null, vad: null, vadConfig: null,
      adapter: { id: cloudTranscribeAdapterId, revision: cloudTranscribeAdapterRevision } }))
      throw new CloudTranscribeFailure({ reason: "invalid_candidate", body: raw });
    await store.complete(id, output);
    await cleanupCloudTranscription({ ...input, operationRunId: id }).catch(() => { });
    return output;
  }
  catch (error) {
    const evidence = error instanceof CloudTranscribeFailure ? error.rawEvidence
      : { reason: error instanceof Error ? redact(error.message) : "cloud_request_failed" };
    await store.fail(id, evidence);
    throw new CloudTranscribeFailure(evidence);
  }
}
export async function cleanupCloudTranscription(input: CloudTranscribeDependencies & {
  operationRunId: string;
}): Promise<void> {
  const { store, operationRunId: id } = input, submission = await store.get(id);
  if (!submission || !submission.evidenceRetained || !submission.terminalStatus || !['completed', 'error'].includes(submission.terminalStatus))
    return;
  const plan = await store.approvedPlan(id), model = cloudTranscribeModel(plan.metadata.modelId);
  if (model.channel !== "soniox" || plan.destination !== cloudDestination(model))
    return;
  const key = input.resolveSecret("soniox");
  if (!key || /\s/u.test(key))
    throw new Error("cloud_credential_unavailable");
  for (const [kind, remoteId, deleted] of [["job", submission.remoteJobId, submission.jobDeleted], ["file", submission.remoteFileId, submission.fileDeleted]] as const) {
    if (!remoteId || deleted)
      continue;
    if (!uuid.test(remoteId))
      throw new Error("invalid_cloud_remote_id");
    let status: 204 | 404;
    await store.request(id, undefined, "Delete", async (receipt) => {
      const response = await (input.fetchImpl ?? fetch)(cloudDestination(model) + (kind === "job" ? "/transcriptions/" : "/files/") + remoteId, { method: "DELETE", headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(30000) });
      // Arbitrary provider error bodies may echo full or partial credentials. Persist
      // status/path only; discard the body rather than retaining an unsafe fragment.
      await response.body?.cancel().catch(()=>{});
      await receipt({ httpStatus: response.status, path: (kind === "job" ? "/transcriptions/" : "/files/") + remoteId,
        ...(response.status!==204&&response.status!==404?{bodyOmitted:true}:{}) });
      if (response.status !== 204 && response.status !== 404)
        throw new Error("cloud_cleanup_failed");
      status = response.status;
    }, (kind === "job" ? "/transcriptions/" : "/files/") + remoteId);
    await store.deleted(id, kind, status!);
  }
}
/** Only GETs known owned IDs after a failed local attempt; never resubmits audio/jobs. */
export async function reconcileCloudTranscription(input: CloudTranscribeDependencies & {
  operationRunId: string;
}): Promise<void> {
  const { store, operationRunId: id } = input, submission = await store.get(id);
  if (!submission || submission.state !== "Failed" || !submission.remoteJobId || !uuid.test(submission.remoteJobId))
    return;
  const plan = await store.approvedPlan(id), model = cloudTranscribeModel(plan.metadata.modelId);
  if (model.channel !== "soniox" || plan.destination !== cloudDestination(model))
    return;
  const key = input.resolveSecret("soniox");
  if (!key || /\s/u.test(key))
    throw new Error("cloud_credential_unavailable");
  const get = async (path: string): Promise<Json> => store.request(id, undefined, "Reconcile", async (receipt) => {
    const response = await (input.fetchImpl ?? fetch)(cloudDestination(model) + path, { headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(30000) });
    await receipt({ httpStatus: response.status, path });
    return readCloudResponse(response, key);
  }, path);
  try {
    const status = await get(`/transcriptions/${submission.remoteJobId}`);
    if (!ownedSonioxJob(status,submission.remoteJobId,submission.remoteFileId,id))
      throw new Error("cloud_job_identity_mismatch");
    if (status.status !== "completed" && status.status !== "error")
      return;
    let transcript: Json | null = null;
    if (status.status === "completed") {
      transcript = await get(`/transcriptions/${submission.remoteJobId}/transcript`);
      if (transcript.id !== submission.remoteJobId || typeof transcript.text !== "string")
        throw new Error("cloud_transcript_identity_mismatch");
    }
    await store.reconciled(id, status.status, { status, transcript, actualCostUsd: null, reason: "reconciled_after_failed_attempt_no_resubmission" });
    await cleanupCloudTranscription(input);
  }
  finally {
    await store.checkedReconciliation(id);
  }
}
