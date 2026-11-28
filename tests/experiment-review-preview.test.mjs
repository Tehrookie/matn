import assert from "node:assert/strict";
import test from "node:test";

import { documentIrPreviewBlocks } from "../src/web/public/document-ir-preview.js";

test("review preserves approved Document IR reading order and table cells", () => {
  const blocks = documentIrPreviewBlocks({
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, label: "أ", readingOrder: ["r-heading", "r-table", "r-footer"] }],
    elements: [
      { id: "footer", kind: "Paragraph", textRuns: [{ text: "فقط النص المعتمد" }] },
      { id: "table", kind: "Table", table: { columns: 3,
        rows: [["البيان", "الكمية", "السعر"], ["خدمة موثقة", "2", "37.00"]],
        rowRegionIds: ["r-table", "r-table"] }, textRuns: [{ text: "فاتورة" }] },
      { id: "heading", kind: "Heading", textRuns: [{ text: "فاتورة فعلية" }] },
    ],
    regions: [
      { id: "r-footer", elementId: "footer" },
      { id: "r-table", elementId: "table" },
      { id: "r-heading", elementId: "heading" },
    ],
  });
  assert.deepEqual(blocks, [
    { kind: "heading", text: "فاتورة فعلية" },
    { kind: "table", page: "أ", rows: [["البيان", "الكمية", "السعر"], ["خدمة موثقة", "2", "37.00"]] },
    { kind: "text", text: "فقط النص المعتمد" },
  ]);
});

test("review places continued table rows and text in their page reading order", () => {
  const blocks = documentIrPreviewBlocks({
    schemaVersion: "document-ir-v1",
    pages: [
      { index: 1, readingOrder: ["r-table-1"] },
      { index: 2, readingOrder: ["r-intro", "r-table-2", "r-tail"] },
    ],
    elements: [
      { id: "table", kind: "Table", table: { columns: 2,
        rows: [["البند", "القيمة"], ["الأول", "1"], ["الثاني", "2"]],
        rowRegionIds: ["r-table-1", "r-table-1", "r-table-2"] }, textRuns: [{ text: "جدول" }] },
      { id: "intro", kind: "Paragraph", textRuns: [{ text: "صفحة ثانية" }] },
      { id: "tail", kind: "Paragraph", textRuns: [{ text: "خاتمة", regionId: "r-tail" }] },
    ],
    regions: [
      { id: "r-table-1", elementId: "table" },
      { id: "r-table-2", elementId: "table" },
      { id: "r-intro", elementId: "intro" },
      { id: "r-tail", elementId: "tail" },
    ],
  });
  assert.deepEqual(blocks, [
    { kind: "table", page: 1, rows: [["البند", "القيمة"], ["الأول", "1"]] },
    { kind: "text", text: "صفحة ثانية" },
    { kind: "table", page: 2, rows: [["البند", "القيمة"], ["الثاني", "2"]] },
    { kind: "text", text: "خاتمة" },
  ]);
});

test("review keeps a valid result without tables as text", () => {
  assert.deepEqual(documentIrPreviewBlocks({
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, readingOrder: ["r1"] }],
    elements: [{ id: "e1", kind: "Paragraph", textRuns: [{ text: "نتيجة نصية" }] }],
    regions: [{ id: "r1", elementId: "e1" }],
  }), [{ kind: "text", text: "نتيجة نصية" }]);
});

test("review distinguishes an empty declared table from a document with no table", () => {
  assert.deepEqual(documentIrPreviewBlocks({
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, readingOrder: ["r1"] }],
    elements: [{ id: "e1", kind: "Table", regionIds: ["r1"],
      table: { columns: 2, rows: [], rowRegionIds: [] }, textRuns: [{ text: "جدول خال" }] }],
    regions: [{ id: "r1", elementId: "e1" }],
  }), [{ kind: "empty-table", page: 1 }]);
});

test("review rejects a malformed table rather than inventing missing cells", () => {
  assert.throws(() => documentIrPreviewBlocks({
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, readingOrder: ["r1"] }],
    elements: [{ id: "e1", kind: "Table", table: { columns: 2, rows: [["one"]] } }],
    regions: [{ id: "r1", elementId: "e1" }],
  }), /invalid_document_ir_table/);
});

test("review preserves explicit text and blank cells from Document IR v2", () => {
  const documentIr = {
    schemaVersion: "document-ir-v2",
    pages: [{ index: 1, readingOrder: ["r1"] }],
    elements: [{ id: "e1", kind: "Table", table: { columns: 2,
      rows: [[{ kind: "Text", text: "البند" }, { kind: "Text", text: "القيمة" }],
        [{ kind: "Text", text: "خدمة" }, { kind: "Blank" }]],
      rowRegionIds: ["r1", "r1"] } }],
    regions: [{ id: "r1", elementId: "e1" }],
  };
  assert.deepEqual(documentIrPreviewBlocks(documentIr), [
    { kind: "table", page: 1, rows: [["البند", "القيمة"], ["خدمة", ""]] },
  ]);
  documentIr.elements[0].table.rows[1][1] = "legacy string";
  assert.throws(() => documentIrPreviewBlocks(documentIr), /invalid_document_ir_table/);
});

test("v3 review keeps merged anchors and page/Region provenance and image-caption relation", () => {
  const ir = {
    schemaVersion: "document-ir-v3",
    pages: [{ index: 1, label: "أ", readingOrder: ["r1", "ri", "rc"] }, { index: 2, readingOrder: ["r2"] }],
    elements: [
      { id: "table", kind: "Table", regionIds: ["r1", "r2"], table: { columns: 2,
        rows: [[{ kind: "Text", text: "عنوان", row: 0, column: 0, rowSpan: 1, columnSpan: 2 }],
          [{ kind: "Blank", row: 1, column: 0, rowSpan: 1, columnSpan: 1 }, { kind: "Text", text: "42", row: 1, column: 1, rowSpan: 1, columnSpan: 1 }]], rowRegionIds: ["r1", "r2"] } },
      { id: "image", kind: "Image", image: { artifactId: "image-artifact", contentDescriptor: { mediaType: "image/png" }, provenance: { pageIndex: 1, regionId: "ri" } } },
      { id: "caption", kind: "Paragraph", textRuns: [{ text: "تعليق", regionId: "rc" }] },
    ],
    regions: [{ id: "r1", elementId: "table", pageIndex: 1 }, { id: "r2", elementId: "table", pageIndex: 2 },
      { id: "ri", elementId: "image", pageIndex: 1 }, { id: "rc", elementId: "caption", pageIndex: 1 }],
    relations: [{ id: "caption", type: "CaptionOf", fromElementId: "caption", toElementId: "image" }],
  };
  const blocks = documentIrPreviewBlocks(ir);
  assert.equal(blocks[0].rows[0][0].columnSpan, 2);
  assert.equal(blocks[0].rows[0].length, 1);
  assert.equal(blocks[1].image.artifactId, "image-artifact");
  assert.equal(blocks[2].relations[0].type, "CaptionOf");
  assert.equal(blocks[3].continued, true);
  assert.equal(blocks[3].regionId, "r2");
  assert.deepEqual(blocks[3].rows[0].map(c => c.text), ["", "42"]);
  ir.elements[0].table.rows[0][0].columnSpan = 3;
  assert.throws(() => documentIrPreviewBlocks(ir), /invalid_document_ir_table/);
});
