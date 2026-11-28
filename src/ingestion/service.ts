import { mapListWindow } from "../shared/list-pagination.js";
import type { ListWindow, ListWindowResult } from "../shared/list-pagination.js";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArtifactReceipt, createArtifactService } from "../artifacts/service.js";
import type { PlatformAction } from "../security/access.js";
import { createUuidV7 } from "../shared/identity.js";
import {
  FetchBrokerError,
  type createFetchBroker,
  type FetchBrokerErrorCode,
} from "./fetch-broker.js";
import type { RecoverSandboxInput, PdfRecoveryResult } from "../execution/adapters/pdf-sandbox.js";

export type IngestionStatus = "AwaitingUpload" | "AwaitingFetch" | "Fetching" | "Uploaded" | "Accepted" | "Rejected" | "Quarantined";

export type RecoveryTool = "pikepdf" | "qpdf";
export type RecoveryOutcome = "FullRecovery" | "PartialRecovery" | "RecoveryFailed" | "ValidationIncomplete";

export interface RecoveryBudget {
  timeoutMilliseconds?: number;
  maxMemoryBytes?: number;
  maxPages?: number;
}

export interface RecoveryAttemptRecord {
  id: string;
  ingestionRequestId: string;
  tool: RecoveryTool;
  toolVersion: string;
  budget: RecoveryBudget;
  outcome: RecoveryOutcome;
  redactedEvidence: Record<string, unknown>;
  recoveredArtifactId?: string;
  recoveredBundleId?: string;
  partialRecoveryReportId?: string;
  createdAt: Date;
}

export interface PartialRecoveryReportRecord {
  id: string;
  recoveryAttemptId: string;
  ingestionRequestId: string;
  recoveredPages: Array<{ pageIndex: number; pageLabel: string; artifactId: string }>;
  missingPages: Array<{ pageIndex: number; pageLabel: string; reason: string }>;
  totalPages?: number;
  createdAt: Date;
}

export interface RecoveryAttemptView {
  schemaVersion: "recovery-attempt-v1";
  id: string;
  ingestionRequestId: string;
  tool: RecoveryTool;
  toolVersion: string;
  budget: RecoveryBudget;
  outcome: RecoveryOutcome;
  redactedEvidence: Record<string, unknown>;
  recoveredArtifactId?: string;
  recoveredBundleId?: string;
  partialRecoveryReportId?: string;
  createdAt: string;
}

export interface PartialRecoveryReportView {
  schemaVersion: "partial-recovery-report-v1";
  id: string;
  recoveryAttemptId: string;
  ingestionRequestId: string;
  recoveredPages: Array<{ pageIndex: number; pageLabel: string; artifactId: string }>;
  missingPages: Array<{ pageIndex: number; pageLabel: string; reason: string }>;
  totalPages?: number;
  createdAt: string;
}

export interface InspectedPayload {
  sizeBytes: number;
  sha256: string;
  mediaType: string;
}

export interface IngestionRequestRecord {
  id: string;
  resourceVersion?: number;
  clientIdentityId: string;
  status: IngestionStatus;
  originalName: string;
  declaredMediaType: string;
  expectedSizeBytes?: number;
  expectedSha256?: string;
  quarantineKey: string;
  sourceUrlSha256?: string;
  createdAt: Date;
  inspection?: InspectedPayload;
  artifactId?: string;
  contentDescriptorId?: string;
  rejectionCode?: string;
}

export interface IngestionRepository {
  createRequest(record: IngestionRequestRecord): Promise<IngestionRequestRecord>;
  findRequest(id: string): Promise<IngestionRequestRecord | null>;
  claimFetch(id: string): Promise<IngestionRequestRecord | null>;
  recordUpload(
    id: string,
    inspection: InspectedPayload,
  ): Promise<IngestionRequestRecord>;
  recordFetch(
    id: string,
    inspection: InspectedPayload,
  ): Promise<IngestionRequestRecord>;
  rejectRequest(id: string, rejectionCode: string): Promise<IngestionRequestRecord>;
  quarantineRequest(id: string, rejectionCode?: string): Promise<IngestionRequestRecord>;
  recordRecoveryAttempt(attempt: RecoveryAttemptRecord): Promise<RecoveryAttemptRecord>;
  findRecoveryAttemptsPage?(ingestionRequestId: string, window: ListWindow): Promise<ListWindowResult<RecoveryAttemptRecord>>;
  findRecoveryAttempts(ingestionRequestId: string): Promise<RecoveryAttemptRecord[]>;
  findRecoveryAttempt(attemptId: string): Promise<RecoveryAttemptRecord | null>;
  findPartialRecoveryReport(ingestionRequestId: string): Promise<PartialRecoveryReportRecord | null>;
}

