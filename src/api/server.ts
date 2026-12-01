import { PaginationError, type PageRequest } from "../shared/list-pagination.js";
import { cloudTranscribeModels, defaultCloudTranscribeModel } from "../execution/cloud-transcribe-models.js";
import { measureApiSearch } from "../retrieval/process-measurement.js";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  createRequestContext,
  IdempotencyKeyConflictError,
  RejectedCommandError,
  type PlatformInterface,
} from "../control-plane/platform-interface.js";
import type { PlatformStatusQuery } from "../control-plane/status.js";
import { AccessDeniedError } from "../security/access.js";
import { ArtifactError, validateArtifactDisplay } from "../artifacts/service.js";
import { IngestionError, IngestionFetchError } from "../ingestion/service.js";
import { createUuidV7 } from "../shared/identity.js";
import { ExecutionError } from "../execution/service.js";
import { ProviderError } from "../providers/service.js";
import type { DocumentIrCorrection, TextDirection } from "../documents/document-ir.js";
import { WorkflowError } from "../workflows/service.js";
import { WorkflowValidationError } from "../workflows/workflow.js";
import { RetrievalError } from "../retrieval/service.js";
import { EmbeddingSpaceMismatchError } from "../retrieval/embedding-space.js";
import { LexicalSpaceMismatchError } from "../retrieval/lexical-space.js";
import { ExperimentError } from "../experiments/service.js";
import { ExperimentValidationError } from "../experiments/manifest.js";
import { CorpusError } from "../experiments/corpus.js";
import { EasyModeError } from "../security/easy-mode.js";
import { BackupError } from "../backup/service.js";
import { RestoreError } from "../backup/restore-service.js";
import type { createRagHttp } from "../rag/http.js";

export interface ApiDependencies {
  platform: PlatformInterface;
  queryHealth: PlatformStatusQuery;
  rag?: ReturnType<typeof createRagHttp>;
}

function listPageRequest(url: URL): PageRequest {
  if (url.searchParams.has("order") || url.searchParams.getAll("status").length > 1
    || url.searchParams.getAll("limit").length > 1 || url.searchParams.getAll("cursor").length > 1) throw new PaginationError();
  const value = url.searchParams.get("limit");
  if (value !== null && !/^[1-9][0-9]*$/.test(value)) throw new PaginationError();
  const limit = value === null ? undefined : Number(value);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit > 100)) throw new PaginationError();
  return { limit, cursor: url.searchParams.get("cursor") ?? undefined };
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body));
}

function requestContext(headers: IncomingMessage["headers"]) {
  const chain = headers["x-cause-chain"];
  if (chain !== undefined) {
    if (typeof chain !== "string" || chain.length > 2048) throw new Error("invalid_cause_chain");
    const parsed: unknown = JSON.parse(chain);
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 32
      || !parsed.every((id) => isUuid(id)) || parsed.at(-1) !== headers["x-cause-id"]) {
      throw new Error("invalid_cause_chain");
    }
    return { causeChain: [...parsed as string[], createUuidV7()] };
  }
  const header = headers["x-cause-id"];
  return createRequestContext(Array.isArray(header) ? header[0] : header, createUuidV7);
}

function ownerSessionToken(
  authorization: string | undefined,
  response: ServerResponse,
): string | null {
  if (authorization?.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length);
  }
  sendJson(response, 401, {
    error: {
      code: "authentication_required",
      message: "An active Owner session is required.",
    },
  });
  return null;
}

function sendAccessError(response: ServerResponse, error: unknown): void {
  if (error instanceof AccessDeniedError && error.code === "action_not_authorized") {
    sendJson(response, 403, {
      error: {
        code: "action_not_authorized",
        message: "The Client Identity is not authorized for this action.",
      },
    });
    return;
  }

  sendJson(response, 401, {
    error: {
      code: "invalid_owner_session",
      message: "The Owner session is invalid, expired, or revoked.",
    },
  });
}

async function readJson(request: IncomingMessage, maximumBytes = 16 * 1_024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > maximumBytes) throw new Error("request_too_large");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function idempotencyKey(request: IncomingMessage, response: ServerResponse): string | null {
  const key = request.headers["idempotency-key"]?.toString();
  if (!key || key.length > 200) {
    sendJson(response, 400, {
      error: {
        code: "idempotency_key_required",
        message: "A valid Idempotency-Key is required for this Command.",
      },
    });
    return null;
  }
  return key;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function readOptionalJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > 16 * 1_024) throw new Error("request_too_large");
    chunks.push(bytes);
  }
  const str = Buffer.concat(chunks).toString("utf8").trim();
  if (!str) return {};
  return JSON.parse(str);
}

/**
 * One classification for a Corpus failure, whether it surfaces as a rejected Command or as
 * a domain error from a query, so a client never sees the same condition as two statuses.
 * Returns `undefined` for any code that is not a Corpus failure, so the general Command
 * cascade below keeps its own classification.
 */
function corpusErrorStatus(code: string): number | undefined {
  if (["corpus_revision_not_found", "corpus_report_not_found", "corpus_case_not_declared",
    "corpus_anomaly_not_found"].includes(code)) return 404;
  if (["corpus_case_already_materialized", "corpus_report_already_published",
    "corpus_report_identity_conflict", "case_adjudication_identity_conflict"].includes(code)) return 409;
  if (["case_adjudication_rationale_required", "case_adjudication_requires_new_revision",
    "case_adjudication_unexpected_revision", "case_adjudication_supersede_unknown",
    "corpus_case_artifact_unavailable", "corpus_materialization_unavailable"].includes(code)) return 422;
  return undefined;
}

