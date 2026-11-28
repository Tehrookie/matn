import type { DocumentIr } from "../../src/documents/document-ir.js";
export const imageArtifactId = "019f0000-0000-7000-8000-000000000127";
export const imageDescriptorId = "019f0000-0000-7000-8000-000000000128";
export function documentV3(): DocumentIr {
  return {
    schemaVersion: "document-ir-v3",
    pages: [
      { index: 1, label: "أ", width: 600, height: 800, readingOrder: ["table-1"] },
      { index: 2, label: "ب", width: 600, height: 800, readingOrder: ["table-2", "image", "caption"] },
    ],
    elements: [
      { id: "table", kind: "Table", regionIds: ["table-1", "table-2"], textRuns: [
        { text: "البند", source: "EmbeddedText", direction: "RTL", regionId: "table-1" },
        { text: "الصف الثاني", source: "EmbeddedText", direction: "RTL", regionId: "table-2" },
      ], table: { columns: 2, rowRegionIds: ["table-1", "table-1", "table-2"], rows: [
        [{ kind: "Text", text: "عنوان مدمج", row: 0, column: 0, rowSpan: 1, columnSpan: 2,
          bounds: { x: 0, y: 0, width: 400, height: 50 }, geometry: "Trusted",
          polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 50 }, { x: 0, y: 50 }] }],
        [{ kind: "Text", text: "الصف الأول", row: 1, column: 0, rowSpan: 1, columnSpan: 1 },
          { kind: "Blank", row: 1, column: 1, rowSpan: 1, columnSpan: 1 }],
        [{ kind: "Text", text: "الصف الثاني", row: 2, column: 0, rowSpan: 1, columnSpan: 1 },
          { kind: "Text", text: "42", row: 2, column: 1, rowSpan: 1, columnSpan: 1 }],
      ] } },
      { id: "figure", kind: "Image", textRuns: [], regionIds: ["image"], image: {
        source: "EmbeddedImage", width: 2, height: 2, artifactId: imageArtifactId,
        contentDescriptor: { id: imageDescriptorId, mediaType: "image/png", sizeBytes: 10, sha256: "a".repeat(64) },
        provenance: { regionId: "image", pageIndex: 2 },
      } },
      { id: "caption", kind: "Paragraph", textRuns: [{ text: "تعليق موثق", source: "EmbeddedText", direction: "RTL", regionId: "caption" }], regionIds: ["caption"] },
    ],
    regions: [
      { id: "table-1", elementId: "table", pageIndex: 1, bounds: { x: 0, y: 0, width: 400, height: 100 }, geometry: "Trusted" },
      { id: "table-2", elementId: "table", pageIndex: 2 },
      { id: "image", elementId: "figure", pageIndex: 2 },
      { id: "caption", elementId: "caption", pageIndex: 2 },
    ],
    relations: [{ id: "caption-of", type: "CaptionOf", fromElementId: "caption", toElementId: "figure" }],
  };
}