export interface PayloadStore {
  writeQuarantine(
    key: string,
    content: AsyncIterable<Uint8Array>,
    maximumBytes: number,
  ): Promise<void>;
  acceptQuarantine(key: string, digest: string): Promise<string>;
  discardQuarantine(key: string): Promise<void>;
  read(key: string, start?: number, endInclusive?: number): Promise<AsyncIterable<Uint8Array>>;
  exists(key: string): Promise<boolean>;
  write(key: string, content: AsyncIterable<Uint8Array>): Promise<void>;
}

export interface IngestionRequestView {
  schemaVersion: "ingestion-request-v1";
  id: string;
  resourceVersion: number;
  allowedActions: ("UploadIngestionPayload" | "FinalizeIngestion" | "AttemptPdfRecovery")[];
  status: IngestionStatus;
  originalName: string;
  declaredMediaType: string;
  expectedSizeBytes?: number;
  expectedSha256?: string;
  actualSizeBytes?: number;
  actualSha256?: string;
  detectedMediaType?: string;
  rejectionCode?: string;
  artifactId?: string;
  artifact?: ArtifactReceipt;
}

export class IngestionError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "not_owned"
      | "invalid_state"
      | "fetch_in_progress"
      | "payload_too_large"
      | "idempotency_conflict"
      | "quarantine_payload_not_found"
      | "recovery_failed"
      | "invalid_recovery_budget"
      | "partial_recovery_report_not_found",
    readonly ingestionRequestId?: string,
  ) {
    super(code);
  }
}

export type IngestionFetchErrorCode = FetchBrokerErrorCode | "fetch_media_type_mismatch";

export class IngestionFetchError extends Error {
  constructor(
    readonly code: IngestionFetchErrorCode,
    readonly ingestionRequestId: string,
  ) {
    super(code);
  }
}

function detectMediaType(header: Uint8Array, totalSize: number): string | null {
  const bytes = Buffer.from(header);
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF"
      && bytes.subarray(8, 12).toString("ascii") === "WAVE") return "audio/wav";
  if (bytes.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
  if (
    bytes[0] === 0xff
    && (bytes[1]! & 0xe0) === 0xe0
    && (bytes[1]! & 0x06) !== 0
    && (bytes[2]! & 0xf0) !== 0
    && (bytes[2]! & 0xf0) !== 0xf0
    && (bytes[2]! & 0x0c) !== 0x0c
  ) return "audio/mpeg";
  const firstBoxSize = bytes.length >= 4 ? bytes.readUInt32BE(0) : 0;
  if (
    bytes.subarray(4, 8).toString("ascii") === "ftyp"
    && firstBoxSize >= 12
    && firstBoxSize <= totalSize
  ) {
    const mp4Brands = new Set([
      "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
      "mp41", "mp42", "avc1", "dash", "M4V ", "MSNV",
    ]);
    if (mp4Brands.has(bytes.subarray(8, 12).toString("ascii"))) return "video/mp4";
  }
  const text = bytes.toString("utf8").trimStart();
  if (text.startsWith("{") || text.startsWith("[")) {
    return "application/json";
  }
  return null;
}

