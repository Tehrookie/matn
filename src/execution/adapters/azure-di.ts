import { providerOperationTimeouts } from "../timeouts.js";
import { createHash } from "node:crypto";
import { azureApiVersion, estimatedMaximumCost, type AzureDestination } from "../azure-config.js";
import { validateDocumentIr, type DocumentIr, type DocumentElement, type DocumentRegion } from "../../documents/document-ir.js";
import type { AzureSubmissionStore } from "../azure-di-store.js";

const apiVersion = azureApiVersion;
const resultIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * A single outbound request is bounded. Without it a stalled endpoint holds the Job
 * Attempt open while the Worker keeps heartbeating its lease, so the delegated
 * Experiment never reaches a terminal state and every Workflow waiting on that gate
 * waits forever.
 */
const outboundRequestTimeoutMilliseconds = providerOperationTimeouts.azureRequestMilliseconds;

function boundedRequestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(outboundRequestTimeoutMilliseconds)]);
}

/**
 * A fixed classification of a failed submit. It never carries the response body, the
 * endpoint query, the subscription key, or the payload.
 */
function classifySubmitFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === "azure_secret_unavailable") return "credential_unavailable";
    if (error.name === "TimeoutError" || error.name === "AbortError") return "request_timed_out_or_cancelled";
    if (error.name === "TypeError") return "endpoint_unreachable";
    if (error.message === "azure_submit_unconfirmed") return "submit_unconfirmed";
    if (error.message === "azure_disclosure_revoked") return "disclosure_revoked";
  }
  return "submit_failed";
}

type AzurePage = { pageNumber: number; width: number; height: number; lines?: Array<{
  content: string; polygon?: number[]; spans?: Array<{ offset: number; length: number }>;
}> };
type AzureResult = { apiVersion: string; modelId: string; pages: AzurePage[];
  paragraphs?: Array<{ content: string; role?: string; spans?: Array<{ offset: number; length: number }>;
    boundingRegions?: Array<{ pageNumber: number; polygon?: number[] }> }>;
  tables?: Array<{ caption?: { content: string; boundingRegions?: Array<{ pageNumber: number; polygon?: number[] }> }; rowCount: number; columnCount: number; cells: Array<{
    rowIndex: number; columnIndex: number; rowSpan?: number; columnSpan?: number; content: string;
    boundingRegions?: Array<{ pageNumber: number; polygon?: number[] }>;
  }>; spans?: Array<{ offset: number; length: number }>;
    boundingRegions?: Array<{ pageNumber: number; polygon?: number[] }> }>;
};

function direction(text: string): "LTR" | "RTL" | "Neutral" {
  if (/[\u0590-\u08ff]/u.test(text)) return "RTL";
  if (/[A-Za-z]/.test(text)) return "LTR";
  return "Neutral";
}

function geometry(polygon: number[] | undefined, page: AzurePage): Pick<DocumentRegion, "bounds" | "polygon" | "geometry"> {
  if (polygon === undefined) return {};
  if (!Array.isArray(polygon) || polygon.length < 6 || polygon.length % 2 !== 0
    || polygon.some((coordinate, index) => !Number.isFinite(coordinate) || coordinate < 0
      || coordinate > (index % 2 === 0 ? page.width : page.height))) throw new Error("azure_result_invalid");
  const points = Array.from({ length: polygon.length / 2 }, (_, index) => ({ x: polygon[index * 2]!, y: polygon[index * 2 + 1]! }));
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { bounds: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }, polygon: points, geometry: "Trusted" };
}

