import type { ArtifactRetention, PinArtifactInput } from "./retention.js";
import { createHash } from "node:crypto";
import { digestSecret } from "../shared/identity.js";
import type {
  IngestionRequestRecord,
  PartialRecoveryReportRecord,
  RecoveryAttemptRecord,
} from "../ingestion/service.js";
import type { PlatformAction } from "../security/access.js";

export interface ContentDescriptor {
  id: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}

/** Plain text only. Never interpret these values as HTML or Markdown. */
export interface ArtifactDisplay {
  displayName: string;
  tags: string[];
  notes: string;
  classifications: string[];
}

export interface ArtifactDisplayRecord extends ArtifactDispositionRecord {
  display: ArtifactDisplay;
}

export function validateArtifactDisplay(value: unknown): ArtifactDisplay {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ArtifactError("invalid_artifact_display");
  const v = value as Record<string, unknown>;
  const text = (s: unknown, max: number): s is string => typeof s === "string"
    && s.length <= max && Buffer.from(s, "utf8").toString("utf8") === s && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s);
  const labels = (a: unknown): a is string[] => Array.isArray(a) && a.length <= 32
    && a.every(s => text(s, 64) && s.trim().length > 0) && new Set(a).size === a.length;
  if (Object.keys(v).sort().join(",") !== "classifications,displayName,notes,tags"
    || !text(v.displayName, 200) || !text(v.notes, 8000) || !labels(v.tags) || !labels(v.classifications)) {
    throw new ArtifactError("invalid_artifact_display");
  }
  return { displayName: v.displayName, tags: [...v.tags], notes: v.notes, classifications: [...v.classifications] };
}

export interface ArtifactReceipt {
  schemaVersion: "artifact-v1";
  id: string;
  resourceVersion: number;
  allowedActions: ("CreateDownloadGrant" | "RequestArtifactDeletion" | "RestoreArtifact" | "PurgeArtifactNow" | "UpdateArtifactDisplay" | "PinArtifact" | "UnpinArtifact")[];
  disposition: ArtifactDisposition;
  contentDescriptor: ContentDescriptor;
  provenance: { ingestionRequestId: string };
}

export interface AvailableArtifact {
  id: string;
  storageKey: string;
  mediaType: string;
  sizeBytes: number;
  /** The Content Descriptor's own digest, so callers can bind a record to verified bytes. */
  sha256: string;
}

/** Values exchanged with Execution; the transaction is bound only by infrastructure. */
export interface ExecutionArtifactInput extends AvailableArtifact {
  bundleMemberCount: number;
  availableBundleMemberCount: number;
}

export interface OperationArtifactOutput {
  artifactId: string;
  contentDescriptorId: string;
  storageKey: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  outputPort: string;
}

export interface ExecutionArtifactAccess {
  findInput(artifactId: string): Promise<ExecutionArtifactInput | null>;
  findBundlePayloads(artifactId: string): Promise<Array<{ storageKey: string; sizeBytes: number; sha256?: string }>>;
  findOutputStorageKeys(operationRunId: string, outputs: object): Promise<string[] | null>;
  hasOperationProvenance(operationRunId: string): Promise<boolean>;
  adoptOperationOutputs(input: {
    operationRunId: string;
    inputArtifactId: string;
    outputs: OperationArtifactOutput[];
    documentImages?: {
      documentArtifactId: string;
      references: Array<{ elementId: string; artifactId: string; contentDescriptor: ContentDescriptor }>;
    };
    createdAt: Date;
  }): Promise<void>;
}

export interface DownloadGrantRecord {
  id: string;
  artifactId: string;
  clientIdentityId: string;
  representation: "original";
  tokenDigest: string;
  maximumUses: number;
  maximumBytes: number;
  expiresAt: Date;
  createdAt: Date;
}

export interface ConsumableDownload {
  artifactId: string;
  representation: "original";
  storageKey: string;
  mediaType: string;
  sizeBytes: number;
  maximumBytes: number;
}

