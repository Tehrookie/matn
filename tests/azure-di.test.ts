import { documentTableTextRows } from "../src/documents/document-ir.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { normalizeAzureResult, runAzureDocument, reconcileAzureDeletion } from "../src/execution/adapters/azure-di.js";
import type { AzureSubmissionStore } from "../src/infrastructure/azure-di.js";

const destination = { endpoint: "https://acceptance.cognitiveservices.azure.com",
  region: "acceptance-region", costPerPage: 0.01, costModelRevision: "acceptance-cost-v1" };

test("Azure Read returns legal Arabic Document IR with explicit page order", () => {
  const document = normalizeAzureResult({
    apiVersion: "2024-11-30", modelId: "prebuilt-read",
    pages: [{ pageNumber: 1, width: 8.5, height: 11, lines: [
      { content: "مرحبا بالعالم", polygon: [1, 1, 7, 1, 7, 2, 1, 2] },
    ] }],
  });
  assert.equal(document.pages[0]?.readingOrder[0], "azure-region-1");
  assert.equal(document.elements[0]?.textRuns[0]?.direction, "RTL");
  assert.deepEqual(document.regions[0]?.bounds, { x: 1, y: 1, width: 6, height: 1 });
});

test("Azure Layout maps table cells to legal Document IR", () => {
  const document = normalizeAzureResult({
    apiVersion: "2024-11-30", modelId: "prebuilt-layout",
    pages: [{ pageNumber: 1, width: 100, height: 100 }],
    tables: [{ rowCount: 2, columnCount: 2,
      boundingRegions: [{ pageNumber: 1, polygon: [0, 0, 20, 0, 20, 10, 0, 10] }],
      cells: [
        { rowIndex: 0, columnIndex: 0, content: "Name" },
        { rowIndex: 0, columnIndex: 1, content: "Value" },
        { rowIndex: 1, columnIndex: 0, content: "A" },
        { rowIndex: 1, columnIndex: 1, content: "1" },
      ] }],
  });
  assert.equal(document.elements[0]?.kind, "Table");
  assert.deepEqual(documentTableTextRows(document.elements[0]!.table!), [["Name", "Value"], ["A", "1"]]);
});

test("Azure Layout keeps the provider's text order around a table", () => {
  const document = normalizeAzureResult({
    apiVersion: "2024-11-30", modelId: "prebuilt-layout",
    pages: [{ pageNumber: 1, width: 100, height: 100 }],
    paragraphs: [
      { content: "After", spans: [{ offset: 40, length: 5 }],
        boundingRegions: [{ pageNumber: 1 }] },
      { content: "Before", spans: [{ offset: 0, length: 6 }],
        boundingRegions: [{ pageNumber: 1 }] },
    ],
    tables: [{ rowCount: 1, columnCount: 1,
      spans: [{ offset: 20, length: 4 }],
      boundingRegions: [{ pageNumber: 1 }],
      cells: [{ rowIndex: 0, columnIndex: 0, content: "Cell" }] }],
  });
  assert.deepEqual(document.elements.map((element) => element.textRuns[0]?.text),
    ["Before", "Cell", "After"]);
});

test("Azure adapter sends no bytes without a persisted approval", async () => {
  let sent = false;
  const store = { approvedPlan: async () => null } as unknown as AzureSubmissionStore;
  await assert.rejects(runAzureDocument({
    store, destination, resolveSecret: () => "test-key",
    operationRunId: "01990000-0000-7000-8000-0000000000c1",
    pdf: Buffer.from("%PDF-1.7"), signal: new AbortController().signal,
    fetchImpl: async () => { sent = true; throw new Error("network_unreachable"); },
  }), /azure_disclosure_not_approved/);
  assert.equal(sent, false);
});

