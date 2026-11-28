import assert from "node:assert/strict";
import test from "node:test";

import {
  applyDocumentIrCorrections,
  documentIrToMarkdown,
  documentIrToRagProjection,
  validateDocumentIr,
  type DocumentElement,
  type DocumentIr,
} from "../src/documents/document-ir.js";

const bilingualDocument: DocumentIr = {
  schemaVersion: "document-ir-v1",
  pages: [
    { index: 1, label: "أ", width: 600, height: 800, readingOrder: ["r-ar", "r-en", "r-table-1"] },
    { index: 2, label: "2", width: 600, height: 800, readingOrder: ["r-table-2"] },
  ],
  elements: [
    {
      id: "e-ar",
      kind: "Paragraph",
      textRuns: [{ text: "مرحبا بالعالم", source: "EmbeddedText", language: "ar", direction: "RTL" }],
      regionIds: ["r-ar"],
    },
    {
      id: "e-en",
      kind: "Paragraph",
      textRuns: [{ text: "Second column", source: "EmbeddedText", language: "en", direction: "LTR" }],
      regionIds: ["r-en"],
    },
    {
      id: "e-table",
      kind: "Table",
      textRuns: [
        { text: "Name | Value", source: "EmbeddedText", direction: "LTR" },
        { text: "Alpha | 1", source: "EmbeddedText", direction: "LTR" },
        { text: "Beta | 2", source: "EmbeddedText", direction: "LTR" },
      ],
      regionIds: ["r-table-1", "r-table-2"],
      table: {
        columns: 2,
        rows: [["Name", "Value"], ["Alpha", "1"], ["Beta", "2"]],
        rowRegionIds: ["r-table-1", "r-table-1", "r-table-2"],
      },
    },
  ],
  regions: [
    { id: "r-ar", elementId: "e-ar", pageIndex: 1, bounds: { x: 20, y: 20, width: 200, height: 40 }, geometry: "Trusted" },
    { id: "r-en", elementId: "e-en", pageIndex: 1, bounds: { x: 320, y: 20, width: 200, height: 40 }, geometry: "Trusted" },
    { id: "r-table-1", elementId: "e-table", pageIndex: 1, bounds: { x: 20, y: 650, width: 560, height: 130 }, geometry: "Trusted" },
    { id: "r-table-2", elementId: "e-table", pageIndex: 2, bounds: { x: 20, y: 20, width: 560, height: 100 }, geometry: "Trusted" },
  ],
};

test("Document IR validates explicit page reading order, RTL runs, tables, and cross-page Elements", () => {
  assert.deepEqual(validateDocumentIr(bilingualDocument), bilingualDocument);
});