function sendDomainError(response: ServerResponse, error: unknown): void {
  if (error instanceof PaginationError) {
    sendJson(response, 400, { error: { code: error.code, message: error.message } });
    return;
  }

  if (error instanceof RejectedCommandError) {
    const code = error.rejection.problem.code;
    const corpusStatus = corpusErrorStatus(code);
    const status = corpusStatus !== undefined ? corpusStatus
      : code === "artifact_not_available" || code === "not_found"
      || code === "workflow_definition_not_found" || code === "workflow_run_not_found"
      || code === "step_not_found" || code === "input_artifact_not_found" || code === "operation_run_not_found"
      || code === "collection_not_found" || code === "membership_not_found"
      || code === "promotion_proposal_not_found" || code === "result_selection_not_found" || code === "experiment_not_found"
      || code === "easy_mode_grant_not_found"
      || code === "backup_not_found" || code === "restore_not_found" ? 404
      : code === "not_owned" ? 403
      : code === "payload_too_large" || code === "fetch_payload_too_large" ? 413
      : code === "fetch_timed_out" ? 504
      : code === "invalid_range" ? 416
      : ["PauseUnsupported","checkpoint_invalid","operation_control_conflict","execution_budget_exhausted"].includes(code) ? 409
      : code === "provider_selection_unavailable"
        || code === "invalid_workflow_definition"
        || code === "input_artifact_incompatible"
        || code === "invalid_checkpoint"
        || code === "cache_unavailable"
        || code === "embedding_space_mismatch"
        || code === "lexical_space_mismatch"
        || code === "invalid_document_ir"
        || code === "invalid_plain_text"
        || code === "empty_plain_text"
        || code === "index_verification_failed"
        || code === "invalid_variant"
        || code === "promotion_gates_failed"
        || code === "invalid_artifact"
        || code === "backup_verification_failed"
        || code === "invalid_recovery_key"
        || code === "manifest_verification_failed"
        || code === "backup_corrupted" ? 422
      : code === "invalid_download_grant" ? 401
      : code === "manual_judgment_conflict" || code === "experiment_identity_conflict"
        || code === "version_conflict" || code === "disclosure_approval_conflict"
        || code === "invalid_state" || code === "invalid_artifact_state"
        || code === "invalid_workflow_state"
        || code === "restore_window_expired" || code === "purge_not_yet_eligible"
        || code === "fetch_in_progress" || code === "idempotency_conflict" || code === "idempotency_key_conflict"
        || code === "operation_run_terminal"
        || code === "workflow_run_terminal"
        || code === "step_cannot_rerun"
        || code === "provider_default_version_conflict"
        || code === "promotion_already_applied"
        || code === "document_already_in_collection"
        || code === "active_index_binding_conflict"
        || code === "collection_is_empty"
        || code === "no_active_index"
        || code === "index_not_current"
        || code === "backup_in_progress"
        || code === "invalid_backup_state"
        || code === "restore_in_progress"
        || code === "invalid_restore_state"
        || code === "artifact_quarantined"
        || code === "payload_integrity_mismatch" ? 409
      : code === "database_restore_failed"
        || code === "payload_restore_failed"
        || code === "reconciliation_failed"
        || code === "projection_rebuild_failed"
        || code === "restore_failed" ? 500
      : code.startsWith("fetch_") ? 422
      : 400;
    sendJson(response, status, {
      error: error.rejection.problem,
      commandReceipt: error.rejection.commandReceipt,
    });
    return;
  }
  if (error instanceof IdempotencyKeyConflictError) {
    sendJson(response, 409, {
      error: {
        code: "idempotency_key_conflict",
        message: "The Idempotency-Key was already used with a different Command payload.",
      },
    });
    return;
  }
  if (error instanceof EasyModeError) {
    sendJson(response, error.code === "easy_mode_grant_not_found" ? 404 : 422,
      { error: { code: error.code, message: "The Easy Mode grant could not be changed." } });
    return;
  }
  if (error instanceof ExecutionError) {
    const status = ["PauseUnsupported", "operation_control_conflict", "checkpoint_invalid", "execution_budget_exhausted", "cursor_expired", "disclosure_approval_conflict"].includes(error.code) ? 409
      : error.code === "operation_run_not_found" || error.code === "artifact_not_available" ? 404
      : error.code === "partial_output_not_accepted" ? 400
      : 400;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: error.code === "cursor_expired"
          ? "The Client Event cursor is no longer resumable; fetch the current Read Model."
          : error.code === "artifact_not_available"
          ? "An available PDF Artifact is required."
          : error.code === "partial_output_not_accepted"
          ? "Partial output is not accepted for this operation without acceptPartial: true."
          : "The Operation Run could not be processed.",
      },
    });
    return;
  }
  if (error instanceof IngestionFetchError) {
    const status = error.code === "fetch_payload_too_large" ? 413
      : error.code === "fetch_timed_out" ? 504
      : error.code === "fetch_scheme_not_allowed" || error.code === "fetch_credentials_not_allowed" ? 400
      : 422;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: "The remote source could not be fetched safely.",
        ingestionRequestId: error.ingestionRequestId,
      },
    });
    return;
  }
  if (error instanceof IngestionError) {
    const status = error.code === "not_found" || error.code === "partial_recovery_report_not_found" ? 404
      : error.code === "not_owned" ? 403
      : error.code === "payload_too_large" ? 413
      : 409;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: "The Ingestion Request could not be processed.",
        ...(error.ingestionRequestId === undefined
          ? {}
          : { ingestionRequestId: error.ingestionRequestId }),
      },
    });
    return;
  }
  if (error instanceof ArtifactError) {
    const status = error.code === "artifact_not_available" ? 404
      : error.code === "invalid_range" ? 416
      : error.code === "invalid_download_grant" ? 401
      : error.code === "invalid_deletion_reason" || error.code === "invalid_artifact_display" ? 400
      : 409;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: "The Artifact action could not be processed.",
        ...(error.current === undefined ? {} : { current: error.current }),
      },
    });
    return;
  }
  if (error instanceof ProviderError) {
    const status = error.code === "provider_catalog_not_found" ? 404
      : error.code === "promotion_proposal_not_found" ? 404
      : error.code === "provider_default_version_conflict" ? 409
      : error.code === "promotion_already_applied" ? 409
      : error.code === "promotion_gates_failed" ? 422
      : error.code === "provider_selection_unavailable" ? 422
      : 400;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: "The Provider configuration action could not be processed.",
        ...(error.current === undefined ? {} : { current: error.current }),
      },
    });
    return;
  }
  if (error instanceof WorkflowValidationError) {
    sendJson(response, 400, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof WorkflowError) {
    const status = error.code === "workflow_definition_not_found"
      || error.code === "workflow_run_not_found"
      || error.code === "step_not_found"
      || error.code === "input_artifact_not_found" ? 404
      : error.code === "input_artifact_incompatible"
        || error.code === "invalid_restore_target"
        || error.code === "invalid_result_cache"
        || error.code === "invalid_fan_out_bundle"
        || error.code === "fan_in_threshold_not_met" ? 422
      : error.code === "invalid_workflow_state"
        || error.code === "step_already_running" ? 409
      : 400;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof EmbeddingSpaceMismatchError || error instanceof LexicalSpaceMismatchError) {
    sendJson(response, 422, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof RetrievalError) {
    const status = error.code === "collection_not_found" || error.code === "membership_not_found" ? 404
      : ["embedding_space_mismatch", "invalid_document_ir", "invalid_plain_text", "empty_plain_text", "index_verification_failed"].includes(error.code) ? 422
      : error.code === "version_conflict" || error.code === "active_index_binding_conflict" || error.code === "collection_is_empty" || error.code === "document_already_in_collection" ? 409
      : error.code === "no_active_index" || error.code === "index_not_current" ? 409
      : 400;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof ExperimentValidationError) {
    sendJson(response, 400, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof ExperimentError) {
    const status = error.code === "experiment_not_found" || error.code === "result_selection_not_found"
      || error.code === "promotion_proposal_not_found" ? 404
      : error.code === "invalid_variant" || error.code === "invalid_artifact" || error.code === "trial_not_eligible" ? 422
      : error.code === "invalid_experiment_state" || error.code === "experiment_busy" || error.code === "manual_judgment_conflict" || error.code === "experiment_identity_conflict" ? 409
      : 400;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof CorpusError) {
    sendJson(response, corpusErrorStatus(error.code) ?? 400, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (error instanceof BackupError) {
    const status = error.code === "backup_not_found" ? 404
      : error.code === "backup_verification_failed" || error.code === "invalid_recovery_key" ? 422
      : error.code === "backup_in_progress" || error.code === "invalid_backup_state" ? 409
      : 400;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
    return;
  }
  if (error instanceof RestoreError) {
    const status = error.code === "backup_not_found" || error.code === "restore_not_found" ? 404
      : error.code === "invalid_recovery_key" || error.code === "manifest_verification_failed" || error.code === "backup_corrupted" ? 422
      : error.code === "restore_in_progress" || error.code === "invalid_restore_state" ? 409
      : 500;
    sendJson(response, status, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
    return;
  }
  console.error("sendDomainError unhandled:", error);
  sendJson(response, 503, {
    error: { code: "platform_action_unavailable", message: "The platform action is temporarily unavailable." },
  });
}

function singleRange(value: string | undefined): { start: number; endInclusive: number } | undefined {
  if (!value) return undefined;
  const match = /^bytes=(\d+)-(\d+)$/.exec(value);
  if (!match) throw new ArtifactError("invalid_range");
  return { start: Number(match[1]), endInclusive: Number(match[2]) };
}

function artifactMutationCommand(body: unknown): { reason: string; expectedVersion: number } {
  if (
    typeof body !== "object"
    || body === null
    || !("reason" in body)
    || typeof body.reason !== "string"
    || !("expectedVersion" in body)
    || !Number.isSafeInteger(body.expectedVersion)
    || (body.expectedVersion as number) < 1
  ) throw new ArtifactError("invalid_deletion_reason");
  return { reason: body.reason, expectedVersion: body.expectedVersion as number };
}

function sendDeletionError(response: ServerResponse, error: unknown): void {
  if (error instanceof AccessDeniedError) {
    sendAccessError(response, error);
  } else if (
    error instanceof SyntaxError
    || (error instanceof Error && error.message === "request_too_large")
  ) {
    sendDomainError(response, new ArtifactError("invalid_deletion_reason"));
  } else {
    sendDomainError(response, error);
  }
}

function validateCorrectionItem(c: unknown): DocumentIrCorrection {
  if (typeof c !== "object" || c === null) throw new Error("invalid_request");
  const obj = c as Record<string, unknown>;
  const hasOnlyKeys = (allowed: readonly string[]) =>
    Object.keys(obj).every((key) => allowed.includes(key));
  if (obj.type === "UpdateTableCell") {
    if (!hasOnlyKeys(["type", "elementId", "row", "column", "text"])
      || typeof obj.elementId !== "string" || !obj.elementId || typeof obj.text !== "string"
      || !Number.isSafeInteger(obj.row) || Number(obj.row) < 0
      || !Number.isSafeInteger(obj.column) || Number(obj.column) < 0) throw new Error("invalid_request");
    return { type: "UpdateTableCell", elementId: obj.elementId, row: Number(obj.row), column: Number(obj.column), text: obj.text };
  }
  if (obj.type === "UpdateText") {
    if (!hasOnlyKeys(["type", "elementId", "regionId", "text", "language", "direction"])
      || typeof obj.elementId !== "string" || !obj.elementId || typeof obj.text !== "string" || !obj.text) {
      throw new Error("invalid_request");
    }
    if (obj.regionId !== undefined && (typeof obj.regionId !== "string" || !obj.regionId)) {
      throw new Error("invalid_request");
    }
    if (obj.language !== undefined && (typeof obj.language !== "string" || !obj.language)) {
      throw new Error("invalid_request");
    }
    if (obj.direction !== undefined && !["LTR", "RTL", "Neutral"].includes(String(obj.direction))) {
      throw new Error("invalid_request");
    }
    return {
      type: "UpdateText",
      elementId: obj.elementId,
      text: obj.text,
      ...(obj.regionId ? { regionId: obj.regionId as string } : {}),
      ...(obj.language ? { language: obj.language as string } : {}),
      ...(obj.direction ? { direction: obj.direction as TextDirection } : {}),
    };
  }
  if (obj.type === "ConfirmKind") {
    if (!hasOnlyKeys(["type", "elementId", "kind"])
      || typeof obj.elementId !== "string" || !obj.elementId
      || !["Heading", "Paragraph", "Table", "Image"].includes(String(obj.kind))) {
      throw new Error("invalid_request");
    }
    return {
      type: "ConfirmKind",
      elementId: obj.elementId,
      kind: obj.kind as "Heading" | "Paragraph" | "Table" | "Image",
    };
  }
  if (obj.type === "SetReadingOrder") {
    if (!hasOnlyKeys(["type", "pageIndex", "readingOrder"])
      || !Number.isSafeInteger(obj.pageIndex) || (obj.pageIndex as number) < 1
      || !Array.isArray(obj.readingOrder) || obj.readingOrder.some((r) => typeof r !== "string" || !r)) {
      throw new Error("invalid_request");
    }
    return {
      type: "SetReadingOrder",
      pageIndex: obj.pageIndex as number,
      readingOrder: obj.readingOrder as string[],
    };
  }
  throw new Error("invalid_request");
}

export function createApiServer(dependencies: ApiDependencies) {
  return createServer(async (request, response) => {
    let context: ReturnType<typeof requestContext>;
    try { context = requestContext(request.headers); } catch {
      sendJson(response, 400, { error: { code: "invalid_cause_chain", message: "A bounded UUID cause chain ending at x-cause-id is required." } });
      return;
    }
    const url = new URL(request.url ?? "/", "http://platform.local");
    const pathname = url.pathname;
    if (pathname.startsWith("/rag/") && dependencies.rag) {
      await dependencies.rag({ request, response, url, causeChain: context.causeChain, readJson: () => readJson(request) });
      return;
    }
    if (request.method === "POST" && request.url === "/owner/sessions") {
      const contentLength = Number.parseInt(request.headers["content-length"] ?? "0", 10);
      if (contentLength > 0 || request.headers["transfer-encoding"] !== undefined) {
        sendJson(response, 400, {
          error: {
            code: "invalid_request",
            message: "Owner session requests do not accept a body.",
          },
        });
        return;
      }

      const authorization = request.headers.authorization;
      if (!authorization?.startsWith("ClientCredential ")) {
        sendJson(response, 401, {
          error: {
            code: "client_authentication_required",
            message: "A Client Identity credential is required.",
          },
        });
        return;
      }

      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;

      try {
        const receipt = await dependencies.platform.openOwnerSession({
          clientCredential: authorization.slice("ClientCredential ".length),
          idempotencyKey: commandKey,
          context,
        });
        response.setHeader("cache-control", "no-store");
        sendJson(response, 201, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError && error.code === "action_not_authorized") {
          sendAccessError(response, error);
        } else if (error instanceof AccessDeniedError) {
          sendJson(response, 401, {
            error: {
              code: "invalid_client_credential",
              message: "The Client Identity credential is invalid or revoked.",
            },
          });
        } else {
          sendJson(response, 503, {
            error: {
              code: "owner_session_unavailable",
              message: "Owner session creation is temporarily unavailable.",
            },
          });
        }
      }
      return;
    }

    if (request.method === "GET" && pathname === "/provider-catalog") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const capability = new URL(request.url ?? "/", "http://platform.local")
        .searchParams.get("capability");
      if (!capability) {
        sendJson(response, 400, {
          error: { code: "invalid_request", message: "A Capability is required." },
        });
        return;
      }
      try {
        sendJson(response, 200, await dependencies.platform.getProviderCatalog({
          sessionToken,
          capability,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const ownerDefault = /^\/owner-defaults\/([^/]+)$/.exec(pathname);
    if (request.method === "PUT" && ownerDefault) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (
          typeof body !== "object" || body === null
          || !("providerRevisionId" in body) || !isUuid(body.providerRevisionId)
          || !("expectedRevision" in body) || !Number.isSafeInteger(body.expectedRevision)
          || (body.expectedRevision as number) < 0
          || !("reason" in body) || typeof body.reason !== "string"
        ) throw new Error("invalid_request");
        sendJson(response, 200, await dependencies.platform.setOwnerDefault({
          sessionToken,
          idempotencyKey: commandKey,
          capability: decodeURIComponent(ownerDefault[1]!),
          providerRevisionId: body.providerRevisionId,
          expectedRevision: body.expectedRevision as number,
          reason: body.reason,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, {
            error: { code: "invalid_request", message: "A valid Owner Default revision is required." },
          });
        } else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/ingestion-sessions") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (
          typeof body !== "object" || body === null
          || !("originalName" in body) || typeof body.originalName !== "string" || body.originalName.length < 1 || body.originalName.length > 255
          || !("declaredMediaType" in body) || typeof body.declaredMediaType !== "string" || body.declaredMediaType.length > 100
          || !("expectedSizeBytes" in body) || !Number.isSafeInteger(body.expectedSizeBytes) || (body.expectedSizeBytes as number) < 1
          || !("expectedSha256" in body) || typeof body.expectedSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(body.expectedSha256)
        ) throw new Error("invalid_request");
        const receipt = await dependencies.platform.createIngestionSession({
          sessionToken,
          idempotencyKey: commandKey,
          originalName: body.originalName,
          declaredMediaType: body.declaredMediaType,
          expectedSizeBytes: body.expectedSizeBytes as number,
          expectedSha256: body.expectedSha256.toLowerCase(),
          context,
        });
        sendJson(response, 201, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "Valid ingestion metadata is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && pathname === "/transcription-models") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        await dependencies.platform.getClientCapabilities({ sessionToken, context });
        sendJson(response, 200, { defaultModelId: defaultCloudTranscribeModel.id,
          models: cloudTranscribeModels.map(({ id, name, tag, note }) =>
            ({ id, name, tag, note })) });
      } catch (error) { sendDomainError(response, error); }
      return;
    }

    if (request.method === "POST" && pathname === "/operation-runs") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (
          typeof body !== "object" || body === null
          || !("capability" in body)
          || !["InspectPdf", "ExtractDigitalPdf", "OcrScannedPdf", "CorrectDocumentIr", "DeriveMarkdown", "MediaFetch", "MediaNormalize", "Transcribe"].includes(String(body.capability))
          || !("artifactId" in body) || typeof body.artifactId !== "string"
          || ("priority" in body
            && !["Interactive", "Normal", "Background"].includes(String(body.priority)))
          || ("forceExecution" in body && typeof body.forceExecution !== "boolean")
          || ("acceptPartial" in body && typeof body.acceptPartial !== "boolean")
          || ("profileRevisionId" in body && !isUuid(body.profileRevisionId))
          || ("runOverride" in body && (
            typeof body.runOverride !== "object" || body.runOverride === null
            || !("providerRevisionId" in body.runOverride) || !isUuid((body.runOverride as Record<string, unknown>).providerRevisionId)
            || ("settings" in body.runOverride
              && (typeof (body.runOverride as Record<string, unknown>).settings !== "object"
                || (body.runOverride as Record<string, unknown>).settings === null
                || Array.isArray((body.runOverride as Record<string, unknown>).settings)))
          ))
          || ("transcription" in body && (typeof body.transcription !== "object" || body.transcription === null
            || Array.isArray(body.transcription) || !("mode" in body.transcription)
            || !["local", "cloud"].includes(String(body.transcription.mode))
            || ("modelId" in body.transcription && typeof body.transcription.modelId !== "string")
            || Object.keys(body.transcription).some(key => !["mode", "modelId"].includes(key))))
          || "settings" in body
        ) throw new Error("invalid_request");

        const rawRunOverride = "runOverride" in body && typeof body.runOverride === "object" && body.runOverride !== null
          ? body.runOverride as Record<string, unknown>
          : undefined;

        if (rawRunOverride?.settings && typeof rawRunOverride.settings === "object"
          && "corrections" in (rawRunOverride.settings as Record<string, unknown>)) {
          throw new Error("invalid_request");
        }

        let corrections: DocumentIrCorrection[] | undefined;
        if (body.capability === "CorrectDocumentIr") {
          if (!("corrections" in body) || !Array.isArray(body.corrections)) {
            throw new Error("invalid_request");
          }
          corrections = (body.corrections as unknown[]).map(validateCorrectionItem);
        } else if ("corrections" in body) {
          throw new Error("invalid_request");
        }

        let effectiveRunOverride: { providerRevisionId: string; settings: Record<string, unknown> } | undefined = undefined;
        if (rawRunOverride) {
          const providerRevisionId = rawRunOverride && typeof rawRunOverride.providerRevisionId === "string"
            ? rawRunOverride.providerRevisionId
            : undefined;
          if (providerRevisionId) {
            const settings: Record<string, unknown> = {
              ...(rawRunOverride && typeof rawRunOverride.settings === "object" && rawRunOverride.settings !== null
                ? rawRunOverride.settings as Record<string, unknown>
                : {}),
            };
            effectiveRunOverride = {
              providerRevisionId,
              settings,
            };
          }
        }

        const operationRun = await dependencies.platform.startOperationRun({
          sessionToken,
          idempotencyKey: commandKey,
          capability: body.capability as string,
          artifactId: body.artifactId,
          priority: "priority" in body
            ? body.priority as "Interactive" | "Normal" | "Background"
            : "Normal",
          forceExecution: "forceExecution" in body ? body.forceExecution as boolean : false,
          ...("acceptPartial" in body ? { acceptPartial: body.acceptPartial as boolean } : {}),
          ...("profileRevisionId" in body
            ? { profileRevisionId: body.profileRevisionId as string }
            : {}),
          ...(corrections ? { corrections } : {}),
          ...(effectiveRunOverride ? { runOverride: effectiveRunOverride } : {}),
          ...("transcription" in body ? { transcription: body.transcription as { mode: "local" | "cloud"; modelId?: string } } : {}),
          context,
        });
        sendJson(response, 202, operationRun);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && ["invalid_request", "invalid_transcription_selection", "invalid_transcription_model", "cloud_transcription_input_too_large"].includes(error.message))) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A supported Capability and Artifact are required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const operationRunEvents = /^\/operation-runs\/([^/]+)\/events$/.exec(pathname);
    if (request.method === "GET" && operationRunEvents) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const rawCursor = request.headers["last-event-id"]?.toString()
        ?? new URL(request.url ?? "/", "http://platform.local").searchParams.get("cursor")
        ?? "0";
      const afterSequence = Number(rawCursor);
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
        sendJson(response, 409, {
          error: { code: "cursor_expired", message: "A fresh Client Event cursor is required." },
        });
        return;
      }
      try {
        if (url.searchParams.get("format") === "json") {
          const events = await dependencies.platform.getOperationRunEvents({
            sessionToken, operationRunId: operationRunEvents[1]!, afterSequence,
            context,
          });
          sendJson(response, 200, events);
          return;
        }
        const deadline = Date.now() + 30_000;
        let cursor = afterSequence;
        let first = true;
        while (!response.destroyed) {
          const events = await dependencies.platform.getOperationRunEvents({
            sessionToken,
            operationRunId: operationRunEvents[1]!,
            afterSequence: cursor,
            context,
          });
          if (first) {
            response.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-store",
              connection: "keep-alive",
            });
            first = false;
          }
          for (const event of events.events) {
            response.write(`id: ${event.sequence}\nevent: ${event.eventType}\ndata: ${JSON.stringify(event)}\n\n`);
            cursor = event.sequence;
          }
          if (events.terminal && cursor >= events.resourceVersion) break;
          if (Date.now() >= deadline) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        response.end();
      } catch (error) {
        if (!response.headersSent) {
          if (error instanceof AccessDeniedError) sendAccessError(response, error);
          else sendDomainError(response, error);
        } else {
          response.end();
        }
      }
      return;
    }

    if (pathname === "/easy-mode-grants" && request.method === "GET") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const page = await dependencies.platform.listEasyModeGrants!({ sessionToken, context, ...listPageRequest(url) });
        sendJson(response, 200, { grants: page.items, nextCursor: page.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }
    const easyModeDetail = /^\/easy-mode-grants\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && easyModeDetail) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        if (!isUuid(easyModeDetail[1])) throw new Error("invalid_request");
        sendJson(response, 200, await dependencies.platform.getEasyModeGrant!({
          sessionToken, grantId: easyModeDetail[1],
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof Error && error.message === "invalid_request")
          sendJson(response, 400, { error: { code: "invalid_request" } });
        else sendDomainError(response, error);
      }
      return;
    }
    if (pathname === "/easy-mode-grants" && request.method === "POST") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || !("confirmed" in body) || body.confirmed !== true
          || !("providerRevisionId" in body) || !isUuid(body.providerRevisionId)
          || !("capability" in body) || body.capability !== "ExtractDigitalPdf"
          || !("dataCategory" in body) || body.dataCategory !== "application/pdf"
          || !("expiresAt" in body) || !(body.expiresAt === null || typeof body.expiresAt === "string")
          || (typeof body.expiresAt === "string" && (!Number.isFinite(Date.parse(body.expiresAt))
            || Date.parse(body.expiresAt) <= Date.now()))
          || (typeof body.expiresAt === "string" && !/^\d{4}-\d\d-\d\dT/.test(body.expiresAt))
          || ("destination" in body) === ("region" in body)
          || ("destination" in body && (typeof body.destination !== "string"
            || !/^https:\/\/[a-z0-9-]+\.cognitiveservices\.azure\.com$/i.test(body.destination)))
          || ("region" in body && (typeof body.region !== "string"
            || !/^[a-z][a-z0-9-]{1,63}$/.test(body.region)))) throw new Error("invalid_request");
        sendJson(response, 201, await dependencies.platform.createEasyModeGrant!({
          sessionToken, idempotencyKey: commandKey, providerRevisionId: body.providerRevisionId,
          capability: body.capability, dataCategory: body.dataCategory, expiresAt: body.expiresAt,
          ...("destination" in body ? { destination: body.destination as string }
            : { region: (body as Record<string, unknown>).region as string }),
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request"))
          sendJson(response, 400, { error: { code: "invalid_request", message: "A confirmed, narrow grant is required." } });
        else sendDomainError(response, error);
      }
      return;
    }
    const easyModeRevocation = /^\/easy-mode-grants\/([^/]+)\/revocation$/.exec(pathname);
    if (request.method === "POST" && easyModeRevocation) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        if (!isUuid(easyModeRevocation[1])) throw new Error("invalid_request");
        sendJson(response, 200, await dependencies.platform.revokeEasyModeGrant!({
          sessionToken, idempotencyKey: commandKey, grantId: easyModeRevocation[1],
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof Error && error.message === "invalid_request")
          sendJson(response, 400, { error: { code: "invalid_request" } });
        else sendDomainError(response, error);
      }
      return;
    }

    const disclosureApproval = /^\/operation-runs\/([^/]+)\/disclosure-approval$/.exec(pathname);
    if (request.method === "POST" && disclosureApproval) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (typeof body !== "object" || body === null
          || !("nonce" in body) || !isUuid(body.nonce)
          || !("expectedVersion" in body) || !Number.isSafeInteger(body.expectedVersion)
          || (body.expectedVersion as number) < 1 || !("confirmed" in body) || body.confirmed !== true) {
          throw new Error("invalid_request");
        }
        sendJson(response, 200, await dependencies.platform.approveDisclosurePlan!({
          sessionToken, idempotencyKey: commandKey,
          operationRunId: disclosureApproval[1]!, nonce: body.nonce,
          expectedVersion: body.expectedVersion as number,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "Explicit approval, nonce and resource version are required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const operationControl = /^\/operation-runs\/([^/]+)\/(hold-requests|resume-requests)$/.exec(pathname);
    if (request.method === "POST" && operationControl) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as { expectedVersion?: unknown; reason?: unknown };
        if (!body || !Number.isSafeInteger(body.expectedVersion) || (body.expectedVersion as number) < 1
          || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 500) throw new Error("invalid_request");
        if (!dependencies.platform.controlOperation) throw new ExecutionError("PauseUnsupported");
        sendJson(response, 200, await dependencies.platform.controlOperation({ sessionToken, idempotencyKey: commandKey,
          operationRunId: operationControl[1]!, type: operationControl[2] === "hold-requests" ? "Hold" : "Resume",
          expectedVersion: body.expectedVersion as number, reason: body.reason, context }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request"))
          sendJson(response, 400, { error: { code: "invalid_request", message: "A resource version and reason are required." } });
        else sendDomainError(response, error);
      }
      return;
    }

    const operationCancellation = /^\/operation-runs\/([^/]+)\/cancellation-requests$/.exec(pathname);
    if (request.method === "POST" && operationCancellation) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (
          typeof body !== "object" || body === null
          || !("reason" in body) || typeof body.reason !== "string"
        ) throw new Error("invalid_request");
        let disclosureDecision: { nonce: string; expectedVersion: number } | undefined;
        if ("disclosureDecision" in body) {
          const guard = body.disclosureDecision;
          if (typeof guard !== "object" || guard === null
            || !("nonce" in guard) || typeof guard.nonce !== "string" || !guard.nonce
            || !("expectedVersion" in guard) || !Number.isSafeInteger(guard.expectedVersion)
            || (guard.expectedVersion as number) < 1) throw new Error("invalid_request");
          disclosureDecision = { nonce: guard.nonce, expectedVersion: guard.expectedVersion as number };
        }
        sendJson(response, 200, await dependencies.platform.requestOperationCancellation({
          sessionToken,
          idempotencyKey: commandKey,
          operationRunId: operationCancellation[1]!,
          reason: body.reason,
          disclosureDecision,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, {
            error: { code: "invalid_request", message: "A cancellation reason is required." },
          });
        } else sendDomainError(response, error);
      }
      return;
    }

    const diagnostics = /^\/operation-runs\/([^/]+)\/diagnostics$/.exec(pathname);
    if (request.method === "GET" && diagnostics) {
      response.setHeader("cache-control", "no-store");
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getOperationRunDiagnostics({
          sessionToken, operationRunId: diagnostics[1]!, context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const operationRun = /^\/operation-runs\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && operationRun) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getOperationRun({
          sessionToken,
          operationRunId: operationRun[1]!,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/workflow-definitions") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const rawBody = await readJson(request);
        if (typeof rawBody !== "object" || rawBody === null) throw new Error("invalid_request");
        const body = rawBody as Record<string, unknown>;
        if (
          typeof body.displayName !== "string"
          || typeof body.definition !== "object" || body.definition === null
          || ("definitionId" in body && !isUuid(body.definitionId))
          || ("description" in body && typeof body.description !== "string")
        ) throw new Error("invalid_request");
        const result = await dependencies.platform.publishWorkflowDefinition({
          sessionToken,
          idempotencyKey: commandKey,
          ...(body.definitionId ? { definitionId: body.definitionId as string } : {}),
          displayName: body.displayName,
          ...(body.description ? { description: body.description as string } : {}),
          definition: body.definition as import("../workflows/workflow.js").WorkflowDefinitionPayload,
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid Workflow Definition is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowDefinition = /^\/workflow-definitions\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && workflowDefinition) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const rawRevision = new URL(request.url ?? "/", "http://platform.local").searchParams.get("revision");
      const revision = rawRevision ? Number(rawRevision) : undefined;
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
        sendJson(response, 400, { error: { code: "invalid_request", message: "Revision must be a positive integer." } });
        return;
      }
      try {
        sendJson(response, 200, await dependencies.platform.getWorkflowDefinition({
          sessionToken,
          definitionId: workflowDefinition[1]!,
          ...(revision !== undefined ? { revision } : {}),
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/workflow-runs") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const rawBody = await readJson(request);
        if (typeof rawBody !== "object" || rawBody === null) throw new Error("invalid_request");
        const body = rawBody as Record<string, unknown>;
        if (
          !isUuid(body.workflowDefinitionId)
          || typeof body.inputs !== "object" || body.inputs === null || Array.isArray(body.inputs)
          || ("revision" in body && (!Number.isSafeInteger(body.revision) || (body.revision as number) < 1))
          || ("policies" in body && (typeof body.policies !== "object" || body.policies === null || Array.isArray(body.policies)))
        ) throw new Error("invalid_request");
        const run = await dependencies.platform.startWorkflowRun({
          sessionToken,
          idempotencyKey: commandKey,
          workflowDefinitionId: body.workflowDefinitionId,
          ...(body.revision ? { revision: body.revision as number } : {}),
          inputs: body.inputs as Record<string, string>,
          ...(body.policies ? { policies: body.policies as Record<string, unknown> } : {}),
          context,
        });
        sendJson(response, 202, run);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid Workflow Run request is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowRun = /^\/workflow-runs\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && workflowRun) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getWorkflowRun({
          sessionToken,
          workflowRunId: workflowRun[1]!,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const workflowCancel = /^\/workflow-runs\/([^/]+)\/(?:cancellation-requests|cancel)$/.exec(pathname);
    if (request.method === "POST" && workflowCancel) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readOptionalJson(request);
        const body = (typeof raw === "object" && raw !== null && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
        if ("reason" in body && typeof body.reason !== "string") throw new Error("invalid_request");
        const receipt = await dependencies.platform.cancelWorkflowRun({
          sessionToken,
          idempotencyKey: commandKey,
          workflowRunId: workflowCancel[1]!,
          ...(body.reason ? { reason: body.reason as string } : {}),
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid cancellation request is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowHold = /^\/workflow-runs\/([^/]+)\/(?:hold-requests|hold)$/.exec(pathname);
    if (request.method === "POST" && workflowHold) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readOptionalJson(request);
        const body = (typeof raw === "object" && raw !== null && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
        if (
          ("atStepId" in body && typeof body.atStepId !== "string")
          || ("reason" in body && typeof body.reason !== "string")
        ) throw new Error("invalid_request");
        const receipt = await dependencies.platform.holdWorkflowRun({
          sessionToken,
          idempotencyKey: commandKey,
          workflowRunId: workflowHold[1]!,
          ...(body.atStepId ? { atStepId: body.atStepId as string } : {}),
          ...(body.reason ? { reason: body.reason as string } : {}),
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid hold request is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowResume = /^\/workflow-runs\/([^/]+)\/(?:resume-requests|resume)$/.exec(pathname);
    if (request.method === "POST" && workflowResume) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        await readOptionalJson(request);
        const receipt = await dependencies.platform.resumeWorkflowRun({
          sessionToken,
          idempotencyKey: commandKey,
          workflowRunId: workflowResume[1]!,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid resume request is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowStepRerun = /^\/workflow-runs\/([^/]+)\/steps\/([^/]+)\/(?:rerun-requests|rerun)$/.exec(pathname);
    if (request.method === "POST" && workflowStepRerun) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        await readOptionalJson(request);
        const receipt = await dependencies.platform.rerunWorkflowStep({
          sessionToken,
          idempotencyKey: commandKey,
          workflowRunId: workflowStepRerun[1]!,
          stepId: workflowStepRerun[2]!,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid rerun request is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowStepRestore = /^\/workflow-runs\/([^/]+)\/steps\/([^/]+)\/(?:restore-requests|restore)$/.exec(pathname);
    if (request.method === "POST" && workflowStepRestore) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readOptionalJson(request);
        const body = (typeof raw === "object" && raw !== null && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
        if ("targetGeneration" in body && (!Number.isSafeInteger(body.targetGeneration) || (body.targetGeneration as number) < 1)) {
          throw new Error("invalid_request");
        }
        const receipt = await dependencies.platform.restoreWorkflowStepResult({
          sessionToken,
          idempotencyKey: commandKey,
          workflowRunId: workflowStepRestore[1]!,
          stepId: workflowStepRestore[2]!,
          ...(body.targetGeneration !== undefined ? { targetGeneration: body.targetGeneration as number } : {}),
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid restore request is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const workflowStepSelection = /^\/workflow-runs\/([^/]+)\/steps\/([^/]+)\/(?:selection-requests|selection)$/.exec(pathname);
    if (request.method === "POST" && workflowStepSelection) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = (await readJson(request)) as Record<string, unknown>;
        if (typeof body.selectionId !== "string" || body.selectionId.trim().length === 0
          || typeof body.reason !== "string" || body.reason.trim().length === 0) {
          throw new Error("invalid_request");
        }
        const receipt = await dependencies.platform.applyResultSelection({
          sessionToken,
          idempotencyKey: commandKey,
          workflowRunId: workflowStepSelection[1]!,
          stepId: workflowStepSelection[2]!,
          selectionId: body.selectionId,
          reason: body.reason,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "An explicit Result Selection and a non-empty reason are required." } });        } else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/ingestion-fetches") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (
          typeof body !== "object" || body === null
          || !("sourceUrl" in body) || typeof body.sourceUrl !== "string" || body.sourceUrl.length < 1 || body.sourceUrl.length > 2_048
          || !("originalName" in body) || typeof body.originalName !== "string" || body.originalName.length < 1 || body.originalName.length > 255
          || !("declaredMediaType" in body) || typeof body.declaredMediaType !== "string" || body.declaredMediaType.length < 1 || body.declaredMediaType.length > 100
        ) throw new Error("invalid_request");
        const receipt = await dependencies.platform.fetchIngestionSource({
          sessionToken,
          idempotencyKey: commandKey,
          sourceUrl: body.sourceUrl,
          originalName: body.originalName,
          declaredMediaType: body.declaredMediaType,
          context,
        });
        sendJson(response, 201, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid remote ingestion source is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const ingestionContent = /^\/ingestion-requests\/([^/]+)\/content$/.exec(pathname);
    if (request.method === "PUT" && ingestionContent) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const receipt = await dependencies.platform.uploadIngestionPayload({
          sessionToken,
          idempotencyKey: commandKey,
          ingestionRequestId: ingestionContent[1]!,
          content: request,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const ingestionFinalize = /^\/ingestion-requests\/([^/]+)\/finalize$/.exec(pathname);
    if (request.method === "POST" && ingestionFinalize) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const receipt = await dependencies.platform.finalizeIngestion({
          sessionToken,
          idempotencyKey: commandKey,
          ingestionRequestId: ingestionFinalize[1]!,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const recoveryAttemptPost = /^\/ingestion-requests\/([^/]+)\/recovery-attempts$/.exec(pathname);
    if (request.method === "POST" && recoveryAttemptPost) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const parsed = await readJson(request);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid_request");
        const body = parsed as Record<string, unknown>;
        if ("tool" in body && body.tool !== "pikepdf" && body.tool !== "qpdf") throw new Error("invalid_request");
        if (
          "budget" in body
          && (typeof body.budget !== "object" || body.budget === null || Array.isArray(body.budget))
        ) throw new Error("invalid_request");
        const tool = body.tool === "pikepdf" || body.tool === "qpdf"
          ? body.tool
          : undefined;
        const budget = typeof body.budget === "object" && body.budget !== null
          ? body.budget as { timeoutMilliseconds?: number; maxMemoryBytes?: number; maxPages?: number }
          : undefined;
        const receipt = await dependencies.platform.attemptPdfRecovery({
          sessionToken,
          idempotencyKey: commandKey,
          ingestionRequestId: recoveryAttemptPost[1]!,
          ...(tool ? { tool } : {}),
          ...(budget ? { budget } : {}),
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, {
            error: { code: "invalid_request", message: "A valid PDF recovery tool and budget are required." },
          });
        }
        else sendDomainError(response, error);
      }
      return;
    }

    const recoveryAttemptsGet = /^\/ingestion-requests\/([^/]+)\/recovery-attempts$/.exec(pathname);
    if (request.method === "GET" && recoveryAttemptsGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const attempts = await dependencies.platform.getRecoveryAttempts({
          sessionToken,
          ...listPageRequest(url),
          ingestionRequestId: recoveryAttemptsGet[1]!,
          context,
        });
        sendJson(response, 200, { attempts: attempts.items, nextCursor: attempts.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const recoveryAttemptItemGet = /^\/ingestion-requests\/([^/]+)\/recovery-attempts\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && recoveryAttemptItemGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const attempt = await dependencies.platform.getRecoveryAttempt({
          sessionToken,
          ingestionRequestId: recoveryAttemptItemGet[1]!,
          recoveryAttemptId: recoveryAttemptItemGet[2]!,
          context,
        });
        sendJson(response, 200, attempt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const partialRecoveryReportGet = /^\/ingestion-requests\/([^/]+)\/partial-recovery-report$/.exec(pathname);
    if (request.method === "GET" && partialRecoveryReportGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const report = await dependencies.platform.getPartialRecoveryReport({
          sessionToken,
          ingestionRequestId: partialRecoveryReportGet[1]!,
          context,
        });
        sendJson(response, 200, report);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const ingestionRead = /^\/ingestion-requests\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && ingestionRead) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getIngestionRequest({
          sessionToken,
          ingestionRequestId: ingestionRead[1]!,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const downloadGrant = /^\/artifacts\/([^/]+)\/download-grants$/.exec(pathname);
    if (request.method === "POST" && downloadGrant) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request);
        if (
          typeof body !== "object" || body === null
          || !("representation" in body) || body.representation !== "original"
          || !("maximumBytes" in body) || !Number.isSafeInteger(body.maximumBytes) || (body.maximumBytes as number) < 1
        ) throw new Error("invalid_request");
        const receipt = await dependencies.platform.createDownloadGrant({
          sessionToken,
          idempotencyKey: commandKey,
          artifactId: downloadGrant[1]!,
          representation: "original",
          maximumBytes: body.maximumBytes as number,
          context,
        });
        response.setHeader("cache-control", "no-store");
        sendJson(response, 201, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "Valid Download Grant constraints are required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const artifactRead = /^\/artifacts\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && artifactRead && pathname !== "/artifacts/retention-preview") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getArtifact({
          sessionToken,
          artifactId: artifactRead[1]!,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const artifactPin = /^\/artifacts\/([^/]+)\/(pin|unpin)$/.exec(pathname);
    if ((artifactPin && request.method === "POST") || (pathname === "/artifacts/retention-preview" && request.method === "GET")) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        if (artifactPin) {
          const commandKey = idempotencyKey(request,response);
          if (!commandKey) return;
          const body = await readJson(request,1024);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join(",") !== "expectedVersion"
            || !("expectedVersion" in body) || !Number.isSafeInteger(body.expectedVersion) || (body.expectedVersion as number)<1) throw new ArtifactError("invalid_range");
          sendJson(response,200,await dependencies.platform.setArtifactPin({sessionToken,idempotencyKey:commandKey,
            artifactId:artifactPin[1]!,expectedVersion:body.expectedVersion as number,pinned:artifactPin[2]==="pin",context}));
        } else sendJson(response,200,await dependencies.platform.previewArtifactRetention({sessionToken,limit:Number(new URL(request.url!,"http://localhost").searchParams.get("limit") ?? 100),context}));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response,error);
        else sendDomainError(response,error);
      }
      return;
    }
    const artifactDisplay = /^\/artifacts\/([^/]+)\/display$/.exec(pathname);
    if (artifactDisplay && (request.method === "GET" || request.method === "POST")) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        if (request.method === "GET") {
          sendJson(response, 200, await dependencies.platform.getArtifactDisplay({
            sessionToken, artifactId: artifactDisplay[1]!, context,
          }));
        } else {
          const commandKey = idempotencyKey(request, response);
          if (!commandKey) return;
          const body = await readJson(request, 128 * 1_024);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).sort().join(",") !== "display,expectedVersion"
            || !("expectedVersion" in body) || !Number.isSafeInteger(body.expectedVersion)
            || (body.expectedVersion as number) < 1 || !("display" in body)) throw new ArtifactError("invalid_artifact_display");
          sendJson(response, 200, await dependencies.platform.updateArtifactDisplay({
            sessionToken, idempotencyKey: commandKey, artifactId: artifactDisplay[1]!,
            expectedVersion: body.expectedVersion as number, display: validateArtifactDisplay(body.display), context,
          }));
        }
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const deletionRequest = /^\/artifacts\/([^/]+)\/deletion-request$/.exec(pathname);
    if (request.method === "POST" && deletionRequest) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const command = artifactMutationCommand(await readJson(request));
        const receipt = await dependencies.platform.requestArtifactDeletion({
          sessionToken,
          idempotencyKey: commandKey,
          artifactId: deletionRequest[1]!,
          reason: command.reason,
          expectedVersion: command.expectedVersion,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        sendDeletionError(response, error);
      }
      return;
    }

    const repairArtifact = /^\/artifacts\/([^/]+)\/repair$/.exec(pathname);
    if (request.method === "POST" && repairArtifact && dependencies.platform.repairArtifact) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      const expectedVersion = Number(request.headers["if-match"]);
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || request.headers["content-type"] !== "application/octet-stream") {
        sendJson(response, 400, { error: { code: "invalid_request" } }); return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 100 * 1_024 * 1_024) {
            sendJson(response, 413, { error: { code: "payload_too_large" } }); return;
          }
          chunks.push(Buffer.from(chunk));
        }
        const repaired = await dependencies.platform.repairArtifact({
          sessionToken, idempotencyKey: commandKey, artifactId: repairArtifact[1]!,
          expectedVersion, payload: Buffer.concat(chunks), context,
        });
        sendJson(response, 200, repaired);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const restoreArtifact = /^\/artifacts\/([^/]+)\/restore$/.exec(pathname);
    if (request.method === "POST" && restoreArtifact) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const command = artifactMutationCommand(await readJson(request));
        const receipt = await dependencies.platform.restoreArtifact({
          sessionToken,
          idempotencyKey: commandKey,
          artifactId: restoreArtifact[1]!,
          reason: command.reason,
          expectedVersion: command.expectedVersion,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        sendDeletionError(response, error);
      }
      return;
    }

    const purgeArtifact = /^\/artifacts\/([^/]+)\/purge$/.exec(pathname);
    if (request.method === "POST" && purgeArtifact) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const command = artifactMutationCommand(await readJson(request));
        const receipt = await dependencies.platform.purgeArtifactNow({
          sessionToken,
          idempotencyKey: commandKey,
          artifactId: purgeArtifact[1]!,
          reason: command.reason,
          expectedVersion: command.expectedVersion,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        sendDeletionError(response, error);
      }
      return;
    }

    const download = /^\/downloads\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && download) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const downloadToken = request.headers["x-download-token"]?.toString();
      if (!downloadToken) {
        sendJson(response, 401, { error: { code: "download_authentication_required", message: "A Download Grant token is required." } });
        return;
      }
      try {
        const range = singleRange(request.headers.range);
        const result = await dependencies.platform.downloadArtifact({
          sessionToken,
          downloadGrantId: download[1]!,
          downloadToken,
          ...(range === undefined ? {} : { range }),
          context,
        });
        const headers: Record<string, string | number> = {
          "content-type": result.mediaType,
          "content-length": result.sizeBytes,
          "accept-ranges": "bytes",
          "cache-control": "no-store",
        };
        if (result.contentRange) headers["content-range"] = result.contentRange;
        response.writeHead(result.statusCode, headers);
        for await (const chunk of result.content) {
          if (!response.write(chunk)) await once(response, "drain");
        }
        response.end();
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && request.url === "/client/capabilities") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;

      try {
        const capabilities = await dependencies.platform.getClientCapabilities({
          sessionToken,
          context,
        });
        sendJson(response, 200, capabilities);
      } catch (error) {
        if (error instanceof AccessDeniedError) {
          sendAccessError(response, error);
        } else {
          sendJson(response, 503, {
            error: {
              code: "client_capabilities_unavailable",
              message: "Client capabilities are temporarily unavailable.",
            },
          });
        }
      }
      return;
    }

    if (request.method === "GET" && request.url === "/platform/status") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;

      try {
        const status = await dependencies.platform.getPlatformStatus({
          sessionToken,
          context,
        });
        sendJson(response, status.status === "ready" ? 200 : 503, status);
      } catch (error) {
        if (error instanceof AccessDeniedError) {
          sendAccessError(response, error);
          return;
        }
        sendJson(response, 503, {
          status: "not_ready",
          error: {
            code: "platform_status_unavailable",
            message: "Platform status is temporarily unavailable.",
          },
        });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/collections") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.listCollections({ sessionToken, context }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/collections") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readJson(request);
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("invalid_request");
        const body = raw as Record<string, unknown>;
        if (typeof body.name !== "string" || body.name.trim().length === 0) throw new Error("invalid_request");
        const receipt = await dependencies.platform.createCollection({
          sessionToken,
          idempotencyKey: commandKey,
          name: body.name.trim(),
          ...(body.description !== undefined ? { description: String(body.description) } : {}),
          context,
        });
        sendJson(response, 201, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid collection name is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const collectionMembershipPost = /^\/collections\/([^/]+)\/memberships$/.exec(pathname);
    if (request.method === "POST" && collectionMembershipPost) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readJson(request);
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("invalid_request");
        const body = raw as Record<string, unknown>;
        if (!isUuid(body.documentRevisionId)) throw new Error("invalid_request");
        if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) {
          throw new Error("invalid_request");
        }
        const receipt = await dependencies.platform.addDocumentToCollection({
          sessionToken,
          idempotencyKey: commandKey,
          collectionId: collectionMembershipPost[1]!,
          documentRevisionId: body.documentRevisionId as string,
          ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision as number } : {}),
          ...(body.embeddingSpace !== undefined ? { embeddingSpace: body.embeddingSpace as any } : {}),
          ...(body.lexicalSpace !== undefined ? { lexicalSpace: body.lexicalSpace as any } : {}),
          context,
        });
        sendJson(response, 201, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A valid document revision artifact ID is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const collectionMembershipDelete = /^\/collections\/([^/]+)\/memberships\/([^/]+)$/.exec(pathname);
    if (request.method === "DELETE" && collectionMembershipDelete) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readOptionalJson(request);
        const body = (typeof raw === "object" && raw !== null && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
        const queryExpectedRevision = url.searchParams.get("expectedRevision");
        const rawExpectedRevision = body.expectedRevision !== undefined
          ? body.expectedRevision
          : (queryExpectedRevision !== null ? Number(queryExpectedRevision) : undefined);
        let expectedRevision: number | undefined = undefined;
        if (rawExpectedRevision !== undefined) {
          if (!Number.isSafeInteger(rawExpectedRevision) || (rawExpectedRevision as number) < 0) {
            throw new Error("invalid_request");
          }
          expectedRevision = rawExpectedRevision as number;
        }
        const receipt = await dependencies.platform.removeDocumentFromCollection({
          sessionToken,
          idempotencyKey: commandKey,
          collectionId: collectionMembershipDelete[1]!,
          membershipId: collectionMembershipDelete[2]!,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "Invalid remove document request." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const collectionRebuildIndex = /^\/collections\/([^/]+)\/rebuild-index$/.exec(pathname);
    if (request.method === "POST" && collectionRebuildIndex) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readOptionalJson(request);
        const body = (typeof raw === "object" && raw !== null && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
        if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) {
          throw new Error("invalid_request");
        }
        const receipt = await dependencies.platform.rebuildCollectionIndex({
          sessionToken,
          idempotencyKey: commandKey,
          collectionId: collectionRebuildIndex[1]!,
          ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision as number } : {}),
          ...(body.embeddingSpace !== undefined ? { embeddingSpace: body.embeddingSpace as any } : {}),
          ...(body.lexicalSpace !== undefined ? { lexicalSpace: body.lexicalSpace as any } : {}),
          context,
        });
        sendJson(response, 202, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "Invalid rebuild index request." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const collectionReconcilePost = /^\/collections\/([^/]+)\/reconcile$/.exec(pathname);
    if (request.method === "POST" && collectionReconcilePost) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const receipt = await dependencies.platform.reconcileCollectionIndex({
          sessionToken,
          idempotencyKey: commandKey,
          collectionId: collectionReconcilePost[1]!,
          context,
        });
        sendJson(response, 200, receipt);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const collectionSearch = /^\/collections\/([^/]+)\/search$/.exec(pathname);
    if (request.method === "POST" && collectionSearch) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const abort = new AbortController();
      const cancel = () => { if (!response.writableEnded) abort.abort(); };
      response.once("close", cancel);
      try {
        const raw = await readJson(request);
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("invalid_request");
        const body = raw as Record<string, unknown>;
        if (typeof body.query !== "string" || body.query.trim().length === 0) throw new Error("invalid_request");
        if (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || (body.limit as number) < 1)) {
          throw new Error("invalid_request");
        }
        if (body.profile !== undefined && !["Fast", "Balanced", "Quality"].includes(body.profile as string)) {
          throw new Error("invalid_request");
        }
        if (body.mode !== undefined && !["vector", "lexical", "hybrid"].includes(body.mode as string)) {
          throw new Error("invalid_request");
        }
        if (body.enableRerank !== undefined && typeof body.enableRerank !== "boolean") {
          throw new Error("invalid_request");
        }
        if (body.minimumVectorScore !== undefined && (typeof body.minimumVectorScore !== "number"
          || !Number.isFinite(body.minimumVectorScore) || body.minimumVectorScore < -1
          || body.minimumVectorScore > 1 || body.mode === "lexical")) {
          throw new Error("invalid_request");
        }
        if (body.requireCurrent !== undefined && typeof body.requireCurrent !== "boolean") {
          throw new Error("invalid_request");
        }
        const measured = await measureApiSearch(() => dependencies.platform.searchCollection({
          signal:abort.signal,
          sessionToken,
          collectionId: collectionSearch[1]!,
          query: (body.query as string).trim(),
          ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
          ...(body.profile !== undefined ? { profile: body.profile as any } : {}),
          ...(body.mode !== undefined ? { mode: body.mode as any } : {}),
          ...(body.enableRerank !== undefined ? { enableRerank: body.enableRerank as boolean } : {}),
          ...(body.minimumVectorScore !== undefined ? { minimumVectorScore: body.minimumVectorScore as number } : {}),
          ...(body.requireCurrent !== undefined ? { requireCurrent: body.requireCurrent as boolean } : {}),
          ...(body.embeddingSpace !== undefined ? { embeddingSpace: body.embeddingSpace as any } : {}),
          ...(body.lexicalSpace !== undefined ? { lexicalSpace: body.lexicalSpace as any } : {}),
          context,
        }));
        sendJson(response, 200, { ...measured.result, resourceMeasurement: measured.resourceMeasurement });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A non-empty query string is required." } });
        } else sendDomainError(response, error);
      } finally { response.removeListener("close", cancel); }
      return;
    }

    const collectionGet = /^\/collections\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && collectionGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const collection = await dependencies.platform.getCollection({
          sessionToken,
          collectionId: collectionGet[1]!,
          context,
        });
        sendJson(response, 200, collection);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/experiments") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        // A pinned full Acceptance Corpus carries references, segments and protocols.
        const body = (await readJson(request, 256 * 1_024)) as Record<string, unknown>;
        const result = await dependencies.platform.createExperiment({
          sessionToken,
          idempotencyKey: commandKey,
          manifest: body.manifest ?? body,
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof Error && error.message === "request_too_large") {
          sendJson(response, 413, { error: { code: "payload_too_large", message: "Experiment manifest exceeds 256 KiB." } });
        } else if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const experimentStart = /^\/experiments\/([^/]+)\/start$/.exec(pathname);
    if (request.method === "POST" && experimentStart) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const result = await dependencies.platform.startExperiment({
          sessionToken,
          idempotencyKey: commandKey,
          experimentId: experimentStart[1]!,
          context,
        });
        sendJson(response, 200, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const experimentCancel = /^\/experiments\/([^/]+)\/cancel$/.exec(pathname);
    if (request.method === "POST" && experimentCancel) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = (await readJson(request).catch(() => ({}))) as Record<string, unknown>;
        const result = await dependencies.platform.cancelExperiment({
          sessionToken,
          idempotencyKey: commandKey,
          experimentId: experimentCancel[1]!,
          ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
          context,
        });
        sendJson(response, 200, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const createManualReview = /^\/experiments\/([^/]+)\/manual-reviews$/.exec(pathname);
    const manualReviewGet = /^\/manual-reviews\/([^/]+)(?:\/items\/([^/]+))?$/.exec(pathname);
    const manualJudgmentPost = /^\/manual-reviews\/([^/]+)\/judgments$/.exec(pathname);
    if ((request.method === "POST" && (createManualReview || manualJudgmentPost)) || (request.method === "GET" && manualReviewGet)) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        if (request.method === "GET") {
          sendJson(response, 200, await dependencies.platform.getManualReview({ sessionToken, ...listPageRequest(url), reviewId: manualReviewGet![1]!,
            ...(manualReviewGet![2] ? { itemId: manualReviewGet![2] } : {}), context }));
        } else {
          const commandKey = idempotencyKey(request, response);
          if (!commandKey) return;
          const body = await readJson(request) as Record<string, unknown>;
          const result = createManualReview
            ? await dependencies.platform.createManualReview({ sessionToken, idempotencyKey: commandKey,
              experimentId: createManualReview[1]!, protocol: body?.protocol, context })
            : await dependencies.platform.recordManualJudgment({ sessionToken, idempotencyKey: commandKey,
              reviewId: manualJudgmentPost![1]!, judgment: body?.judgment, context });
          sendJson(response, 201, result);
        }
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const experimentSelections = /^\/experiments\/([^/]+)\/selections$/.exec(pathname);
    if (request.method === "POST" && pathname === "/promotion-proposals") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as Record<string, unknown>;
        if (!body || typeof body.selectionId !== "string") throw new Error("invalid_request");
        const result = await dependencies.platform.createPromotionProposal({
          sessionToken, idempotencyKey: commandKey, selectionId: body.selectionId,
          policy: body.policy as import("../experiments/promotion.js").PromotionPolicy,
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A Result Selection and Promotion Policy are required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const promotionApply = /^\/promotion-proposals\/([^/]+)\/apply$/.exec(pathname);
    if (request.method === "POST" && promotionApply) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as Record<string, unknown>;
        if (!body || (body.scope !== "Owner" && body.scope !== "Platform")
          || !Number.isSafeInteger(body.expectedRevision) || typeof body.reason !== "string"
          || body.confirmed !== true || (body.overrideReason !== undefined && typeof body.overrideReason !== "string")) {
          throw new Error("invalid_request");
        }
        const result = await dependencies.platform.applyPromotion({
          sessionToken, idempotencyKey: commandKey, proposalId: promotionApply[1]!,
          scope: body.scope, expectedRevision: body.expectedRevision as number,
          reason: body.reason, confirmed: true,
          ...(typeof body.overrideReason === "string" ? { overrideReason: body.overrideReason } : {}),
          context,
        });
        sendJson(response, 200, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "An explicitly confirmed default change is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const promotionGet = /^\/promotion-proposals\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && promotionGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getPromotionProposal({
          sessionToken, proposalId: promotionGet[1]!, context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const corpusRevisionGet = /^\/corpora\/([^/]+)\/revisions(?:\/([^/]+))?$/.exec(pathname);
    if (request.method === "GET" && corpusRevisionGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getCorpusRevision({
          sessionToken, corpusId: corpusRevisionGet[1]!,
          ...(corpusRevisionGet[2] ? { revision: corpusRevisionGet[2] } : {}),
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const corpusCaseRegister = /^\/corpora\/([^/]+)\/revisions\/([^/]+)\/cases\/([^/]+)$/.exec(pathname);
    if (request.method === "POST" && corpusCaseRegister) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as Record<string, unknown>;
        if (!body || typeof body.inputArtifactId !== "string") throw new Error("invalid_request");
        sendJson(response, 201, await dependencies.platform.registerCorpusCase({
          sessionToken, idempotencyKey: commandKey, corpusId: corpusCaseRegister[1]!,
          revision: corpusCaseRegister[2]!, caseId: corpusCaseRegister[3]!,
          inputArtifactId: body.inputArtifactId,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "An inputArtifactId is required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/corpus-reports") {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as Record<string, unknown>;
        if (!body || typeof body.corpusId !== "string" || typeof body.revision !== "string"
          || typeof body.experimentId !== "string"
          || (body.adjudicationSourceReportId !== undefined
            && (typeof body.adjudicationSourceReportId !== "string" || !body.adjudicationSourceReportId.trim()))) {
          throw new Error("invalid_request");
        }
        sendJson(response, 201, await dependencies.platform.createCorpusReport({
          sessionToken, idempotencyKey: commandKey, corpusId: body.corpusId, revision: body.revision,
          experimentId: body.experimentId,
          ...(typeof body.adjudicationSourceReportId === "string"
            ? { adjudicationSourceReportId: body.adjudicationSourceReportId } : {}),
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A corpusId, revision and experimentId are required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const corpusReportPublish = /^\/corpus-reports\/([^/]+)\/publish$/.exec(pathname);
    if (request.method === "POST" && corpusReportPublish) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as Record<string, unknown>;
        if (!body || typeof body.reviewRationale !== "string" || !body.reviewRationale.trim()) {
          throw new Error("invalid_request");
        }
        sendJson(response, 200, await dependencies.platform.publishCorpusReport({
          sessionToken, idempotencyKey: commandKey, reportId: corpusReportPublish[1]!,
          reviewRationale: body.reviewRationale,
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "A reviewRationale is required." } });
        }
        else sendDomainError(response, error);
      }
      return;
    }

    const corpusAdjudication = /^\/corpus-reports\/([^/]+)\/adjudications$/.exec(pathname);
    if (request.method === "POST" && corpusAdjudication) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = await readJson(request) as Record<string, unknown>;
        const decision = body?.decision;
        if (!body || typeof body.anomalyId !== "string" || typeof decision !== "string"
          || typeof body.rationale !== "string" || decision.trim() === "") throw new Error("invalid_request");
        sendJson(response, 201, await dependencies.platform.recordCaseAdjudication({
          sessionToken, idempotencyKey: commandKey, reportId: corpusAdjudication[1]!,
          anomalyId: body.anomalyId,
          decision: decision as import("../experiments/corpus.js").CorpusAdjudicationDecision,
          rationale: body.rationale,
          ...(typeof body.resultingCorpusRevision === "string" ? { resultingCorpusRevision: body.resultingCorpusRevision } : {}),
          ...(typeof body.supersedesAdjudicationId === "string" ? { supersedesAdjudicationId: body.supersedesAdjudicationId } : {}),
          context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else if (error instanceof SyntaxError || (error instanceof Error && error.message === "invalid_request")) {
          sendJson(response, 400, { error: { code: "invalid_request", message: "An anomalyId, decision and rationale are required." } });
        } else sendDomainError(response, error);
      }
      return;
    }

    const corpusReportGet = /^\/corpus-reports\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && corpusReportGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        sendJson(response, 200, await dependencies.platform.getCorpusReport({
          sessionToken, reportId: corpusReportGet[1]!, context,
        }));
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && experimentSelections) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = (await readJson(request)) as Record<string, unknown>;
        const result = await dependencies.platform.createResultSelection({
          sessionToken,
          idempotencyKey: commandKey,
          experimentId: experimentSelections[1]!,
          ...(typeof body.trialId === "string" ? { trialId: body.trialId } : {}),
          variantId: String(body.variantId ?? ""),
          ...(typeof body.caseId === "string" ? { caseId: body.caseId } : {}),
          artifactId: String(body.artifactId ?? ""),
          ...(typeof body.workflowOutputName === "string" ? { workflowOutputName: body.workflowOutputName } : {}),
          targetPurpose: String(body.targetPurpose ?? ""),
          reason: String(body.reason ?? ""),
          ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && experimentSelections) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const selections = await dependencies.platform.getResultSelections({
          sessionToken,
          ...listPageRequest(url),
          experimentId: experimentSelections[1]!,
          context,
        });
        sendJson(response, 200, { selections: selections.items, nextCursor: selections.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const experimentRecommendations = /^\/experiments\/([^/]+)\/recommendations$/.exec(pathname);
    const experimentRecommendationGet = /^\/experiments\/([^/]+)\/recommendations\/([^/]+)$/.exec(pathname);

    if (request.method === "POST" && experimentRecommendations && dependencies.platform.createSelectionRecommendation) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const raw = await readJson(request);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new ExperimentError("invalid_artifact", "A structured Selection Recommendation is required.");
        }
        const body = raw as Record<string, unknown>;
        if ("caseId" in body && typeof body.caseId !== "string") {
          throw new ExperimentError("invalid_artifact", "Recommendation caseId must be a string.");
        }
        const result = await dependencies.platform.createSelectionRecommendation({
          sessionToken,
          idempotencyKey: commandKey,
          experimentId: experimentRecommendations[1]!,
          ...(typeof body.trialId === "string" ? { trialId: body.trialId } : {}),
          ...(typeof body.caseId === "string" ? { caseId: body.caseId } : {}),
          variantId: String(body.variantId ?? ""),
          artifactId: String(body.artifactId ?? ""),
          targetPurpose: String(body.targetPurpose ?? ""),
          reason: String(body.reason ?? ""),
          ...(body.metrics && typeof body.metrics === "object" ? { metrics: body.metrics as Record<string, number> } : {}),
          ...(typeof body.confidence === "number" ? { confidence: body.confidence } : {}),
          ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && experimentRecommendations && dependencies.platform.getSelectionRecommendations) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const recommendations = await dependencies.platform.getSelectionRecommendations({
          sessionToken,
          ...listPageRequest(url),
          experimentId: experimentRecommendations[1]!,
          context,
        });
        sendJson(response, 200, { recommendations: recommendations.items, nextCursor: recommendations.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && experimentRecommendationGet && dependencies.platform.getSelectionRecommendation) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const recommendation = await dependencies.platform.getSelectionRecommendation({
          sessionToken,
          experimentId: experimentRecommendationGet[1]!,
          recommendationId: experimentRecommendationGet[2]!,
          context,
        });
        sendJson(response, 200, recommendation);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const ownerActionRequestsMatch = /^\/owner-action-requests$/.exec(pathname);
    const ownerActionRequestGetMatch = /^\/owner-action-requests\/([^/]+)$/.exec(pathname);

    if (request.method === "POST" && ownerActionRequestsMatch && dependencies.platform.createOwnerActionRequest) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      try {
        const body = (await readJson(request)) as Record<string, unknown>;
        const result = await dependencies.platform.createOwnerActionRequest({
          sessionToken,
          idempotencyKey: commandKey,
          actionType: String(body.actionType ?? ""),
          targetResource: String(body.targetResource ?? ""),
          proposedChange: (body.proposedChange && typeof body.proposedChange === "object" ? body.proposedChange : {}) as Record<string, unknown>,
          reason: String(body.reason ?? ""),
          ...(body.metadata && typeof body.metadata === "object" ? { metadata: body.metadata as Record<string, unknown> } : {}),
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && ownerActionRequestsMatch && dependencies.platform.listOwnerActionRequests) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const requests = await dependencies.platform.listOwnerActionRequests({
          sessionToken,
          ...listPageRequest(url),
          ...(url.searchParams.has("status") ? { status: url.searchParams.get("status")! } : {}),
          context,
        });
        sendJson(response, 200, { requests: requests.items, nextCursor: requests.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && ownerActionRequestGetMatch && dependencies.platform.getOwnerActionRequest) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const actionReq = await dependencies.platform.getOwnerActionRequest({
          sessionToken,
          requestId: ownerActionRequestGetMatch[1]!,
          context,
        });
        sendJson(response, 200, actionReq);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const experimentGet = /^\/experiments\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && experimentGet) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const experiment = await dependencies.platform.getExperiment({
          sessionToken,
          ...listPageRequest(url),
          experimentId: experimentGet[1]!,
          context,
        });
        sendJson(response, 200, experiment);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/backups" && dependencies.platform.createBackup) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      let body: { recoveryKey?: string };
      try {
        const parsed = await readJson(request);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
          || Object.keys(parsed).some((key) => key !== "recoveryKey")) throw new Error("invalid_request");
        const candidate = parsed as { recoveryKey?: unknown };
        if (candidate.recoveryKey !== undefined
          && (typeof candidate.recoveryKey !== "string" || !/^[a-f0-9]{64}$/i.test(candidate.recoveryKey))) {
          throw new Error("invalid_request");
        }
        body = candidate as { recoveryKey?: string };
      } catch {
        sendJson(response, 400, { error: { code: "invalid_request", message: "A JSON object with an optional 64-character hexadecimal recovery key is required." } });
        return;
      }
      try {
        const result = await dependencies.platform.createBackup({
          sessionToken,
          idempotencyKey: commandKey,
          ...(body.recoveryKey ? { recoveryKey: body.recoveryKey } : {}),
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && pathname === "/backups" && dependencies.platform.listBackups) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const backups = await dependencies.platform.listBackups({
          sessionToken,
          ...listPageRequest(url),
          context,
        });
        sendJson(response, 200, { backups: backups.items, nextCursor: backups.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const backupGetMatch = /^\/backups\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && backupGetMatch && dependencies.platform.getBackup) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const backup = await dependencies.platform.getBackup({
          sessionToken,
          backupId: backupGetMatch[1]!,
          context,
        });
        sendJson(response, 200, backup);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const backupRestoreMatch = /^\/backups\/([^/]+)\/restore$/.exec(pathname);
    if (request.method === "POST" && backupRestoreMatch && dependencies.platform.restoreBackup) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      let body: { recoveryKey?: string; backupDirectory?: string } = {};
      try {
        const parsed = await readJson(request);
        if (parsed !== undefined && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
          throw new Error("invalid_request");
        }
        if (parsed && typeof parsed === "object") {
          const candidate = parsed as { recoveryKey?: unknown; backupDirectory?: unknown };
          if (candidate.recoveryKey !== undefined
            && (typeof candidate.recoveryKey !== "string" || !/^[a-f0-9]{64}$/i.test(candidate.recoveryKey))) {
            throw new Error("invalid_request");
          }
          if (candidate.backupDirectory !== undefined && typeof candidate.backupDirectory !== "string") {
            throw new Error("invalid_request");
          }
          body = candidate as typeof body;
        }
      } catch {
        sendJson(response, 400, { error: { code: "invalid_request", message: "A valid JSON object is required." } });
        return;
      }
      try {
        const result = await dependencies.platform.restoreBackup({
          sessionToken,
          idempotencyKey: commandKey,
          backupId: backupRestoreMatch[1]!,
          ...(body.backupDirectory ? { backupDirectory: body.backupDirectory } : {}),
          ...(body.recoveryKey ? { recoveryKey: body.recoveryKey } : {}),
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "POST" && pathname === "/restores" && dependencies.platform.restoreBackup) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      const commandKey = idempotencyKey(request, response);
      if (!commandKey) return;
      let body: { backupId?: string; backupDirectory?: string; recoveryKey?: string } = {};
      try {
        const parsed = await readJson(request);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("invalid_request");
        }
        const candidate = parsed as { backupId?: unknown; backupDirectory?: unknown; recoveryKey?: unknown };
        if (candidate.backupId !== undefined && typeof candidate.backupId !== "string") throw new Error("invalid_request");
        if (candidate.backupDirectory !== undefined && typeof candidate.backupDirectory !== "string") throw new Error("invalid_request");
        if (candidate.recoveryKey !== undefined
          && (typeof candidate.recoveryKey !== "string" || !/^[a-f0-9]{64}$/i.test(candidate.recoveryKey))) {
          throw new Error("invalid_request");
        }
        body = candidate as typeof body;
      } catch {
        sendJson(response, 400, { error: { code: "invalid_request", message: "A valid JSON object is required." } });
        return;
      }
      try {
        const result = await dependencies.platform.restoreBackup({
          sessionToken,
          idempotencyKey: commandKey,
          ...(body.backupId ? { backupId: body.backupId } : {}),
          ...(body.backupDirectory ? { backupDirectory: body.backupDirectory } : {}),
          ...(body.recoveryKey ? { recoveryKey: body.recoveryKey } : {}),
          context,
        });
        sendJson(response, 201, result);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && pathname === "/restores" && dependencies.platform.listRestores) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const restores = await dependencies.platform.listRestores({
          sessionToken,
          ...listPageRequest(url),
          context,
        });
        sendJson(response, 200, { restores: restores.items, nextCursor: restores.nextCursor });
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    const restoreGetMatch = /^\/restores\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && restoreGetMatch && dependencies.platform.getRestore) {
      const sessionToken = ownerSessionToken(request.headers.authorization, response);
      if (!sessionToken) return;
      try {
        const restore = await dependencies.platform.getRestore({
          sessionToken,
          restoreId: restoreGetMatch[1]!,
          context,
        });
        sendJson(response, 200, restore);
      } catch (error) {
        if (error instanceof AccessDeniedError) sendAccessError(response, error);
        else sendDomainError(response, error);
      }
      return;
    }

    if (request.method === "GET" && request.url === "/health") {
      try {
        const status = await dependencies.queryHealth();
        sendJson(response, status.status === "ready" ? 200 : 503, { status: status.status });
      } catch {
        sendJson(response, 503, { status: "not_ready" });
      }
      return;
    }

    sendJson(response, 404, {
      error: { code: "not_found", message: "Resource not found." },
    });
  });
}