export type ArtifactDisposition = "Available" | "Deletion Requested" | "Deleted";

export interface QuarantinedArtifactRecord {
  artifactId: string;
  sha256: string;
  storageKey: string;
  reason: "missing_payload_file" | "payload_checksum_mismatch" | "unreadable_payload" | "manifest_payload_corrupted";
  repairPath: string;
  quarantinedAt: Date;
  repairedAt?: Date | null | undefined;
  mediaType?: string | undefined;
  sizeBytes?: number | undefined;
}

export interface ArtifactDispositionRecord {
  id: string;
  resourceVersion: number;
  disposition: ArtifactDisposition;
  deletionRequestedAt?: Date;
  purgeEligibleAt?: Date;
}

export type ArtifactMutationResult =
  | { outcome: "updated" | "unchanged"; artifact: ArtifactDispositionRecord }
  | { outcome: "version_conflict"; current: ArtifactDispositionRecord }
  | { outcome: "not_found" | "invalid_state" | "restore_window_expired" };

export type ArtifactPurgeResult =
  | { outcome: "updated" | "unchanged"; artifact: ArtifactDispositionRecord; payloadPurged: boolean }
  | { outcome: "version_conflict"; current: ArtifactDispositionRecord }
  | { outcome: "not_found" | "invalid_state" | "not_yet_eligible" };

export interface CollectionArtifactWriter {
  recordCollectionProvenance(input: {
    artifactId: string;
    collectionId: string;
    documentRevisionId: string;
    artifactKind: "ChunkSet" | "EmbeddingSet";
    createdAt: Date;
  }): Promise<void>;

  saveCollectionArtifact(input: {
    artifactId: string;
    contentDescriptorId: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    storageKey: string;
    collectionId: string;
    documentRevisionId: string;
    artifactKind: "ChunkSet" | "EmbeddingSet";
    createdAt: Date;
  }): Promise<void>;
}