test("Document IR v2 preserves explicit blank cells without changing v1 acceptance", () => {
  const candidate = { ...structuredClone(bilingualDocument), schemaVersion: "document-ir-v2" } as unknown as Record<string, unknown>;
  const elements = candidate.elements as Array<Record<string, unknown>>;
  elements[2]!.table = { columns: 2, rows: [
    [{ kind: "Text", text: "Name" }, { kind: "Text", text: "Value" }],
    [{ kind: "Text", text: "Alpha" }, { kind: "Blank" }],
    [{ kind: "Blank" }, { kind: "Text", text: "2" }],
  ], rowRegionIds: ["r-table-1", "r-table-1", "r-table-2"] };
  const validated = validateDocumentIr(candidate);
  assert.deepEqual(validated.elements[2]!.table, elements[2]!.table);
  assert.match(documentIrToMarkdown(validated), /\| Alpha \|  \|/);
  assert.match(documentIrToRagProjection(validated).chunks[1]!.text, /\|  \| 2 \|/);
  assert.equal(applyDocumentIrCorrections(validated, [
    { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-en", "r-ar", "r-table-1"] },
  ]).schemaVersion, "document-ir-v2");
  assert.throws(() => validateDocumentIr({ ...candidate, schemaVersion: "document-ir-v1" }), /invalid_table/);
  const legacyBlank = structuredClone(bilingualDocument);
  legacyBlank.elements[2]!.table!.rows[1]![1] = "";
  assert.throws(() => validateDocumentIr(legacyBlank), /invalid_table/);
});

test("Document IR v2 rejects ambiguous blank states and malformed table grids", () => {
  function candidate(rows: unknown[], rowRegionIds: string[] = ["r-table-1"]) {
    const value = { ...structuredClone(bilingualDocument), schemaVersion: "document-ir-v2" } as unknown as Record<string, unknown>;
    (value.elements as Array<Record<string, unknown>>)[2]!.table = { columns: 2, rows, rowRegionIds };
    return value;
  }
  for (const cell of ["", "legacy", null, { kind: "Text", text: "" },
    { kind: "Blank", text: "invented" }, { kind: "Blank", provider: "extra" },
    { kind: "Covered", row: 0, column: 0 }]) {
    assert.throws(() => validateDocumentIr(candidate([[{ kind: "Text", text: "A" }, cell]])), /invalid_table/);
  }
  assert.throws(() => validateDocumentIr(candidate([[{ kind: "Blank" }]])), /invalid_table/);
  assert.throws(() => validateDocumentIr(candidate([[{ kind: "Blank" }, { kind: "Blank" }]], [])), /invalid_table/);
});

test("Markdown is rebuilt from Document IR reading order with page provenance", () => {
  assert.equal(
    documentIrToMarkdown(bilingualDocument),
    [
      "<!-- page:index=1 label=أ -->",
      "مرحبا بالعالم",
      "",
      "Second column",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| Alpha | 1 |",
      "",
      "<!-- page:index=2 label=2 -->",
      "<!-- continued:e-table -->",
      "| Name | Value |",
      "| --- | --- |",
      "| Beta | 2 |",
      "",
    ].join("\n"),
  );
});

test("Document IR rejects page-local reading order that points at another page", () => {
  const invalid = structuredClone(bilingualDocument);
  invalid.pages[1]!.readingOrder = ["r-ar"];
  assert.throws(() => validateDocumentIr(invalid), /reading_order_page_mismatch/);
});

test("Document IR rejects provider fields and non-contract enum values at the Candidate boundary", () => {
  const invalid = structuredClone(bilingualDocument) as unknown as Record<string, unknown>;
  (invalid.elements as Array<Record<string, unknown>>)[0]!.kind = "ProviderThing";
  invalid.providerPayload = { blocks: [] };
  assert.throws(() => validateDocumentIr(invalid), /unknown_document_ir_field|invalid_element/);
});

test("documentIrToRagProjection produces chunks with pageIndex, pageLabel, regionIds, and text", () => {
  const projection = documentIrToRagProjection(bilingualDocument);
  assert.equal(projection.schemaVersion, "rag-projection-v1");
  assert.equal(projection.chunks.length, 2);

  assert.deepEqual(projection.chunks[0], {
    chunkIndex: 1,
    pageIndex: 1,
    pageLabel: "أ",
    regionIds: ["r-ar", "r-en", "r-table-1"],
    text: "مرحبا بالعالم\n\nSecond column\n\n| Name | Value |\n| --- | --- |\n| Alpha | 1 |",
  });

  assert.deepEqual(projection.chunks[1], {
    chunkIndex: 2,
    pageIndex: 2,
    pageLabel: "2",
    regionIds: ["r-table-2"],
    text: "| Name | Value |\n| --- | --- |\n| Beta | 2 |",
  });
});

test("changing reading order alters Markdown and RAG projection but leaves geometry and element text unchanged", () => {
  const originalMarkdown = documentIrToMarkdown(bilingualDocument);
  const originalRag = documentIrToRagProjection(bilingualDocument);
  const originalRegions = structuredClone(bilingualDocument.regions);
  const originalElements = structuredClone(bilingualDocument.elements);

  // Reorder page 1: swap r-ar and r-en
  const reordered = applyDocumentIrCorrections(bilingualDocument, [
    { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-en", "r-ar", "r-table-1"] },
  ]);

  // Assert reading order changed on page 1
  assert.deepEqual(reordered.pages[0]!.readingOrder, ["r-en", "r-ar", "r-table-1"]);

  // Assert Markdown changed (Second column appears before مرحبا بالعالم)
  const newMarkdown = documentIrToMarkdown(reordered);
  assert.notEqual(newMarkdown, originalMarkdown);
  const firstArIndex = newMarkdown.indexOf("مرحبا بالعالم");
  const firstEnIndex = newMarkdown.indexOf("Second column");
  assert.ok(firstEnIndex < firstArIndex, "English text should now precede Arabic text in markdown");

  // Assert RAG projection changed
  const newRag = documentIrToRagProjection(reordered);
  assert.notEqual(newRag.chunks[0]!.text, originalRag.chunks[0]!.text);
  assert.deepEqual(newRag.chunks[0]!.regionIds, ["r-en", "r-ar", "r-table-1"]);
  assert.equal(
    newRag.chunks[0]!.text,
    "Second column\n\nمرحبا بالعالم\n\n| Name | Value |\n| --- | --- |\n| Alpha | 1 |",
  );

  // Assert geometry is completely unchanged
  assert.deepEqual(reordered.regions, originalRegions);

  // Assert element text is completely unchanged
  assert.deepEqual(reordered.elements, originalElements);

  // Assert original document was not mutated
  assert.deepEqual(bilingualDocument.pages[0]!.readingOrder, ["r-ar", "r-en", "r-table-1"]);
});

test("text correction updates text and sets source to OwnerCorrection without modifying geometry", () => {
  const originalRegions = structuredClone(bilingualDocument.regions);

  const corrected = applyDocumentIrCorrections(bilingualDocument, [
    { type: "UpdateText", elementId: "e-ar", text: "أهلاً وسهلاً بالعالم" },
  ]);

  const correctedElement = corrected.elements.find((e) => e.id === "e-ar")!;
  assert.equal(correctedElement.textRuns[0]!.text, "أهلاً وسهلاً بالعالم");
  assert.equal(correctedElement.textRuns[0]!.source, "OwnerCorrection");
  assert.equal(correctedElement.textRuns[0]!.direction, "RTL");

  // Geometry untouched
  assert.deepEqual(corrected.regions, originalRegions);

  // Original document untouched
  assert.equal(bilingualDocument.elements.find((e) => e.id === "e-ar")!.textRuns[0]!.text, "مرحبا بالعالم");
  assert.equal(bilingualDocument.elements.find((e) => e.id === "e-ar")!.textRuns[0]!.source, "EmbeddedText");
});

test("region-targeted text correction replaces an unscoped run on a single-region element", () => {
  const corrected = applyDocumentIrCorrections(bilingualDocument, [
    { type: "UpdateText", elementId: "e-ar", regionId: "r-ar", text: "نص مصحح" },
  ]);

  const correctedElement = corrected.elements.find((element) => element.id === "e-ar")!;
  assert.deepEqual(correctedElement.textRuns, [{
    text: "نص مصحح",
    source: "OwnerCorrection",
    regionId: "r-ar",
    language: "ar",
    direction: "RTL",
  }]);
  assert.equal(documentIrToMarkdown(corrected).includes("مرحبا بالعالم"), false);
});

test("multi-region element text correction requires regionId and preserves untargeted text runs and geometry", () => {
  const multiRegionDoc: DocumentIr = {
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, width: 600, height: 800, readingOrder: ["r-multi-1", "r-multi-2"] }],
    elements: [
      {
        id: "e-multi",
        kind: "Paragraph",
        textRuns: [
          { text: "First column run", source: "EmbeddedText", regionId: "r-multi-1", direction: "LTR", language: "en" },
          { text: " continued", source: "EmbeddedText", regionId: "r-multi-1", direction: "LTR", language: "en" },
          { text: "Second column run", source: "OCR", regionId: "r-multi-2", direction: "LTR", language: "en" },
        ],
        regionIds: ["r-multi-1", "r-multi-2"],
      },
    ],
    regions: [
      {
        id: "r-multi-1",
        elementId: "e-multi",
        pageIndex: 1,
        bounds: { x: 10, y: 10, width: 200, height: 100 },
        geometry: "Trusted",
      },
      {
        id: "r-multi-2",
        elementId: "e-multi",
        pageIndex: 1,
        bounds: { x: 220, y: 10, width: 200, height: 100 },
        geometry: "Approximate",
      },
    ],
  };

  // Omitting regionId on multi-region element must fail
  assert.throws(
    () => applyDocumentIrCorrections(multiRegionDoc, [
      { type: "UpdateText", elementId: "e-multi", text: "Ambiguous update" },
    ]),
    /ambiguous_text_correction_target/,
  );

  const unscopedMultiRegionDoc = structuredClone(multiRegionDoc);
  unscopedMultiRegionDoc.elements[0]!.textRuns = [
    { text: "Shared run", source: "EmbeddedText", direction: "LTR", language: "en" },
  ];
  assert.throws(
    () => applyDocumentIrCorrections(unscopedMultiRegionDoc, [
      { type: "UpdateText", elementId: "e-multi", regionId: "r-multi-1", text: "Unsafe partial update" },
    ]),
    /ambiguous_text_correction_target/,
  );

  // Correcting target region r-multi-1 preserves r-multi-2 completely
  const corrected = applyDocumentIrCorrections(multiRegionDoc, [
    { type: "UpdateText", elementId: "e-multi", regionId: "r-multi-1", text: "Corrected first column" },
  ]);

  const el = corrected.elements[0]!;
  assert.equal(el.textRuns.length, 2);
  // Targeted run updated
  assert.equal(el.textRuns[0]!.text, "Corrected first column");
  assert.equal(el.textRuns[0]!.source, "OwnerCorrection");
  assert.equal(el.textRuns[0]!.regionId, "r-multi-1");
  assert.equal(el.textRuns[0]!.language, "en");
  assert.equal(el.textRuns[0]!.direction, "LTR");

  // Untargeted run strictly preserved
  assert.equal(el.textRuns[1]!.text, "Second column run");
  assert.equal(el.textRuns[1]!.source, "OCR");
  assert.equal(el.textRuns[1]!.regionId, "r-multi-2");
  assert.equal(el.textRuns[1]!.language, "en");
  assert.equal(el.textRuns[1]!.direction, "LTR");

  // Geometries and bounds strictly preserved
  assert.deepEqual(corrected.regions, multiRegionDoc.regions);
});