export function normalizeAzureResult(raw: AzureResult): DocumentIr {
  if (raw.apiVersion !== apiVersion || !["prebuilt-read", "prebuilt-layout"].includes(raw.modelId)
    || !Array.isArray(raw.pages) || raw.pages.length === 0 || raw.pages.length > 2000) {
    throw new Error("azure_result_invalid");
  }
  const pages = raw.pages.map((page, index) => {
    if (page.pageNumber !== index + 1 || !Number.isFinite(page.width) || !Number.isFinite(page.height)
      || page.width <= 0 || page.height <= 0) throw new Error("azure_result_invalid");
    return { index: index + 1, width: page.width, height: page.height, readingOrder: [] as string[] };
  });
  const elements: DocumentElement[] = [];
  const regions: DocumentRegion[] = [];
  const relations: NonNullable<DocumentIr["relations"]> = [];
  type Location = { pageNumber: number; polygon?: number[] | undefined };
  const append = (locations: Location[], content: string, kind: DocumentElement["kind"],
    table?: DocumentElement["table"]) => {
    if (!content.trim() && !table) return;
    if (locations.some(location => !raw.pages[location.pageNumber - 1])) throw new Error("azure_result_invalid");
    const validLocations = locations;
    if (validLocations.length === 0) return;
    const elementId = `azure-element-${elements.length + 1}`;
    const regionIds = validLocations.map((_, index) => `azure-region-${regions.length + index + 1}`);
    const element: DocumentElement = {
      id: elementId, kind,
      textRuns: content ? [{ text: content, source: "OCR", direction: direction(content), regionId: regionIds[0]! }] : [],
      regionIds,
      ...(table ? { table: { ...table, rowRegionIds: table.rowRegionIds.map(page => {
        const index = validLocations.findIndex(l => l.pageNumber === Number(page));
        if (index < 0) throw new Error("azure_table_page_unknown");
        return regionIds[index]!;
      }) } } : {}),
    };
    elements.push(element);
    for (const [index, location] of validLocations.entries()) {
      const page = raw.pages[location.pageNumber - 1]!;
      regions.push({ id: regionIds[index]!, elementId, pageIndex: location.pageNumber,
        ...geometry(location.polygon, page) });
      pages[location.pageNumber - 1]!.readingOrder.push(regionIds[index]!);
    }
    return element;
  };
  const ordered: Array<{ locations: Location[]; offset: number; ordinal: number; content: string;
    kind: DocumentElement["kind"]; table?: DocumentElement["table"]; caption?: { content: string; boundingRegions?: Location[] } }> = [];
  const tableSpans = raw.modelId === "prebuilt-layout"
    ? (raw.tables ?? []).flatMap((table) => table.spans ?? []) : [];
  for (const [ordinal, paragraph] of (raw.paragraphs ?? []).entries()) {
    const locations = paragraph.boundingRegions ?? [];
    const offset = paragraph.spans?.[0]?.offset;
    if (offset !== undefined && tableSpans.some((span) =>
      offset >= span.offset && offset < span.offset + span.length)) continue;
    if (locations.length) ordered.push({ locations, content: paragraph.content,
      kind: paragraph.role === "title" || paragraph.role === "sectionHeading" ? "Heading" : "Paragraph",
      offset: offset ?? ordinal, ordinal });
  }
  if (ordered.length === 0) for (const page of raw.pages) for (const [ordinal, line] of (page.lines ?? []).entries()) {
    ordered.push({ locations: [{ pageNumber: page.pageNumber, polygon: line.polygon }],
      content: line.content, kind: "Paragraph", offset: line.spans?.[0]?.offset ?? ordinal, ordinal });
  }
  if (raw.modelId === "prebuilt-layout") for (const [ordinal, table] of (raw.tables ?? []).entries()) {
    const locations = table.boundingRegions ?? [];
    if (!locations.length || !Number.isSafeInteger(table.rowCount) || !Number.isSafeInteger(table.columnCount)
      || table.rowCount < 1 || table.columnCount < 1) throw new Error("azure_result_invalid");
    if (table.rowCount * table.columnCount > 1_000_000) throw new Error("azure_table_too_large");
    const rows: NonNullable<DocumentElement["table"]>["rows"] = Array.from({ length: table.rowCount }, () => []);
    const rowPages: Array<number | undefined> = Array.from({ length: table.rowCount });
    for (const cell of table.cells ?? []) {
      if (!Number.isSafeInteger(cell.rowIndex) || !Number.isSafeInteger(cell.columnIndex)
        || !rows[cell.rowIndex] || typeof cell.content !== "string") throw new Error("azure_result_invalid");
      if (cell.boundingRegions?.some(location => !Number.isSafeInteger(location.pageNumber) || !raw.pages[location.pageNumber - 1])) throw new Error("azure_result_invalid");
      const pageNumbers = [...new Set((cell.boundingRegions ?? []).map(l => l.pageNumber))];
      if (pageNumbers.length > 1) throw new Error("azure_table_page_unknown");
      const page = pageNumbers[0] ?? (locations.length === 1 ? locations[0]!.pageNumber : undefined);
      if (page === undefined || !raw.pages[page - 1]) throw new Error("azure_table_page_unknown");
      const rowSpan = cell.rowSpan ?? 1, columnSpan = cell.columnSpan ?? 1;
      if (!Number.isSafeInteger(rowSpan) || rowSpan < 1 || cell.rowIndex + rowSpan > rows.length) throw new Error("azure_result_invalid");
      for (let r = cell.rowIndex; r < cell.rowIndex + rowSpan; r++) {
        if (rowPages[r] !== undefined && rowPages[r] !== page) throw new Error("azure_table_page_unknown");
        rowPages[r] = page;
      }
      rows[cell.rowIndex]!.push({ ...(cell.content ? { kind: "Text", text: cell.content } : { kind: "Blank" }),
        row: cell.rowIndex, column: cell.columnIndex, rowSpan, columnSpan,
        ...geometry(cell.boundingRegions?.[0]?.polygon, raw.pages[page - 1]!) });
    }
    if (rowPages.some(page => page === undefined)) throw new Error("azure_table_page_unknown");
    const content = table.cells.map(c => c.content).filter(Boolean).join(" ");
    ordered.push({ locations, content, kind: "Table",
      offset: table.spans?.[0]?.offset ?? ordinal, ordinal,
      ...(table.caption ? { caption: table.caption } : {}),
      table: { columns: table.columnCount, rows, rowRegionIds: rowPages.map(String) } });
  }
  ordered.sort((a, b) => a.offset - b.offset || a.ordinal - b.ordinal);
  for (const item of ordered) {
    const element = append(item.locations, item.content, item.kind, item.table);
    if (element && item.caption?.content) {
      if (!item.caption.boundingRegions?.length && item.locations.length !== 1) throw new Error("azure_caption_page_unknown");
      const caption = append(item.caption.boundingRegions ?? item.locations.map(l => ({ pageNumber: l.pageNumber })), item.caption.content, "Paragraph");
      if (caption) relations.push({ id: `caption-${caption.id}`, type: "CaptionOf", fromElementId: caption.id, toElementId: element.id });
    }
  }
  return validateDocumentIr({ schemaVersion: "document-ir-v3", pages, elements, regions, relations });
}