function view(record: IngestionRequestRecord, availableActions?: readonly PlatformAction[]): IngestionRequestView {
  const isPdf = record.declaredMediaType === "application/pdf";
  const candidates: IngestionRequestView["allowedActions"] = record.status === "AwaitingUpload"
    ? ["UploadIngestionPayload"]
    : record.status === "Uploaded"
      ? (isPdf ? ["FinalizeIngestion", "AttemptPdfRecovery"] : ["FinalizeIngestion"])
      : ((record.status === "Quarantined" || record.status === "Rejected") && isPdf)
        ? ["AttemptPdfRecovery"]
        : [];
  const base: IngestionRequestView = {
    schemaVersion: "ingestion-request-v1",
    id: record.id,
    resourceVersion: record.resourceVersion ?? 1,
    allowedActions: candidates.filter((action) => availableActions?.includes(action) ?? true),
    status: record.status,
    originalName: record.originalName,
    declaredMediaType: record.declaredMediaType,
  };
  if (record.expectedSizeBytes !== undefined) base.expectedSizeBytes = record.expectedSizeBytes;
  if (record.expectedSha256 !== undefined) base.expectedSha256 = record.expectedSha256;
  if (record.inspection) {
    base.actualSizeBytes = record.inspection.sizeBytes;
    base.actualSha256 = record.inspection.sha256;
    base.detectedMediaType = record.inspection.mediaType;
  }
  if (record.rejectionCode !== undefined) base.rejectionCode = record.rejectionCode;
  if (record.artifactId !== undefined) base.artifactId = record.artifactId;
  if (
    record.status === "Accepted"
    && record.artifactId
    && record.contentDescriptorId
    && record.inspection
  ) {
    base.artifact = {
      schemaVersion: "artifact-v1",
      id: record.artifactId,
      resourceVersion: 1,
      allowedActions: (["CreateDownloadGrant", "RequestArtifactDeletion"] as const).filter(
        (action) => availableActions?.includes(action) ?? true,
      ),
      disposition: "Available",
      contentDescriptor: {
        id: record.contentDescriptorId,
        mediaType: record.inspection.mediaType,
        sizeBytes: record.inspection.sizeBytes,
        sha256: record.inspection.sha256,
      },
      provenance: { ingestionRequestId: record.id },
    };
  }
  return base;
}

function viewRecoveryAttempt(record: RecoveryAttemptRecord): RecoveryAttemptView {
  return {
    schemaVersion: "recovery-attempt-v1",
    id: record.id,
    ingestionRequestId: record.ingestionRequestId,
    tool: record.tool,
    toolVersion: record.toolVersion,
    budget: record.budget,
    outcome: record.outcome,
    redactedEvidence: record.redactedEvidence,
    ...(record.recoveredArtifactId ? { recoveredArtifactId: record.recoveredArtifactId } : {}),
    ...(record.recoveredBundleId ? { recoveredBundleId: record.recoveredBundleId } : {}),
    ...(record.partialRecoveryReportId ? { partialRecoveryReportId: record.partialRecoveryReportId } : {}),
    createdAt: record.createdAt.toISOString(),
  };
}

function viewPartialRecoveryReport(record: PartialRecoveryReportRecord): PartialRecoveryReportView {
  return {
    schemaVersion: "partial-recovery-report-v1",
    id: record.id,
    recoveryAttemptId: record.recoveryAttemptId,
    ingestionRequestId: record.ingestionRequestId,
    recoveredPages: record.recoveredPages,
    missingPages: record.missingPages,
    ...(record.totalPages !== undefined ? { totalPages: record.totalPages } : {}),
    createdAt: record.createdAt.toISOString(),
  };
}

