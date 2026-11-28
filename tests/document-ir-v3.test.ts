import assert from "node:assert/strict";
import test from "node:test";
import { applyDocumentIrCorrections, documentIrToMarkdown, documentIrToRagProjection, validateDocumentIr } from "../src/documents/document-ir.js";
import { chunkDocumentIr } from "../src/retrieval/chunking.js";
import { documentV3 } from "./helpers/document-ir-v3.js";

test("v3 preserves merged cells, RTL, cross-page table, Artifact image/caption and absent geometry", () => {
  const source = documentV3();
  assert.deepEqual(validateDocumentIr(source), source);
  assert.equal(source.regions[2]!.bounds, undefined);
  const projection = documentIrToRagProjection(source);
  assert.equal(projection.schemaVersion, "rag-projection-v2");
  assert(projection.losses!.includes("CellSpans"));
  assert.match(projection.chunks[0]!.text, /عنوان مدمج/);
  assert.doesNotMatch(projection.chunks[0]!.text, /الصف الثاني/);
  assert.doesNotMatch(projection.chunks[1]!.text, /الصف الأول/);
  assert.deepEqual(projection.chunks[1]!.regionIds, ["table-2", "image", "caption"]);
  const chunks = chunkDocumentIr(source, "doc");
  assert.equal(chunks.strategy.revision, "chunk-strategy-elements-v2");
  assert.doesNotMatch(chunks.chunks[0]!.text, /الصف الثاني/);
  assert.match(chunks.chunks.at(-1)!.text, /artifact=/);
  assert.match(documentIrToMarkdown(source), /lossy-projection:document-ir-v3/);
});

test("v3 correction changes cell/text/kind/order and preserves original geometry, relations and image identity", () => {
  const source = documentV3(), before = structuredClone(source);
  const corrected = applyDocumentIrCorrections(source, [
    { type: "UpdateTableCell", elementId: "table", row: 0, column: 0, text: "العنوان المصحح" },
    { type: "UpdateText", elementId: "caption", regionId: "caption", text: "تعليق مصحح" },
    { type: "ConfirmKind", elementId: "caption", kind: "Heading" },
    { type: "SetReadingOrder", pageIndex: 2, readingOrder: ["caption", "image", "table-2"] },
  ]);
  assert.deepEqual(source, before);
  assert.deepEqual(corrected.regions, source.regions);
  assert.deepEqual(corrected.relations, source.relations);
  assert.deepEqual(corrected.elements[1]!.image, source.elements[1]!.image);
  const oldCell = source.elements[0]!.table!.rows[0]![0] as object;
  const newCell = corrected.elements[0]!.table!.rows[0]![0] as object;
  assert.deepEqual({ ...newCell, text: "عنوان مدمج" }, oldCell);
  assert.match(documentIrToMarkdown(corrected), /العنوان المصحح/);
  assert.throws(() => applyDocumentIrCorrections(source, [{ type: "UpdateTableCell", elementId: "table", row: 0, column: 1, text: "covered" }]), /invalid_table_correction/);
  assert.throws(() => applyDocumentIrCorrections(source, [{ type: "UpdateText", elementId: "table", text: "ambiguous" }]), /use_table_cell_correction/);
});

test("v3 rejects overlaps, holes, bad spans/geometry/references and provider fields", () => {
  const mutations: Array<(doc: ReturnType<typeof documentV3>) => void> = [
    d => { (d.elements[0]!.table!.rows[0]![0] as any).columnSpan = 3; },
    d => { (d.elements[0]!.table!.rows[0]![0] as any).rowSpan = 0; },
    d => { (d.elements[0]!.table!.rows[1]![1] as any).column = 0; },
    d => { d.elements[0]!.table!.rows[1]!.pop(); },
    d => { (d.elements[0]!.table!.rows[1]![0] as any).rowSpan = 2; },
    d => { (d.elements[0]!.table!.rows[0]![0] as any).polygon[0].x = -1; },
    d => { (d.elements[0]!.table!.rows[0]![0] as any).bounds.width = 401; },
    d => { d.regions[2]!.geometry = "Trusted"; },
    d => { d.regions[0]!.bounds!.width = Infinity; },
    d => { d.pages[0]!.width = Infinity; },
    d => { d.relations![0]!.toElementId = "missing"; },
    d => { d.relations!.push({ ...d.relations![0]! }); },
    d => { d.relations![0]!.fromElementId = "figure"; },
    d => { d.elements[1]!.image!.provenance!.pageIndex = 1; },
    d => { delete d.elements[1]!.image!.artifactId; },
    d => { (d.elements[1]!.image as any).sha256 = "a".repeat(64); },
    d => { (d.elements[0] as any).providerJson = {}; },
  ];
  for (const mutate of mutations) {
    const document = documentV3(); mutate(document);
    assert.throws(() => validateDocumentIr(document), mutate.toString());
  }
  const document = documentV3();
  const other = structuredClone(document.elements[2]!);
  other.id = "caption2"; other.regionIds = ["caption2"];
  other.textRuns[0]!.regionId = "caption2";
  document.elements.push(other);
  document.regions.push({ id: "caption2", elementId: "caption2", pageIndex: 2 });
  document.pages[1]!.readingOrder.push("caption2");
  document.relations = [
    { id: "a", type: "Continues", fromElementId: "caption", toElementId: "caption2" },
    { id: "b", type: "Continues", fromElementId: "caption2", toElementId: "caption" },
  ];
  assert.throws(() => validateDocumentIr(document), /invalid_continuation_relation/);
});

test("v3 row-spanning anchors cover subsequent empty rows without a fabricated Blank cell", () => {
  const document = documentV3();
  const cell = document.elements[0]!.table!.rows[0]![0] as any;
  cell.rowSpan = 2;
  document.elements[0]!.table!.rows[1] = [];
  assert.deepEqual(validateDocumentIr(document), document);
  assert.equal(document.elements[0]!.table!.rows[1]!.length, 0);
});


test("v3 validates a long continuation chain without repeatedly traversing its suffixes", () => {
  const count = 20_000;
  const document: import("../src/documents/document-ir.js").DocumentIr = {
    schemaVersion: "document-ir-v3",
    pages: [{ index: 1, width: 600, height: 800, readingOrder: Array.from({ length: count }, (_, i) => `r-${i}`) }],
    elements: Array.from({ length: count }, (_, i) => ({ id: `e-${i}`, kind: "Paragraph", regionIds: [`r-${i}`],
      textRuns: [{ text: "continued", source: "EmbeddedText", direction: "LTR" }] })),
    regions: Array.from({ length: count }, (_, i) => ({ id: `r-${i}`, elementId: `e-${i}`, pageIndex: 1 })),
    relations: Array.from({ length: count - 1 }, (_, i) => ({ id: `continuation-${i}`, type: "Continues",
      fromElementId: `e-${i}`, toElementId: `e-${i + 1}` })),
  };
  assert.equal(validateDocumentIr(document).relations!.length, count - 1);
});