export interface ArtifactRepository {
  findRetention?(artifactId: string): Promise<ArtifactRetention | null>;
  setPin?(input: PinArtifactInput): Promise<{ id: string; resourceVersion: number; pinned: boolean }>;
  preview?(now: Date, limit: number): Promise<Array<{ id: string; disposition: string; reason: string | null; eligible: boolean }>>;
  reconcile?(now: Date, limit: number): Promise<Array<{ id: string; transition: string }>>;
  acceptIngestion(input: {
    request: IngestionRequestRecord;
    artifactId: string;
    contentDescriptorId: string;
    storageKey: string;
  }): Promise<IngestionRequestRecord>;
  findAvailableArtifact(id: string): Promise<AvailableArtifact | null>;
  findArtifactDisposition(id: string): Promise<ArtifactDispositionRecord | null>;
  findArtifactDisplay(id: string): Promise<ArtifactDisplayRecord | null>;
  updateArtifactDisplay(input: {
    artifactId: string; clientIdentityId: string; idempotencyKey: string;
    expectedVersion: number; display: ArtifactDisplay; updatedAt: Date;
  }): Promise<ArtifactDisplayRecord>;
  quarantineArtifact?(input: {
    artifactId: string;
    sha256: string;
    storageKey: string;
    reason: "missing_payload_file" | "payload_checksum_mismatch" | "unreadable_payload" | "manifest_payload_corrupted";
    repairPath: string;
    quarantinedAt: Date;
  }): Promise<void>;
  findQuarantinedArtifact?(artifactId: string): Promise<QuarantinedArtifactRecord | null>;
  listQuarantinedArtifacts?(limit?: number): Promise<QuarantinedArtifactRecord[]>;
  resolveQuarantinedArtifactRepair?(artifactId: string, repairedAt: Date): Promise<boolean>;
  repairQuarantinedArtifact?(input: {
    artifactId: string; expectedVersion: number; sha256: string; sizeBytes: number;
    repairedAt: Date; writePayload: (storageKey: string) => Promise<void>;
  }): Promise<ArtifactMutationResult>;
  createDownloadGrant(grant: DownloadGrantRecord): Promise<DownloadGrantRecord | null>;
  consumeDownloadGrant(input: {
    id: string;
    clientIdentityId: string;
    tokenDigest: string;
    now: Date;
    requestedBytes?: number;
    rangeStart?: number;
    rangeEndInclusive?: number;
  }): Promise<ConsumableDownload | null>;
  requestDeletion(input: {
    artifactId: string;
    clientIdentityId: string;
    idempotencyKey: string;
    expectedVersion: number;
    reason: string;
    requestedAt: Date;
    purgeEligibleAt: Date;
  }): Promise<ArtifactMutationResult>;
  restoreArtifact(input: {
    artifactId: string;
    clientIdentityId: string;
    idempotencyKey: string;
    expectedVersion: number;
    reason: string;
    restoredAt: Date;
  }): Promise<ArtifactMutationResult>;
  purgeArtifact(input: {
    artifactId: string;
    clientIdentityId?: string;
    expectedVersion?: number;
    reason: string;
    purgedAt: Date;
    allowBeforeEligibleAt: boolean;
    deletePayload: (storageKey: string) => Promise<void>;
  }): Promise<ArtifactPurgeResult>;
  commitFullPdfRecovery(input: {
    request: IngestionRequestRecord;
    artifactId: string;
    contentDescriptorId: string;
    storageKey: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    attempt: RecoveryAttemptRecord;
  }): Promise<IngestionRequestRecord>;
  commitPartialPdfRecovery(input: {
    request: IngestionRequestRecord;
    pages: Array<{
      artifactId: string;
      contentDescriptorId: string;
      storageKey: string;
      mediaType: string;
      sizeBytes: number;
      sha256: string;
    }>;
    bundle: {
      artifactId: string;
      contentDescriptorId: string;
      storageKey: string;
      mediaType: string;
      sizeBytes: number;
      sha256: string;
      members: Array<{ memberArtifactId: string; position: number; kind: string; metadata?: Record<string, unknown> }>;
    };
    report: PartialRecoveryReportRecord;
    attempt: RecoveryAttemptRecord;
  }): Promise<void>;
  findDueDeletionIds(now: Date, limit: number): Promise<string[]>;
  findBundleMembers(bundleArtifactId: string): Promise<Array<{
    memberArtifactId: string;
    position: number;
    kind: string;
    metadata?: Record<string, unknown>;
  }>>;
  createArtifactBundle(input: {
    artifactId: string;
    contentDescriptorId: string;
    mediaType: string;
    storageKey: string;
    sizeBytes: number;
    sha256: string;
    members: Array<{ memberArtifactId: string; position: number; kind?: string; metadata?: Record<string, unknown> }>;
    now: Date;
  }): Promise<AvailableArtifact>;
}