test("type hint on Unknown element does not change kind automatically; explicit confirmation derives kind and clears typeHint", () => {
  const docWithUnknown: DocumentIr = {
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, width: 500, height: 500, readingOrder: ["r-unknown"] }],
    elements: [
      {
        id: "e-unknown",
        kind: "Unknown",
        textRuns: [{ text: "عنوان الفصل", source: "OCR", direction: "RTL" }],
        regionIds: ["r-unknown"],
        typeHint: { value: "Heading", source: "layout-model", confidence: 0.88 },
      },
    ],
    regions: [
      {
        id: "r-unknown",
        elementId: "e-unknown",
        pageIndex: 1,
        bounds: { x: 10, y: 10, width: 200, height: 30 },
        geometry: "Trusted",
      },
    ],
  };

  // Validating or passing through does NOT change kind automatically
  const validated = validateDocumentIr(docWithUnknown);
  assert.equal(validated.elements[0]!.kind, "Unknown");
  assert.ok(validated.elements[0]!.typeHint !== undefined);

  // Explicit confirmation derives new Document IR with kind = Heading and no typeHint
  const confirmed = applyDocumentIrCorrections(docWithUnknown, [
    { type: "ConfirmKind", elementId: "e-unknown", kind: "Heading" },
  ]);

  assert.equal(confirmed.elements[0]!.kind, "Heading");
  assert.equal(confirmed.elements[0]!.typeHint, undefined);
  assert.deepEqual(confirmed.regions, docWithUnknown.regions);

  // Markdown now renders it as a Heading
  const md = documentIrToMarkdown(confirmed);
  assert.ok(md.includes("## عنوان الفصل"));

  // Original untouched
  assert.equal(docWithUnknown.elements[0]!.kind, "Unknown");
  assert.ok(docWithUnknown.elements[0]!.typeHint !== undefined);
});