async function limitedJson(response: Response): Promise<unknown> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (contentLength > 50 * 1024 * 1024) throw new Error("azure_result_too_large");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 50 * 1024 * 1024) throw new Error("azure_result_too_large");
  return JSON.parse(bytes.toString("utf8"));
}

export async function runAzureDocument(input: {
  store: AzureSubmissionStore;
  destination: AzureDestination;
  resolveSecret: () => string;
  operationRunId: string;
  pdf: Uint8Array;
  expectedPageCount?: number;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ rawEvidence: unknown; documentIr: DocumentIr }> {
  const { store, operationRunId } = input;
  const permission = await store.approvedPlan(operationRunId);
  if (!permission) throw new Error("azure_disclosure_not_approved");
  const plan = permission.plan;
  const current = input.destination;
  if (current.endpoint !== plan.destination || current.region !== plan.region
    || plan.metadata.apiVersion !== apiVersion || input.pdf.byteLength !== plan.payload.sizeBytes
    || createHash("sha256").update(input.pdf).digest("hex") !== plan.payload.sha256
    || plan.operationRunId !== operationRunId || plan.providerRevision !== permission.providerRevision
    || plan.metadata.modelId !== permission.modelId
    || plan.estimatedMaximumCost.costModelRevision !== current.costModelRevision
    || plan.estimatedMaximumCost.maximumPages !== 2000
    || plan.estimatedMaximumCost.amount !== estimatedMaximumCost(current.costPerPage)) {
    throw new Error("azure_plan_mismatch");
  }
  const request = input.fetchImpl ?? fetch;
  const base = `${plan.destination}/documentintelligence/documentModels/${plan.metadata.modelId}`;
  let resultId = permission.resultId;
  if (!resultId) {
    let submitHttpStatus: number | null = null;
    try {
      const response = await store.withAuthorizedRequest(operationRunId, "Submit", async () => {
        if (!await store.reserve(operationRunId)) throw new Error("azure_submit_outcome_ambiguous");
        // Recorded before the key is resolved, so an attempt is durable even when the
        // Worker holds no credential: the attempt and its authorization are evidence,
        // while whether a request was ever issued depends on the credential.
        await store.audit(operationRunId, "SubmitAttempt", { sizeBytes: input.pdf.byteLength });
        return request(`${base}:analyze?api-version=${apiVersion}`, {
          method: "POST", headers: { "Ocp-Apim-Subscription-Key": input.resolveSecret(),
            "Content-Type": "application/pdf" },
          body: Buffer.from(input.pdf), signal: boundedRequestSignal(input.signal), redirect: "error",
        });
      });
      submitHttpStatus = response.status;
      const location = response.headers.get("operation-location");
      const expected = `${base}/analyzeResults/`;
      if (response.status !== 202 || !location?.startsWith(expected)) throw new Error("azure_submit_unconfirmed");
      const parsed = new URL(location);
      if (parsed.origin !== plan.destination || parsed.searchParams.get("api-version") !== apiVersion
        || parsed.searchParams.size !== 1) throw new Error("azure_submit_unconfirmed");
      resultId = parsed.pathname.slice(new URL(expected).pathname.length);
      if (!resultIdPattern.test(resultId)) throw new Error("azure_submit_unconfirmed");
      await store.submitted(operationRunId, resultId);
      await store.audit(operationRunId, "SubmitAccepted", { resultId });
    } catch (error) {
      if (error instanceof Error && ["azure_disclosure_revoked", "azure_submit_outcome_ambiguous"]
        .includes(error.message)) throw error;
      await store.ambiguous(operationRunId);
      await store.usage(operationRunId, { status: "Unknown", pages: null, billedCostUsd: null });
      // The status and a classified reason are recorded so an Operator can tell a
      // rejected disclosure from an unreachable endpoint. The response body, the
      // subscription key, and the payload never reach the audit trail.
      await store.audit(operationRunId, "SubmitAmbiguous", {
        httpStatus: submitHttpStatus,
        reason: classifySubmitFailure(error),
      });
      throw new Error("azure_submit_outcome_ambiguous");
    }
  }
  if (!resultId || !resultIdPattern.test(resultId)) throw new Error("azure_submit_outcome_ambiguous");
  const resultUrl = `${base}/analyzeResults/${resultId}?api-version=${apiVersion}`;
  let usageRecorded = false;
  try {
    const deadline = Date.now() + providerOperationTimeouts.azureOperationMilliseconds;
    while (Date.now() < deadline) {
      if (input.signal.aborted) throw new Error("azure_poll_cancelled");
      const response = await store.withAuthorizedRequest(operationRunId, "Fetch", () =>
        request(resultUrl, { headers: { "Ocp-Apim-Subscription-Key": input.resolveSecret() },
          signal: boundedRequestSignal(input.signal), redirect: "error" }));
      if (response.status !== 200) throw new Error("azure_poll_failed");
      const result = await limitedJson(response) as { status?: string; analyzeResult?: AzureResult };
      if (result.status === "succeeded" && result.analyzeResult) {
        if (!await store.authorizeRequest(operationRunId, "Publish"))
          throw new Error("azure_disclosure_revoked");
        await store.audit(operationRunId, "Fetch", { resultId });
        const pages = Array.isArray(result.analyzeResult.pages) ? result.analyzeResult.pages.length : null;
        await store.usage(operationRunId, { status: "Reported", pages,
          billedCostUsd: null, providerBillingAvailable: false });
        usageRecorded = true;
        const documentIr = normalizeAzureResult(result.analyzeResult);
        if (input.expectedPageCount !== undefined && (documentIr.pages.length !== input.expectedPageCount
          || documentIr.pages.some((page, index) => page.index !== index + 1))) {
          throw new Error("azure_incomplete_page_output");
        }
        await store.completed(operationRunId);
        return { rawEvidence: result, documentIr };
      }
      if (result.status === "failed") {
        await store.usage(operationRunId, { status: "Unknown", pages: null,
          billedCostUsd: null, providerBillingAvailable: false });
        usageRecorded = true;
        throw new Error("azure_analysis_failed");
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(new Error("azure_poll_cancelled")); };
        const timer = setTimeout(() => {
          input.signal.removeEventListener("abort", onAbort);
          resolve();
        }, 2000);
        input.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    throw new Error("azure_poll_timed_out");
  } finally {
    if (!usageRecorded) await store.usage(operationRunId, { status: "Unknown", pages: null,
      billedCostUsd: null, providerBillingAvailable: false });
    await store.cleanupPending(operationRunId);
    await deleteAzureResult({ store, operationRunId, resultId, plan, resolveSecret: input.resolveSecret,
      fetchImpl: request });
  }
}

async function deleteAzureResult(input: {
  store: AzureSubmissionStore; operationRunId: string; resultId: string;
  plan: { destination: string; metadata: { modelId: string; apiVersion: string } };
  resolveSecret: () => string; fetchImpl: typeof fetch;
}): Promise<void> {
  const { store, operationRunId, resultId, plan } = input;
  if (!resultIdPattern.test(resultId) || plan.metadata.apiVersion !== apiVersion) return;
  const resultUrl = `${plan.destination}/documentintelligence/documentModels/${plan.metadata.modelId}`
    + `/analyzeResults/${resultId}?api-version=${apiVersion}`;
  try {
    const response = await store.withAuthorizedRequest(operationRunId, "Delete", async () => {
      await store.audit(operationRunId, "DeleteAttempt", { resultId });
      return input.fetchImpl(resultUrl, { method: "DELETE",
        headers: { "Ocp-Apim-Subscription-Key": input.resolveSecret() }, redirect: "error",
        signal: AbortSignal.timeout(outboundRequestTimeoutMilliseconds) });
    });
    if (response.status !== 204 && response.status !== 404) throw new Error("azure_delete_failed");
    await store.deleted(operationRunId);
    await store.audit(operationRunId, "DeleteSucceeded", { resultId, status: response.status });
  } catch (error) {
    if (error instanceof Error && error.message === "azure_disclosure_revoked") return;
    await store.audit(operationRunId, "DeleteFailed", { resultId });
  }
}

export async function reconcileAzureDeletion(input: {
  store: AzureSubmissionStore; destination: AzureDestination; resolveSecret: () => string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const pending = await input.store.pendingDeletion();
  if (!pending) return false;
  if (pending.plan.destination !== input.destination.endpoint
    || pending.plan.region !== input.destination.region) throw new Error("azure_plan_mismatch");
  await input.store.usage(pending.operationRunId, { status: "Unknown", pages: null,
    billedCostUsd: null, providerBillingAvailable: false });
  await deleteAzureResult({ store: input.store, operationRunId: pending.operationRunId,
    resultId: pending.resultId, plan: pending.plan, resolveSecret: input.resolveSecret,
    fetchImpl: input.fetchImpl ?? fetch });
  return true;
}