export interface AcceptedPayloadStore {
  read(key: string, start: number, endInclusive: number): Promise<AsyncIterable<Uint8Array>>;
  delete(key: string): Promise<void>;
  write(key: string, content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void>;
}

export class ArtifactError extends Error {
  constructor(readonly code:
    | "artifact_not_available"
    | "artifact_quarantined"
    | "payload_integrity_mismatch"
    | "invalid_download_grant"
    | "invalid_range"
    | "invalid_deletion_reason"
    | "invalid_artifact_display"
    | "idempotency_key_conflict"
    | "invalid_artifact_state"
    | "version_conflict"
    | "restore_window_expired"
    | "purge_not_yet_eligible",
    readonly current?: ReturnType<typeof dispositionView>) {
    super(code);
  }
}

function dispositionView(record: ArtifactDispositionRecord, availableActions?: readonly PlatformAction[]) {
  const candidates: PlatformAction[] = record.disposition === "Available"
    ? ["CreateDownloadGrant", "RequestArtifactDeletion", "UpdateArtifactDisplay"]
    : record.disposition === "Deletion Requested"
      ? ["RestoreArtifact", "PurgeArtifactNow"]
      : [];
  return {
    schemaVersion: "artifact-v1" as const,
    id: record.id,
    resourceVersion: record.resourceVersion,
    allowedActions: [...candidates, ...(record.disposition !== "Deleted" ? ["PinArtifact", "UnpinArtifact"] as const : [])].filter((action) => availableActions?.includes(action) ?? true),
    disposition: record.disposition,
    ...(record.deletionRequestedAt
      ? { deletionRequestedAt: record.deletionRequestedAt.toISOString() }
      : {}),
    ...(record.purgeEligibleAt ? { purgeEligibleAt: record.purgeEligibleAt.toISOString() } : {}),
  };
}

function validateDeletionReason(reason: string): string {
  const normalized = reason.trim();
  if (normalized.length < 1 || normalized.length > 500) {
    throw new ArtifactError("invalid_deletion_reason");
  }
  return normalized;
}

function artifactMutation(result: ArtifactMutationResult, availableActions?: readonly PlatformAction[]): ArtifactDispositionRecord {
  if (!("artifact" in result)) {
    if (result.outcome === "not_found") throw new ArtifactError("artifact_not_available");
    if (result.outcome === "restore_window_expired") throw new ArtifactError("restore_window_expired");
    if (result.outcome === "version_conflict") {
      throw new ArtifactError("version_conflict", dispositionView(result.current, availableActions));
    }
    throw new ArtifactError("invalid_artifact_state");
  }
  return result.artifact;
}

export function createArtifactService(dependencies: {
  repository: ArtifactRepository;
  payloadStore: AcceptedPayloadStore;
  clock: () => Date;
  createId: () => string;
  createToken: (grantId: string) => string;
  grantLifetimeMilliseconds?: number;
  deletionGracePeriodMilliseconds?: number;
}) {
  const grantLifetimeMilliseconds = dependencies.grantLifetimeMilliseconds ?? 60_000;
  const deletionGracePeriodMilliseconds = dependencies.deletionGracePeriodMilliseconds
    ?? 7 * 24 * 60 * 60 * 1_000;

  async function purgeArtifact(input: {
    artifactId: string;
    clientIdentityId?: string;
    reason: string;
    mode: "Immediate" | "Eligible";
    expectedVersion?: number;
    availableActions?: readonly PlatformAction[];
  }) {
    const { mode, ...request } = input;
    const result = await dependencies.repository.purgeArtifact({
      ...request,
      allowBeforeEligibleAt: mode === "Immediate",
      reason: validateDeletionReason(input.reason),
      purgedAt: dependencies.clock(),
      deletePayload: (storageKey) => dependencies.payloadStore.delete(storageKey),
    });
    if (!("artifact" in result)) {
      if (result.outcome === "not_found") throw new ArtifactError("artifact_not_available");
      if (result.outcome === "not_yet_eligible") throw new ArtifactError("purge_not_yet_eligible");
      if (result.outcome === "version_conflict") {
        throw new ArtifactError("version_conflict", dispositionView(result.current, input.availableActions));
      }
      throw new ArtifactError("invalid_artifact_state");
    }
    return {
      ...dispositionView(result.artifact, input.availableActions),
      payloadPurged: result.payloadPurged,
    };
  }

  return {
    async setPin(input: Omit<PinArtifactInput, "now">) {
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || !input.idempotencyKey
        || input.idempotencyKey.length>200 || typeof input.pinned !== "boolean") throw new ArtifactError("invalid_range");
      if (!dependencies.repository.setPin) throw new ArtifactError("invalid_artifact_state");
      return dependencies.repository.setPin({...input,now:dependencies.clock()});
    },
    async previewRetention(limit = 100) {
      if (!dependencies.repository.preview) throw new ArtifactError("invalid_artifact_state");
      return dependencies.repository.preview(dependencies.clock(),limit);
    },
    async reconcileRetention(limit = 100) {
      if (!dependencies.repository.reconcile) throw new ArtifactError("invalid_artifact_state");
      return dependencies.repository.reconcile(dependencies.clock(),limit);
    },
    reissueDownloadGrantToken(grantId: string) {
      return dependencies.createToken(grantId);
    },

    async acceptIngestion(input: {
      request: IngestionRequestRecord;
      storageKey: string;
    }) {
      return dependencies.repository.acceptIngestion({
        ...input,
        artifactId: dependencies.createId(),
        contentDescriptorId: dependencies.createId(),
      });
    },

    async createDownloadGrant(input: {
      id: string;
      artifactId: string;
      clientIdentityId: string;
      representation: "original";
      maximumBytes: number;
    }) {
      if (!Number.isSafeInteger(input.maximumBytes) || input.maximumBytes < 1) {
        throw new ArtifactError("invalid_range");
      }
      const quarantine = await dependencies.repository.findQuarantinedArtifact?.(input.artifactId);
      if (quarantine && !quarantine.repairedAt) {
        throw new ArtifactError("artifact_quarantined");
      }
      const now = dependencies.clock();
      const token = dependencies.createToken(input.id);
      const grant = await dependencies.repository.createDownloadGrant({
        id: input.id,
        artifactId: input.artifactId,
        clientIdentityId: input.clientIdentityId,
        representation: input.representation,
        tokenDigest: digestSecret(token),
        maximumUses: 1,
        maximumBytes: input.maximumBytes,
        expiresAt: new Date(now.getTime() + grantLifetimeMilliseconds),
        createdAt: now,
      });
      if (!grant) throw new ArtifactError("artifact_not_available");
      return {
        id: grant.id,
        token,
        artifactId: grant.artifactId,
        representation: grant.representation,
        expiresAt: grant.expiresAt.toISOString(),
        maximumUses: grant.maximumUses,
        maximumBytes: grant.maximumBytes,
      };
    },

    async download(input: {
      id: string;
      token: string;
      clientIdentityId: string;
      range?: { start: number; endInclusive: number };
    }) {
      if (
        input.range
        && (!Number.isSafeInteger(input.range.start)
          || !Number.isSafeInteger(input.range.endInclusive)
          || input.range.start < 0
          || input.range.endInclusive < input.range.start)
      ) throw new ArtifactError("invalid_range");

      const requestedBytes = input.range
        ? input.range.endInclusive - input.range.start + 1
        : undefined;
      const granted = await dependencies.repository.consumeDownloadGrant({
        id: input.id,
        clientIdentityId: input.clientIdentityId,
        tokenDigest: digestSecret(input.token),
        now: dependencies.clock(),
        ...(requestedBytes === undefined ? {} : { requestedBytes }),
        ...(input.range === undefined ? {} : {
          rangeStart: input.range.start,
          rangeEndInclusive: input.range.endInclusive,
        }),
      });
      if (!granted) throw new ArtifactError("invalid_download_grant");

      const start = input.range?.start ?? 0;
      const endInclusive = input.range?.endInclusive ?? granted.sizeBytes - 1;
      if (start >= granted.sizeBytes || endInclusive >= granted.sizeBytes) {
        throw new ArtifactError("invalid_range");
      }
      let content: AsyncIterable<Uint8Array>;
      try {
        content = await dependencies.payloadStore.read(granted.storageKey, start, endInclusive);
      } catch {
        throw new ArtifactError("artifact_not_available");
      }
      return {
        statusCode: input.range ? 206 as const : 200 as const,
        mediaType: granted.mediaType,
        sizeBytes: endInclusive - start + 1,
        contentRange: input.range ? `bytes ${start}-${endInclusive}/${granted.sizeBytes}` : undefined,
        content,
      };
    },

    async requestDeletion(input: {
      artifactId: string;
      clientIdentityId: string;
      idempotencyKey: string;
      expectedVersion: number;
      reason: string;
      availableActions?: readonly PlatformAction[];
    }) {
      const requestedAt = dependencies.clock();
      const artifact = artifactMutation(await dependencies.repository.requestDeletion({
        ...input,
        reason: validateDeletionReason(input.reason),
        requestedAt,
        purgeEligibleAt: new Date(requestedAt.getTime() + deletionGracePeriodMilliseconds),
      }), input.availableActions);
      return dispositionView(artifact, input.availableActions);
    },

    async restore(input: {
      artifactId: string;
      clientIdentityId: string;
      idempotencyKey: string;
      expectedVersion: number;
      reason: string;
      availableActions?: readonly PlatformAction[];
    }) {
      const artifact = artifactMutation(await dependencies.repository.restoreArtifact({
        ...input,
        reason: validateDeletionReason(input.reason),
        restoredAt: dependencies.clock(),
      }), input.availableActions);
      return dispositionView(artifact, input.availableActions);
    },

    async purgeNow(input: {
      artifactId: string;
      clientIdentityId: string;
      expectedVersion: number;
      reason: string;
      availableActions?: readonly PlatformAction[];
    }) {
      return purgeArtifact({ ...input, mode: "Immediate" });
    },

    async getDisplay(artifactId: string, availableActions?: readonly PlatformAction[]) {
      const record = await dependencies.repository.findArtifactDisplay(artifactId);
      if (!record) throw new ArtifactError("artifact_not_available");
      return { ...dispositionView(record, availableActions), display: record.display };
    },

    async updateDisplay(input: {
      artifactId: string; clientIdentityId: string; idempotencyKey: string;
      expectedVersion: number; display: ArtifactDisplay; availableActions?: readonly PlatformAction[];
    }) {
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
        || !input.idempotencyKey || input.idempotencyKey.length > 200) throw new ArtifactError("invalid_artifact_display");
      const record = await dependencies.repository.updateArtifactDisplay({
        ...input, display: validateArtifactDisplay(input.display), updatedAt: dependencies.clock(),
      });
      return { ...dispositionView(record, input.availableActions), display: record.display };
    },