export function createIngestionService(dependencies: {
  repository: IngestionRepository;
  payloadStore: PayloadStore;
  artifacts: Pick<ReturnType<typeof createArtifactService>, "acceptIngestion" | "commitFullPdfRecovery" | "commitPartialPdfRecovery" | "getDisposition">;
  fetchBroker: Pick<ReturnType<typeof createFetchBroker>, "fetch">;
  maximumPayloadBytes: number;
  clock: () => Date;
  createId?: () => string;
  pdfSandbox: { recoverPdf: (input: RecoverSandboxInput) => Promise<PdfRecoveryResult> };
}) {
  async function ownedRequest(id: string, clientIdentityId: string) {
    const request = await dependencies.repository.findRequest(id);
    if (!request) throw new IngestionError("not_found");
    if (request.clientIdentityId !== clientIdentityId) throw new IngestionError("not_owned");
    return request;
  }

  async function inspectIntoQuarantine(
    request: IngestionRequestRecord,
    content: AsyncIterable<Uint8Array>,
  ): Promise<InspectedPayload> {
    const hash = createHash("sha256");
    const header: Buffer[] = [];
    let headerBytes = 0;
    let size = 0;
    async function* observedContent() {
      for await (const sourceChunk of content) {
        const chunk = Buffer.from(sourceChunk);
        size += chunk.byteLength;
        if (size > dependencies.maximumPayloadBytes) throw new IngestionError("payload_too_large");
        hash.update(chunk);
        if (headerBytes < 32) {
          const slice = chunk.subarray(0, 32 - headerBytes);
          header.push(slice);
          headerBytes += slice.byteLength;
        }
        yield chunk;
      }
    }
    try {
      await dependencies.payloadStore.writeQuarantine(
        request.quarantineKey,
        observedContent(),
        dependencies.maximumPayloadBytes,
      );
    } catch (error) {
      await dependencies.payloadStore.discardQuarantine(request.quarantineKey);
      throw error;
    }
    return {
      sizeBytes: size,
      sha256: hash.digest("hex"),
      mediaType: detectMediaType(Buffer.concat(header), size) ?? "application/octet-stream",
    };
  }

  async function finalize(input: {
    ingestionRequestId: string;
    clientIdentityId: string;
    availableActions?: readonly PlatformAction[];
  }): Promise<IngestionRequestView> {
    const request = await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
    if (request.status === "Accepted") {
      if (!request.inspection) throw new IngestionError("invalid_state");
      await dependencies.payloadStore.acceptQuarantine(
        request.quarantineKey,
        request.inspection.sha256,
      );
      await dependencies.payloadStore.discardQuarantine(request.quarantineKey);
      return view(request, input.availableActions);
    }
    if (request.status === "Rejected") return view(request, input.availableActions);
    if (request.status !== "Uploaded") throw new IngestionError("invalid_state");

    let rejectionCode: string | undefined;
    if (!request.inspection) throw new IngestionError("invalid_state");
    if (request.expectedSizeBytes === undefined || request.expectedSha256 === undefined) {
      throw new IngestionError("invalid_state");
    }
    if (request.inspection.sizeBytes !== request.expectedSizeBytes) rejectionCode = "size_mismatch";
    else if (request.inspection.sha256 !== request.expectedSha256.toLowerCase()) rejectionCode = "digest_mismatch";
    else if (request.inspection.mediaType === "application/octet-stream") rejectionCode = "unsupported_media_type";
    else if (
      request.inspection.mediaType !== request.declaredMediaType
      && !(request.inspection.mediaType === "application/json" && (request.declaredMediaType === "application/json" || request.declaredMediaType.endsWith("+json")))
    ) rejectionCode = "media_type_mismatch";

    if (rejectionCode) {
      await dependencies.payloadStore.discardQuarantine(request.quarantineKey);
      return view(await dependencies.repository.rejectRequest(request.id, rejectionCode), input.availableActions);
    }

    const storageKey = await dependencies.payloadStore.acceptQuarantine(
      request.quarantineKey,
      request.inspection.sha256,
    );
    const accepted = await dependencies.artifacts.acceptIngestion({ request, storageKey });
    await dependencies.payloadStore.acceptQuarantine(
      request.quarantineKey,
      request.inspection.sha256,
    );
    await dependencies.payloadStore.discardQuarantine(request.quarantineKey);
    return view(accepted, input.availableActions);
  }

  async function resolveFetchReplay(
    request: IngestionRequestRecord,
    clientIdentityId: string,
    availableActions?: readonly PlatformAction[],
  ): Promise<IngestionRequestView | null> {
    if (request.status === "Accepted") {
      return finalize({ ingestionRequestId: request.id, clientIdentityId, ...(availableActions ? { availableActions } : {}) });
    }
    if (request.status === "Rejected" && request.rejectionCode?.startsWith("fetch_")) {
      throw new IngestionFetchError(
        request.rejectionCode as IngestionFetchErrorCode,
        request.id,
      );
    }
    if (request.status === "Rejected") return view(request, availableActions);
    if (request.status === "Uploaded") {
      return finalize({ ingestionRequestId: request.id, clientIdentityId, ...(availableActions ? { availableActions } : {}) });
    }
    if (request.status === "Fetching") {
      throw new IngestionError("fetch_in_progress", request.id);
    }
    return null;
  }

  return {
    async createSession(input: {
      id: string;
      clientIdentityId: string;
      originalName: string;
      declaredMediaType: string;
      expectedSizeBytes: number;
      expectedSha256: string;
      availableActions?: readonly PlatformAction[];
    }): Promise<IngestionRequestView> {
      if (input.expectedSizeBytes > dependencies.maximumPayloadBytes) {
        throw new IngestionError("payload_too_large");
      }
      const record = await dependencies.repository.createRequest({
        ...input,
        status: "AwaitingUpload",
        quarantineKey: `quarantine/${input.id}`,
        createdAt: dependencies.clock(),
      });
      if (
        record.clientIdentityId !== input.clientIdentityId
        || record.originalName !== input.originalName
        || record.declaredMediaType !== input.declaredMediaType
        || record.expectedSizeBytes !== input.expectedSizeBytes
        || record.expectedSha256 !== input.expectedSha256
      ) throw new IngestionError("idempotency_conflict");
      return view(record, input.availableActions);
    },

    async upload(input: {
      ingestionRequestId: string;
      clientIdentityId: string;
      content: AsyncIterable<Uint8Array>;
      availableActions?: readonly PlatformAction[];
    }): Promise<IngestionRequestView> {
      const request = await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
      if (request.status !== "AwaitingUpload") throw new IngestionError("invalid_state");
      const uploaded = await dependencies.repository.recordUpload(
        request.id,
        await inspectIntoQuarantine(request, input.content),
      );
      return view(uploaded, input.availableActions);
    },

    async fetch(input: {
      id: string;
      clientIdentityId: string;
      sourceUrl: string;
      originalName: string;
      declaredMediaType: string;
      availableActions?: readonly PlatformAction[];
    }): Promise<IngestionRequestView> {
      const sourceUrlSha256 = createHash("sha256").update(input.sourceUrl).digest("hex");
      const request = await dependencies.repository.createRequest({
        id: input.id,
        clientIdentityId: input.clientIdentityId,
        status: "AwaitingFetch",
        originalName: input.originalName,
        declaredMediaType: input.declaredMediaType,
        quarantineKey: `quarantine/${input.id}`,
        sourceUrlSha256,
        createdAt: dependencies.clock(),
      });
      if (
        request.clientIdentityId !== input.clientIdentityId
        || request.originalName !== input.originalName
        || request.declaredMediaType !== input.declaredMediaType
        || request.sourceUrlSha256 !== sourceUrlSha256
      ) throw new IngestionError("idempotency_conflict");
      const replay = await resolveFetchReplay(request, input.clientIdentityId, input.availableActions);
      if (replay) return replay;
      if (request.status !== "AwaitingFetch") throw new IngestionError("invalid_state");
      const claimed = await dependencies.repository.claimFetch(request.id);
      if (!claimed) {
        const current = await ownedRequest(request.id, input.clientIdentityId);
        const resolved = await resolveFetchReplay(current, input.clientIdentityId, input.availableActions);
        if (resolved) return resolved;
        throw new IngestionError("fetch_in_progress", current.id);
      }

      let uploaded: IngestionRequestRecord;
      try {
        const fetched = await dependencies.fetchBroker.fetch(input.sourceUrl);
        const inspection = await inspectIntoQuarantine(claimed, fetched.content);
        if (fetched.mediaType !== "application/octet-stream" && fetched.mediaType !== input.declaredMediaType) {
          await dependencies.payloadStore.discardQuarantine(claimed.quarantineKey);
          await dependencies.repository.rejectRequest(claimed.id, "fetch_media_type_mismatch");
          throw new IngestionFetchError("fetch_media_type_mismatch", claimed.id);
        }
        uploaded = await dependencies.repository.recordFetch(claimed.id, inspection);
      } catch (error) {
        await dependencies.payloadStore.discardQuarantine(claimed.quarantineKey);
        if (error instanceof IngestionFetchError) throw error;
        const fetchError = error instanceof FetchBrokerError
          ? error
          : error instanceof IngestionError && error.code === "payload_too_large"
            ? new FetchBrokerError("fetch_payload_too_large")
            : new FetchBrokerError("fetch_unavailable");
        await dependencies.repository.rejectRequest(claimed.id, fetchError.code);
        throw new IngestionFetchError(fetchError.code, claimed.id);
      }
      return finalize({
        ingestionRequestId: uploaded.id,
        clientIdentityId: input.clientIdentityId,
        ...(input.availableActions ? { availableActions: input.availableActions } : {}),
      });
    },

    finalize,

    async get(input: { ingestionRequestId: string; clientIdentityId: string; availableActions?: readonly PlatformAction[] }) {
      const result = view(await ownedRequest(input.ingestionRequestId, input.clientIdentityId), input.availableActions);
      if (result.artifact) {
        const artifact = await dependencies.artifacts.getDisposition(result.artifact.id);
        if (!artifact) throw new IngestionError("invalid_state");
        result.artifact.disposition = artifact.disposition;
        result.artifact.resourceVersion = artifact.resourceVersion;
        const candidates: PlatformAction[] = artifact.disposition === "Available"
          ? ["CreateDownloadGrant", "RequestArtifactDeletion"]
          : artifact.disposition === "Deletion Requested" ? ["RestoreArtifact", "PurgeArtifactNow"] : [];
        result.artifact.allowedActions = candidates.filter(
          (action) => input.availableActions?.includes(action) ?? true,
        ) as ArtifactReceipt["allowedActions"];
      }
      return result;
    },

    async attemptRecovery(input: {
      ingestionRequestId: string;
      clientIdentityId: string;
      tool?: RecoveryTool;
      budget?: RecoveryBudget;
    }): Promise<RecoveryAttemptView> {
      const request = await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
      if (request.declaredMediaType !== "application/pdf") {
        throw new IngestionError("invalid_state");
      }
      if (request.status !== "Uploaded" && request.status !== "Quarantined" && request.status !== "Rejected") {
        throw new IngestionError("invalid_state");
      }
      const exists = await dependencies.payloadStore.exists(request.quarantineKey);
      if (!exists) {
        throw new IngestionError("quarantine_payload_not_found");
      }

      if (request.status !== "Quarantined") {
        await dependencies.repository.quarantineRequest(request.id);
      }

      const tool: RecoveryTool = input.tool ?? "pikepdf";
      const requestedBudget = input.budget ?? {};
      const budget: Required<RecoveryBudget> = {
        timeoutMilliseconds: requestedBudget.timeoutMilliseconds ?? 60_000,
        maxMemoryBytes: requestedBudget.maxMemoryBytes ?? 2 * 1024 ** 3,
        maxPages: requestedBudget.maxPages ?? 1_000,
      };
      if (
        !Number.isSafeInteger(budget.timeoutMilliseconds) || budget.timeoutMilliseconds < 1 || budget.timeoutMilliseconds > 300_000
        || !Number.isSafeInteger(budget.maxMemoryBytes) || budget.maxMemoryBytes < 64 * 1024 ** 2 || budget.maxMemoryBytes > 4 * 1024 ** 3
        || !Number.isSafeInteger(budget.maxPages) || budget.maxPages < 1 || budget.maxPages > 10_000
      ) throw new IngestionError("invalid_recovery_budget");
      const idGenerator = dependencies.createId ?? createUuidV7;
      const attemptId = idGenerator();
      let observedToolVersion = "unknown";

      const workDir = await mkdtemp(join(tmpdir(), "pdf-recovery-"));
      try {
        const inputPdfPath = join(workDir, "input.pdf");
        const outputDir = join(workDir, "output");
        await mkdir(outputDir, { recursive: true });
        const outputPath = join(workDir, "output.json");
        const usagePath = join(workDir, "usage.json");

        const stream = await dependencies.payloadStore.read(request.quarantineKey);
        await pipeline(Readable.from(stream), createWriteStream(inputPdfPath));

        const runner = dependencies.pdfSandbox.recoverPdf;
        let recoveryResult: PdfRecoveryResult;
        try {
          recoveryResult = await runner({
            tool,
            inputPath: inputPdfPath,
            outputDir,
            outputPath,
            usagePath,
            timeoutMilliseconds: budget.timeoutMilliseconds,
            maxMemoryBytes: budget.maxMemoryBytes,
            maxPages: budget.maxPages,
          });
          observedToolVersion = recoveryResult.toolVersion;
        } catch (runnerErr) {
          recoveryResult = {
            tool,
            toolVersion: "unknown",
            outcome: "RecoveryFailed",
            redactedEvidence: {
              error: runnerErr instanceof Error ? runnerErr.message : "recovery_sandbox_failed",
            },
          };
        }

        if (recoveryResult.outcome === "FullRecovery" && recoveryResult.fullPdfPath) {
          const fullBytes = await readFile(recoveryResult.fullPdfPath);
          const fullSha256 = createHash("sha256").update(fullBytes).digest("hex");
          const artifactId = idGenerator();
          const contentDescriptorId = idGenerator();
          const storageKey = `objects/sha256/${fullSha256.slice(0, 2)}/${fullSha256}`;

          await dependencies.payloadStore.write(storageKey, (async function* () {
            yield fullBytes;
          })());

          const attemptRecord: RecoveryAttemptRecord = {
            id: attemptId,
            ingestionRequestId: request.id,
            tool,
            toolVersion: recoveryResult.toolVersion,
            budget,
            outcome: "FullRecovery",
            redactedEvidence: recoveryResult.redactedEvidence,
            recoveredArtifactId: artifactId,
            createdAt: dependencies.clock(),
          };
          await dependencies.artifacts.commitFullPdfRecovery({
            request: { ...request, status: "Quarantined" },
            artifactId,
            contentDescriptorId,
            storageKey,
            mediaType: "application/pdf",
            sizeBytes: fullBytes.byteLength,
            sha256: fullSha256,
            attempt: attemptRecord,
          });
          return viewRecoveryAttempt(attemptRecord);
        } else if (recoveryResult.outcome === "PartialRecovery") {
          const recoveredPages = (recoveryResult.recoveredPages ?? []).slice().sort((a, b) => a.pageIndex - b.pageIndex);
          const recoveredPageRecords: Array<{ pageIndex: number; pageLabel: string; artifactId: string }> = [];
          const pageArtifacts: Array<{
            artifactId: string;
            contentDescriptorId: string;
            storageKey: string;
            mediaType: string;
            sizeBytes: number;
            sha256: string;
          }> = [];

          for (const page of recoveredPages) {
            const pageBytes = await readFile(page.path);
            const pageSha256 = createHash("sha256").update(pageBytes).digest("hex");
            const pageArtifactId = idGenerator();
            const pageContentDescId = idGenerator();
            const pageStorageKey = `objects/sha256/${pageSha256.slice(0, 2)}/${pageSha256}`;

            await dependencies.payloadStore.write(pageStorageKey, (async function* () {
              yield pageBytes;
            })());

            pageArtifacts.push({
              artifactId: pageArtifactId,
              contentDescriptorId: pageContentDescId,
              storageKey: pageStorageKey,
              mediaType: "application/pdf",
              sizeBytes: pageBytes.byteLength,
              sha256: pageSha256,
            });

            recoveredPageRecords.push({
              pageIndex: page.pageIndex,
              pageLabel: page.pageLabel,
              artifactId: pageArtifactId,
            });
          }

          const reportId = idGenerator();
          const reportRecord: PartialRecoveryReportRecord = {
            id: reportId,
            recoveryAttemptId: attemptId,
            ingestionRequestId: request.id,
            recoveredPages: recoveredPageRecords,
            missingPages: (recoveryResult.missingPages ?? []).map((p) => ({
              pageIndex: p.pageIndex,
              pageLabel: p.pageLabel,
              reason: p.reason,
            })),
            ...(recoveryResult.totalPages !== undefined ? { totalPages: recoveryResult.totalPages } : {}),
            createdAt: dependencies.clock(),
          };
          const bundleArtifactId = idGenerator();
          const bundleContentDescId = idGenerator();
          const bundlePayload = Buffer.from(
            JSON.stringify({
              schemaVersion: "recovered-page-bundle-v1",
              ingestionRequestId: request.id,
              recoveryAttemptId: attemptId,
              partialRecoveryReportId: reportId,
              totalPages: recoveryResult.totalPages,
              pages: recoveredPageRecords,
            }, null, 2),
            "utf8",
          );
          const bundleSha256 = createHash("sha256").update(bundlePayload).digest("hex");
          const bundleStorageKey = `objects/sha256/${bundleSha256.slice(0, 2)}/${bundleSha256}`;

          await dependencies.payloadStore.write(bundleStorageKey, (async function* () {
            yield bundlePayload;
          })());

          const attemptRecord: RecoveryAttemptRecord = {
            id: attemptId,
            ingestionRequestId: request.id,
            tool,
            toolVersion: recoveryResult.toolVersion,
            budget,
            outcome: "PartialRecovery",
            redactedEvidence: recoveryResult.redactedEvidence,
            recoveredBundleId: bundleArtifactId,
            partialRecoveryReportId: reportId,
            createdAt: dependencies.clock(),
          };
          await dependencies.artifacts.commitPartialPdfRecovery({
            request: { ...request, status: "Quarantined" },
            pages: pageArtifacts,
            bundle: {
              artifactId: bundleArtifactId,
              contentDescriptorId: bundleContentDescId,
              storageKey: bundleStorageKey,
              mediaType: "application/vnd.personal-platform.recovered-page-bundle+json",
              sizeBytes: bundlePayload.byteLength,
              sha256: bundleSha256,
              members: recoveredPageRecords.map((p, idx) => ({
                memberArtifactId: p.artifactId,
                position: idx + 1,
                kind: "page",
                metadata: { pageIndex: p.pageIndex, pageLabel: p.pageLabel },
              })),
            },
            report: reportRecord,
            attempt: attemptRecord,
          });
          return viewRecoveryAttempt(attemptRecord);
        } else {
          const attemptRecord: RecoveryAttemptRecord = {
            id: attemptId,
            ingestionRequestId: request.id,
            tool,
            toolVersion: recoveryResult.toolVersion,
            budget,
            outcome: recoveryResult.outcome,
            redactedEvidence: recoveryResult.redactedEvidence,
            createdAt: dependencies.clock(),
          };
          const saved = await dependencies.repository.recordRecoveryAttempt(attemptRecord);
          return viewRecoveryAttempt(saved);
        }
      } catch {
        const failedAttempt: RecoveryAttemptRecord = {
          id: attemptId,
          ingestionRequestId: request.id,
          tool,
          toolVersion: observedToolVersion,
          budget,
          outcome: "RecoveryFailed",
          redactedEvidence: { error: "recovery_persistence_failed" },
          createdAt: dependencies.clock(),
        };
        const saved = await dependencies.repository.recordRecoveryAttempt(failedAttempt);
        return viewRecoveryAttempt(saved);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async getRecoveryAttemptsPage(input: { ingestionRequestId: string; clientIdentityId: string }, window: ListWindow) {
      await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
      if (!dependencies.repository.findRecoveryAttemptsPage) throw new Error("recovery_pagination_unavailable");
      return mapListWindow(await dependencies.repository.findRecoveryAttemptsPage(input.ingestionRequestId, window), viewRecoveryAttempt);
    },

    async getRecoveryAttempts(input: {
      ingestionRequestId: string;
      clientIdentityId: string;
    }): Promise<RecoveryAttemptView[]> {
      await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
      const attempts = await dependencies.repository.findRecoveryAttempts(input.ingestionRequestId);
      return attempts.map(viewRecoveryAttempt);
    },

    async getRecoveryAttempt(input: {
      ingestionRequestId: string;
      recoveryAttemptId: string;
      clientIdentityId: string;
    }): Promise<RecoveryAttemptView> {
      await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
      const attempt = await dependencies.repository.findRecoveryAttempt(input.recoveryAttemptId);
      if (!attempt || attempt.ingestionRequestId !== input.ingestionRequestId) {
        throw new IngestionError("not_found");
      }
      return viewRecoveryAttempt(attempt);
    },

    async getPartialRecoveryReport(input: {
      ingestionRequestId: string;
      clientIdentityId: string;
    }): Promise<PartialRecoveryReportView> {
      await ownedRequest(input.ingestionRequestId, input.clientIdentityId);
      const report = await dependencies.repository.findPartialRecoveryReport(input.ingestionRequestId);
      if (!report) {
        throw new IngestionError("partial_recovery_report_not_found");
      }
      return viewPartialRecoveryReport(report);
    },
  };
}