test("kind confirmation promotes Unknown table and image elements only from preserved candidate structure", () => {
  const document: DocumentIr = {
    schemaVersion: "document-ir-v1",
    pages: [{
      index: 1,
      width: 500,
      height: 500,
      readingOrder: ["r-table-candidate", "r-image-candidate"],
    }],
    elements: [
      {
        id: "e-table-candidate",
        kind: "Unknown",
        textRuns: [{
          text: "NameValue",
          source: "OCR",
          regionId: "r-table-candidate",
          direction: "LTR",
        }],
        regionIds: ["r-table-candidate"],
        table: {
          columns: 2,
          rows: [["Name", "Value"]],
          rowRegionIds: ["r-table-candidate"],
        },
        typeHint: { value: "Table", source: "layout-model", confidence: 0.91 },
      },
      {
        id: "e-image-candidate",
        kind: "Unknown",
        textRuns: [{ text: "Figure", source: "OCR", direction: "LTR" }],
        regionIds: ["r-image-candidate"],
        image: { source: "EmbeddedImage", width: 120, height: 80 },
        typeHint: { value: "Image", source: "layout-model", confidence: 0.89 },
      },
    ],
    regions: [
      {
        id: "r-table-candidate",
        elementId: "e-table-candidate",
        pageIndex: 1,
        bounds: { x: 10, y: 10, width: 300, height: 100 },
        geometry: "Trusted",
      },
      {
        id: "r-image-candidate",
        elementId: "e-image-candidate",
        pageIndex: 1,
        bounds: { x: 10, y: 130, width: 120, height: 80 },
        geometry: "Trusted",
      },
    ],
  };

  const confirmed = applyDocumentIrCorrections(document, [
    { type: "ConfirmKind", elementId: "e-table-candidate", kind: "Table" },
    { type: "ConfirmKind", elementId: "e-image-candidate", kind: "Image" },
  ]);

  assert.equal(confirmed.elements[0]!.kind, "Table");
  assert.deepEqual(confirmed.elements[0]!.table, document.elements[0]!.table);
  assert.equal(confirmed.elements[0]!.typeHint, undefined);
  assert.equal(confirmed.elements[1]!.kind, "Image");
  assert.deepEqual(confirmed.elements[1]!.image, document.elements[1]!.image);
  assert.equal(confirmed.elements[1]!.typeHint, undefined);
  assert.deepEqual(confirmed.regions, document.regions);
  assert.equal(document.elements[0]!.kind, "Unknown");
  assert.equal(document.elements[1]!.kind, "Unknown");

  const unstructuredTableHint = structuredClone(document);
  delete unstructuredTableHint.elements[0]!.table;
  assert.throws(
    () => applyDocumentIrCorrections(unstructuredTableHint, [
      { type: "ConfirmKind", elementId: "e-table-candidate", kind: "Table" },
    ]),
    /missing_table_structure/,
  );
});

test("applyDocumentIrCorrections rejects invalid reading order permutations and invalid elements", () => {
  assert.throws(
    () => applyDocumentIrCorrections(bilingualDocument, [
      { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-ar", "r-nonexistent"] },
    ]),
    /invalid_reading_order/,
  );

  assert.throws(
    () => applyDocumentIrCorrections(bilingualDocument, [
      { type: "UpdateText", elementId: "e-nonexistent", text: "text" },
    ]),
    /element_not_found/,
  );
});