    async getDisposition(artifactId: string) {
      return dependencies.repository.findArtifactDisposition(artifactId);
    },

    async repairQuarantined(input: { artifactId: string; payload: Buffer; expectedVersion: number; availableActions?: readonly PlatformAction[] }) {
      const artifact = await dependencies.repository.findArtifactDisposition(input.artifactId);
      if (!artifact || artifact.disposition !== "Available") throw new ArtifactError("artifact_not_available");
      if (artifact.resourceVersion !== input.expectedVersion) throw new ArtifactError("version_conflict", dispositionView(artifact, input.availableActions));
      const quarantine = await dependencies.repository.findQuarantinedArtifact?.(input.artifactId);
      if (!quarantine || quarantine.repairedAt) throw new ArtifactError("invalid_artifact_state");
      if (input.payload.length !== quarantine.sizeBytes || createHash("sha256").update(input.payload).digest("hex") !== quarantine.sha256) {
        throw new ArtifactError("payload_integrity_mismatch");
      }
      if (!dependencies.repository.repairQuarantinedArtifact) throw new ArtifactError("invalid_artifact_state");
      artifactMutation(await dependencies.repository.repairQuarantinedArtifact({
        artifactId: input.artifactId, expectedVersion: input.expectedVersion,
        sha256: quarantine.sha256, sizeBytes: input.payload.length, repairedAt: dependencies.clock(),
        writePayload: (key) => dependencies.payloadStore.write(key, [input.payload]),
      }), input.availableActions);
      return this.get(input.artifactId, input.availableActions);
    },