test("Azure adapter never submits again after an ambiguous attempt", async () => {
  const pdf = Buffer.from("%PDF-1.7");
  let sent = false;
  const store = {
    authorizeRequest: async () => true,
    withAuthorizedRequest: async (_id: string, _action: string, request: () => Promise<unknown>) => request(),
    approvedPlan: async () => ({ resultId: null,
      providerRevision: "azure-di-read-2024-11-30-v1", modelId: "prebuilt-read",
      plan: { operationRunId: "01990000-0000-7000-8000-0000000000c1",
        providerRevision: "azure-di-read-2024-11-30-v1",
        destination: destination.endpoint, region: destination.region,
        estimatedMaximumCost: { costModelRevision: "acceptance-cost-v1", amount: 20, maximumPages: 2000 },
        metadata: { modelId: "prebuilt-read", apiVersion: "2024-11-30" },
        payload: { sizeBytes: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") } },
    }),
    reserve: async () => false,
  } as unknown as AzureSubmissionStore;
  await assert.rejects(runAzureDocument({ store, destination, resolveSecret: () => "test-key",
      operationRunId: "01990000-0000-7000-8000-0000000000c1", pdf,
      signal: new AbortController().signal,
      fetchImpl: async () => { sent = true; throw new Error("network_unreachable"); },
    }), /azure_submit_outcome_ambiguous/);
  assert.equal(sent, false);
});

test("Azure revocation after plan lookup still prevents secret access and submission", async () => {
  const pdf = Buffer.from("%PDF-1.7");
  const operationRunId = "01990000-0000-7000-8000-0000000000c1";
  let secrets = 0;
  let sends = 0;
  const store = {
    approvedPlan: async () => ({ resultId: null,
      providerRevision: "azure-di-read-2024-11-30-v1", modelId: "prebuilt-read",
      plan: { operationRunId, providerRevision: "azure-di-read-2024-11-30-v1",
        destination: destination.endpoint, region: destination.region,
        estimatedMaximumCost: { costModelRevision: "acceptance-cost-v1", amount: 20, maximumPages: 2000 },
        metadata: { modelId: "prebuilt-read", apiVersion: "2024-11-30" },
        payload: { sizeBytes: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") } },
    }),
    withAuthorizedRequest: async () => { throw new Error("azure_disclosure_revoked"); },
  } as unknown as AzureSubmissionStore;
  await assert.rejects(runAzureDocument({ store, destination, operationRunId, pdf,
    resolveSecret: () => { secrets++; return "test-key"; },
    signal: new AbortController().signal,
    fetchImpl: async () => { sends++; throw new Error("network_unreachable"); },
  }), /azure_disclosure_revoked/);
  assert.equal(secrets, 0);
  assert.equal(sends, 0);
});

test("Azure revocation before publication rejects the result", async () => {
  const pdf = Buffer.from("%PDF-1.7");
  const operationRunId = "01990000-0000-7000-8000-0000000000c1";
  const resultId = "01990000-0000-7000-8000-0000000000c2";
  let completed = false;
  const plan = {
    operationRunId,
    providerRevision: "azure-di-read-2024-11-30-v1",
    destination: destination.endpoint,
    region: destination.region,
    estimatedMaximumCost: { costModelRevision: "acceptance-cost-v1", amount: 20, maximumPages: 2000 },
    metadata: { modelId: "prebuilt-read", apiVersion: "2024-11-30" },
    payload: { sizeBytes: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") },
  };
  const store = {
    approvedPlan: async () => ({ resultId, providerRevision: plan.providerRevision,
      modelId: plan.metadata.modelId, plan }),
    withAuthorizedRequest: async (_id: string, action: string, request: () => Promise<unknown>) => {
      if (action === "Delete") throw new Error("azure_disclosure_revoked");
      return request();
    },
    authorizeRequest: async (_id: string, action: string) => action !== "Publish",
    audit: async () => undefined,
    usage: async () => undefined,
    cleanupPending: async () => undefined,
    completed: async () => { completed = true; },
  } as unknown as AzureSubmissionStore;
  await assert.rejects(runAzureDocument({
    store, destination, operationRunId, pdf, resolveSecret: () => "test-key",
    signal: new AbortController().signal,
    fetchImpl: async () => new Response(JSON.stringify({ status: "succeeded", analyzeResult: {
      apiVersion: "2024-11-30", modelId: "prebuilt-read",
      pages: [{ pageNumber: 1, width: 8.5, height: 11, lines: [{ content: "safe" }] }],
    } }), { status: 200, headers: { "content-type": "application/json" } }),
  }), /azure_disclosure_revoked/);
  assert.equal(completed, false);
});

test("Azure Layout retains every page region for a spanning element", () => {
  const document = normalizeAzureResult({ apiVersion: "2024-11-30", modelId: "prebuilt-layout",
    pages: [{ pageNumber: 1, width: 100, height: 100 }, { pageNumber: 2, width: 100, height: 100 }],
    paragraphs: [{ content: "Spanning paragraph", spans: [{ offset: 0, length: 18 }],
      boundingRegions: [{ pageNumber: 1 }, { pageNumber: 2 }] }] });
  assert.equal(document.elements[0]?.regionIds.length, 2);
  assert.deepEqual(document.regions.map((region) => region.pageIndex), [1, 2]);
  assert.deepEqual(document.pages.map((page) => page.readingOrder.length), [1, 1]);
});

test("Azure deletion reconciles a persisted remote result", async () => {
  const resultId = "01990000-0000-7000-8000-0000000000c2";
  const events: string[] = [];
  const store = {
    authorizeRequest: async () => true,
    withAuthorizedRequest: async (_id: string, _action: string, request: () => Promise<unknown>) => request(),
    pendingDeletion: async () => ({ operationRunId: "01990000-0000-7000-8000-0000000000c1", resultId,
      plan: { destination: destination.endpoint, region: destination.region,
        metadata: { modelId: "prebuilt-read", apiVersion: "2024-11-30" } } }),
    usage: async () => { events.push("Usage"); },
    audit: async (_id: string, event: string) => { events.push(event); },
    deleted: async () => { events.push("Deleted"); },
  } as unknown as AzureSubmissionStore;
  const result = await reconcileAzureDeletion({ store, destination, resolveSecret: () => "test-key",
    fetchImpl: async (_url, options) => { assert.equal(options?.method, "DELETE");
      return new Response(null, { status: 204 }); } });
  assert.equal(result, true);
  assert.deepEqual(events, ["Usage", "DeleteAttempt", "Deleted", "DeleteSucceeded"]);
});


test("Paid Azure sends all pages and rejects a partial provider result before publication", async () => {
  const pdf = Buffer.from("%PDF-1.7 paid integration");
  const operationRunId = "01990000-0000-7000-8000-0000000000c1";
  const resultId = "01990000-0000-7000-8000-0000000000c2";
  for (const returnedPages of [2, 3]) {
    let completed = false;
    let submitted = false;
    const plan = { operationRunId, providerRevision: "azure-di-read-2024-11-30-v1",
      destination: destination.endpoint, region: destination.region,
      estimatedMaximumCost: { costModelRevision: destination.costModelRevision, amount: 20, maximumPages: 2000 },
      metadata: { modelId: "prebuilt-read", apiVersion: "2024-11-30" },
      payload: { sizeBytes: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") } };
    const store = {
      approvedPlan: async () => ({ resultId: null, providerRevision: plan.providerRevision,
        modelId: plan.metadata.modelId, plan }),
      withAuthorizedRequest: async (_id: string, _action: string, action: () => Promise<unknown>) => action(),
      authorizeRequest: async () => true, reserve: async () => true,
      audit: async () => undefined, usage: async () => undefined, submitted: async () => undefined,
      cleanupPending: async () => undefined, deleted: async () => undefined,
      completed: async () => { completed = true; },
    } as unknown as AzureSubmissionStore;
    const run = runAzureDocument({ store, destination, operationRunId, pdf, expectedPageCount: 3,
      resolveSecret: () => "test-key", signal: new AbortController().signal,
      fetchImpl: async (url, options) => {
        if (options?.method === "POST") {
          assert.equal(new URL(String(url)).searchParams.has("pages"), false);
          assert.deepEqual(Buffer.from(options.body as Uint8Array), pdf);
          submitted = true;
          return new Response(null, { status: 202, headers: { "operation-location":
            `${destination.endpoint}/documentintelligence/documentModels/prebuilt-read/analyzeResults/${resultId}?api-version=2024-11-30` } });
        }
        if (options?.method === "DELETE") return new Response(null, { status: 204 });
        return new Response(JSON.stringify({ status: "succeeded", analyzeResult: {
          apiVersion: "2024-11-30", modelId: "prebuilt-read",
          pages: Array.from({ length: returnedPages }, (_, i) => ({ pageNumber: i + 1,
            width: 100, height: 100, lines: [{ content: `Page ${i + 1}` }] })),
        } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    if (returnedPages === 2) await assert.rejects(run, /azure_incomplete_page_output/);
    else assert.equal((await run).documentIr.pages.length, 3);
    assert.equal(submitted, true);
    assert.equal(completed, returnedPages === 3);
  }
});

test("Azure v3 keeps spans/polygons/explicit caption without inventing absent geometry", () => {
  const document = normalizeAzureResult({ apiVersion: "2024-11-30", modelId: "prebuilt-layout",
    pages: [{ pageNumber: 1, width: 100, height: 100 }],
    tables: [{ rowCount: 2, columnCount: 2, boundingRegions: [{ pageNumber: 1 }],
      caption: { content: "جدول المبيعات" },
      cells: [
        { rowIndex: 0, columnIndex: 0, columnSpan: 2, content: "عنوان", boundingRegions: [{ pageNumber: 1, polygon: [0,0,20,0,20,10,0,10] }] },
        { rowIndex: 1, columnIndex: 0, content: "البيان" },
        { rowIndex: 1, columnIndex: 1, content: "" },
      ] }],
  });
  assert.equal(document.schemaVersion, "document-ir-v3");
  const cell = document.elements[0]!.table!.rows[0]![0] as { columnSpan: number; polygon: unknown };
  assert.equal(cell.columnSpan, 2); assert(cell.polygon);
  assert.equal(document.regions[0]!.bounds, undefined);
  assert.equal(document.regions[1]!.bounds, undefined);
  assert.equal(document.relations![0]!.type, "CaptionOf");
  assert.equal((document.elements[0]!.table!.rows[1]![1] as { kind: string }).kind, "Blank");
});


test("Azure v3 rejects malformed table/page references instead of publishing a partial document", () => {
  const raw = { apiVersion: "2024-11-30", modelId: "prebuilt-layout", pages: [{ pageNumber: 1, width: 100, height: 100 }],
    tables: [{ rowCount: 1, columnCount: 1, boundingRegions: [{ pageNumber: 1 }],
      cells: [{ rowIndex: 0, columnIndex: 0, content: "A", boundingRegions: [{ pageNumber: 2 }] }] }] };
  assert.throws(() => normalizeAzureResult(raw), /azure_result_invalid/);
  raw.tables[0]!.cells[0]!.boundingRegions[0]!.pageNumber = 1;
  raw.tables[0]!.boundingRegions = [];
  assert.throws(() => normalizeAzureResult(raw), /azure_result_invalid/);
});