    async getAvailable(artifactId: string) {
      const quarantine = await dependencies.repository.findQuarantinedArtifact?.(artifactId);
      if (quarantine && !quarantine.repairedAt) {
        throw new ArtifactError("artifact_quarantined");
      }
      const artifact = await dependencies.repository.findAvailableArtifact(artifactId);
      if (!artifact) throw new ArtifactError("artifact_not_available");
      return artifact;
    },

    async getBundleMembers(bundleArtifactId: string) {
      return dependencies.repository.findBundleMembers(bundleArtifactId);
    },

    async createBundle(input: {
      bundleArtifactId?: string;
      mediaType?: string;
      members: Array<{ memberArtifactId: string; position: number; kind?: string; metadata?: Record<string, unknown> }>;
    }) {
      const artifactId = input.bundleArtifactId ?? dependencies.createId();
      const contentDescriptorId = dependencies.createId();
      const mediaType = input.mediaType ?? "application/vnd.personal-platform.artifact-bundle+json";
      const now = dependencies.clock();
      const manifest = JSON.stringify({
        schemaVersion: "artifact-bundle-v1",
        bundleArtifactId: artifactId,
        members: input.members,
        createdAt: now.toISOString(),
      });
      const payload = Buffer.from(manifest, "utf-8");
      const sha256 = createHash("sha256").update(payload).digest("hex");
      const storageKey = `accepted/bundles/${artifactId}/${sha256}.json`;
      await dependencies.payloadStore.write(storageKey, [payload]);
      return dependencies.repository.createArtifactBundle({
        artifactId,
        contentDescriptorId,
        mediaType,
        storageKey,
        sizeBytes: payload.byteLength,
        sha256,
        members: input.members,
        now,
      });
    },

    async get(artifactId: string, availableActions?: readonly PlatformAction[]) {
      const artifact = await dependencies.repository.findArtifactDisposition(artifactId);
      if (!artifact) throw new ArtifactError("artifact_not_available");
      const quarantine = await dependencies.repository.findQuarantinedArtifact?.(artifactId);
      const isQuarantined = Boolean(quarantine && !quarantine.repairedAt);
      const content = (artifact.disposition === "Available" && !isQuarantined)
        ? await dependencies.repository.findAvailableArtifact(artifactId)
        : null;
      const baseView = { ...dispositionView(artifact, availableActions),
        ...(dependencies.repository.findRetention ? { retention: await dependencies.repository.findRetention(artifactId) } : {}),
      };
      if (isQuarantined) {
        baseView.allowedActions = baseView.allowedActions.filter(action => action !== "CreateDownloadGrant");
        if (artifact.disposition === "Available" && availableActions?.includes("RepairArtifact")) baseView.allowedActions.push("RepairArtifact");
        return {
          ...baseView,
          quarantined: true,
          quarantineReason: quarantine!.reason,
          repairPath: quarantine!.repairPath,
          ...(quarantine!.mediaType ? {
            contentDescriptor: {
              mediaType: quarantine!.mediaType,
              sizeBytes: quarantine!.sizeBytes ?? 0,
              sha256: quarantine!.sha256,
            },
          } : (content ? {
            contentDescriptor: {
              mediaType: content.mediaType,
              sizeBytes: content.sizeBytes,
              sha256: content.sha256,
            },
          } : {})),
        };
      }
      return {
        ...baseView,
        ...(content ? { contentDescriptor: {
          mediaType: content.mediaType,
          sizeBytes: content.sizeBytes,
          sha256: content.sha256,
        } } : {}),
      };
    },

    async purgeDue(input: { limit?: number } = {}) {
      const now = dependencies.clock();
      const limit = input.limit ?? 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
        throw new ArtifactError("invalid_range");
      }
      const ids = await dependencies.repository.findDueDeletionIds(now, limit);
      const results = [];
      let firstError: unknown;
      for (const artifactId of ids) {
        try {
          results.push(await purgeArtifact({
            artifactId,
            reason: "Deletion grace period elapsed",
            mode: "Eligible",
          }));
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError) throw firstError;
      return results;
    },

    async commitFullPdfRecovery(input: Parameters<ArtifactRepository["commitFullPdfRecovery"]>[0]) {
      return dependencies.repository.commitFullPdfRecovery(input);
    },

    async commitPartialPdfRecovery(input: Parameters<ArtifactRepository["commitPartialPdfRecovery"]>[0]) {
      return dependencies.repository.commitPartialPdfRecovery(input);
    },

  };
}

export type ArtifactReadModel = Awaited<ReturnType<ReturnType<typeof createArtifactService>["get"]>>;
