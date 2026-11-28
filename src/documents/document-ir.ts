export type TextDirection = "LTR" | "RTL" | "Neutral";
export type TextSource = "EmbeddedText" | "OCR" | "OwnerCorrection";

export interface TextRun {
  text: string;
  source: TextSource;
  regionId?: string;
  language?: string;
  direction: TextDirection;
  confidence?: {
    kind: "Provider-reported" | "Calibrated";
    value: number;
    calibrationReference?: string;
  };
}

export interface DocumentGeometry {
  bounds?: { x: number; y: number; width: number; height: number };
  polygon?: Array<{ x: number; y: number }>;
  geometry?: "Trusted" | "Approximate";
}

/** v3 rows contain anchors only; covered slots are omitted, never Blank. Zero-based coordinates. */
export type DocumentTableCell = ({ kind: "Text"; text: string } | { kind: "Blank" }) & DocumentGeometry & {
  row?: number;
  column?: number;
  rowSpan?: number;
  columnSpan?: number;
};

export interface ElementRelation {
  id: string;
  type: "CaptionOf" | "FootnoteOf" | "Continues";
  fromElementId: string;
  toElementId: string;
}

export interface DocumentImageArtifact {
  artifactId: string;
  contentDescriptor: { id: string; mediaType: "image/png"; sizeBytes: number; sha256: string };
  provenance: { pageIndex: number; regionId: string };
}

export interface DocumentElement {
  id: string;
  kind: "Heading" | "Paragraph" | "Table" | "Image" | "Unknown";
  textRuns: TextRun[];
  regionIds: string[];
  table?: { columns: number; rows: Array<Array<string | DocumentTableCell>>; rowRegionIds: string[] };
  image?: { source: "EmbeddedImage" | "RenderedPage"; width: number; height: number; sha256?: string } & Partial<DocumentImageArtifact>;
  typeHint?: { value: string; source: string; confidence?: number };
}

export interface DocumentRegion extends DocumentGeometry {
  id: string;
  elementId: string;
  pageIndex: number;
}

export interface DocumentIr {
  schemaVersion: "document-ir-v1" | "document-ir-v2" | "document-ir-v3";
  relations?: ElementRelation[];
  pages: Array<{
    index: number;
    label?: string;
    width: number;
    height: number;
    readingOrder: string[];
  }>;
  elements: DocumentElement[];
  regions: DocumentRegion[];
}

function fail(code: string): never {
  throw new Error(code);
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function record(value: unknown, code = "invalid_document_ir"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(code);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], code = "unknown_document_ir_field") {
  if (Object.keys(value).some((key) => !allowed.includes(key))) fail(code);
}

function stringArray(value: unknown, code: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) fail(code);
  return value as string[];
}

export function validateDocumentIr(input: unknown): DocumentIr {
  const root = record(input);
  const v3 = root.schemaVersion === "document-ir-v3";
  exactKeys(root, ["schemaVersion", "pages", "elements", "regions", ...(v3 ? ["relations"] : [])]);
  if (!["document-ir-v1", "document-ir-v2", "document-ir-v3"].includes(String(root.schemaVersion))
    || !Array.isArray(root.pages) || root.pages.length === 0
    || !Array.isArray(root.elements) || !Array.isArray(root.regions)) fail("invalid_document_ir");

  const pagesList = root.pages.map((inputPage) => {
    const page = record(inputPage);
    exactKeys(page, ["index", "label", "width", "height", "readingOrder"]);
    if (!Number.isSafeInteger(page.index) || typeof page.width !== "number" || typeof page.height !== "number"
      || (page.label !== undefined && typeof page.label !== "string")) fail("invalid_page");
    return page as unknown as DocumentIr["pages"][number];
  });
  const elementsList = root.elements.map((inputElement) => {
    const element = record(inputElement);
    exactKeys(element, ["id", "kind", "textRuns", "regionIds", "table", "image", "typeHint"]);
    if (typeof element.id !== "string" || element.id.length === 0
      || !["Heading", "Paragraph", "Table", "Image", "Unknown"].includes(String(element.kind))
      || !Array.isArray(element.textRuns)) fail("invalid_element");
    const regionIds = stringArray(element.regionIds, "invalid_element_regions");
    const textRuns = element.textRuns.map((inputRun) => {
      const run = record(inputRun, "invalid_text_run");
      exactKeys(run, ["text", "source", "regionId", "language", "direction", "confidence"]);
      if (typeof run.text !== "string" || run.text.length === 0
        || !["EmbeddedText", "OCR", "OwnerCorrection"].includes(String(run.source))
        || !["LTR", "RTL", "Neutral"].includes(String(run.direction))
        || (run.regionId !== undefined && (typeof run.regionId !== "string" || !run.regionId))
        || (run.language !== undefined
          && (typeof run.language !== "string" || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*$/.test(run.language)))) {
        fail("invalid_text_run");
      }
      if (run.confidence !== undefined) {
        const confidence = record(run.confidence, "invalid_extraction_confidence");
        exactKeys(confidence, ["kind", "value", "calibrationReference"]);
        if (!["Provider-reported", "Calibrated"].includes(String(confidence.kind))
          || typeof confidence.value !== "number" || !finiteNonNegative(confidence.value) || confidence.value > 1
          || (confidence.calibrationReference !== undefined && typeof confidence.calibrationReference !== "string")
          || (confidence.kind === "Calibrated" && !confidence.calibrationReference)) fail("invalid_extraction_confidence");
      }
      return run as unknown as TextRun;
    });
    let table: DocumentElement["table"];
    if (element.table !== undefined) {
      const tableRecord = record(element.table, "invalid_table");
      exactKeys(tableRecord, ["columns", "rows", "rowRegionIds"]);
      if (!Number.isSafeInteger(tableRecord.columns) || (tableRecord.columns as number) < 1
        || !Array.isArray(tableRecord.rows)) fail("invalid_table");
      const rows = tableRecord.rows.map((row) => {
        if (root.schemaVersion === "document-ir-v1") return stringArray(row, "invalid_table");
        if (!Array.isArray(row)) fail("invalid_table");
        return row.map((inputCell): DocumentTableCell => {
          const cell = record(inputCell, "invalid_table");
          if (v3) {
            exactKeys(cell, ["kind", "text", "row", "column", "rowSpan", "columnSpan", "bounds", "polygon", "geometry"], "invalid_table");
            if (!["Text", "Blank"].includes(String(cell.kind))
              || (cell.kind === "Text" ? typeof cell.text !== "string" || !cell.text.length : cell.text !== undefined)) fail("invalid_table");
            return cell as unknown as DocumentTableCell;
          }
          if (cell.kind === "Blank") {
            exactKeys(cell, ["kind"], "invalid_table");
            return { kind: "Blank" };
          }
          exactKeys(cell, ["kind", "text"], "invalid_table");
          if (cell.kind !== "Text" || typeof cell.text !== "string" || !cell.text.length) fail("invalid_table");
          return { kind: "Text", text: cell.text };
        });
      });
      const rowRegionIds = stringArray(tableRecord.rowRegionIds, "invalid_table");
      if (rows.length !== rowRegionIds.length
        || (!v3 && rows.some((row) => row.length !== tableRecord.columns))) fail("invalid_table");
      table = { columns: tableRecord.columns as number, rows, rowRegionIds };
    }
    let image: DocumentElement["image"];
    if (element.image !== undefined) {
      const imageRecord = record(element.image, "invalid_image");
      exactKeys(imageRecord, ["source", "width", "height", ...(v3 ? ["artifactId", "contentDescriptor", "provenance"] : ["sha256"])]);
      if (!["EmbeddedImage", "RenderedPage"].includes(String(imageRecord.source))
        || typeof imageRecord.width !== "number" || imageRecord.width <= 0
        || typeof imageRecord.height !== "number" || imageRecord.height <= 0
        || (imageRecord.sha256 !== undefined
          && (typeof imageRecord.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(imageRecord.sha256)))) fail("invalid_image");
      if (v3) {
        const descriptor = record(imageRecord.contentDescriptor, "invalid_image_artifact");
        const provenance = record(imageRecord.provenance, "invalid_image_provenance");
        exactKeys(descriptor, ["id", "mediaType", "sizeBytes", "sha256"]);
        exactKeys(provenance, ["pageIndex", "regionId"]);
        if (!uuid(imageRecord.artifactId) || !uuid(descriptor.id) || descriptor.mediaType !== "image/png"
          || !Number.isSafeInteger(descriptor.sizeBytes) || Number(descriptor.sizeBytes) < 1
          || typeof descriptor.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(descriptor.sha256)
          || !Number.isSafeInteger(imageRecord.width) || !Number.isSafeInteger(imageRecord.height)
          || !Number.isSafeInteger(provenance.pageIndex) || typeof provenance.regionId !== "string") fail("invalid_image_artifact");
      }
      image = imageRecord as unknown as NonNullable<DocumentElement["image"]>;
    }
    let typeHint: DocumentElement["typeHint"];
    if (element.typeHint !== undefined) {
      const hint = record(element.typeHint, "invalid_type_hint");
      exactKeys(hint, ["value", "source", "confidence"]);
      if (typeof hint.value !== "string" || !hint.value || typeof hint.source !== "string" || !hint.source
        || (hint.confidence !== undefined
          && (typeof hint.confidence !== "number" || !finiteNonNegative(hint.confidence) || hint.confidence > 1))) {
        fail("invalid_type_hint");
      }
      typeHint = hint as unknown as NonNullable<DocumentElement["typeHint"]>;
    }
    if (element.kind === "Table" ? !table : element.kind !== "Unknown" && table !== undefined) fail("invalid_table");
    if (element.kind === "Image" ? !image : element.kind !== "Unknown" && image !== undefined) fail("invalid_image");
    if (element.kind === "Unknown" && table !== undefined && image !== undefined) fail("invalid_element");
    if (element.kind === "Unknown" ? false : typeHint !== undefined) fail("invalid_type_hint");
    if (element.kind !== "Image" && !(v3 && table) && textRuns.length === 0) fail("element_without_text");
    return {
      id: element.id,
      kind: element.kind,
      textRuns,
      regionIds,
      ...(table ? { table } : {}),
      ...(image ? { image } : {}),
      ...(typeHint ? { typeHint } : {}),
    } as DocumentElement;
  });
  const regionsList = root.regions.map((inputRegion) => {
    const region = record(inputRegion);
    exactKeys(region, ["id", "elementId", "pageIndex", "bounds", "geometry", ...(v3 ? ["polygon"] : [])]);
    if (typeof region.id !== "string" || !region.id || typeof region.elementId !== "string" || !region.elementId
      || !Number.isSafeInteger(region.pageIndex)) fail("invalid_region");
    if (!v3 && (region.bounds === undefined || region.geometry === undefined)) fail("invalid_region");
    return region as unknown as DocumentRegion;
  });
  const value: DocumentIr = {
    schemaVersion: root.schemaVersion as DocumentIr["schemaVersion"],
    pages: pagesList.map((page) => ({ ...page, readingOrder: stringArray(page.readingOrder, "invalid_reading_order") })),
    elements: elementsList,
    regions: regionsList,
    ...(v3 ? { relations: validateRelations(root.relations) } : {}),
  };
  const pages = new Map(value.pages.map((page) => [page.index, page]));
  if (pages.size !== value.pages.length) fail("duplicate_page_index");
  value.pages.forEach((page, position) => {
    if (page.index !== position + 1) fail("non_contiguous_page_index");
    if (!(page.width > 0) || !(page.height > 0) || (v3 && (!Number.isFinite(page.width) || !Number.isFinite(page.height)))) fail("invalid_page_geometry");
  });

  const elements = new Map(value.elements.map((element) => [element.id, element]));
  const regions = new Map(value.regions.map((region) => [region.id, region]));
  if (elements.size !== value.elements.length) fail("duplicate_element_id");
  if (regions.size !== value.regions.length) fail("duplicate_region_id");

  for (const region of value.regions) {
    const page = pages.get(region.pageIndex);
    const element = elements.get(region.elementId);
    if (!page || !element) fail("dangling_region_reference");
    validateGeometry(region, page);
    if (!element.regionIds.includes(region.id)) fail("element_region_mismatch");
  }

  for (const element of value.elements) {
    if (v3 && new Set(element.regionIds).size !== element.regionIds.length) fail("duplicate_element_region");
    if (element.regionIds.length === 0) fail("element_without_region");
    for (const regionId of element.regionIds) {
      if (regions.get(regionId)?.elementId !== element.id) fail("element_region_mismatch");
    }
    if (element.textRuns.some((run) => run.regionId !== undefined && !element.regionIds.includes(run.regionId))) {
      fail("text_run_region_mismatch");
    }
    if (element.kind === "Table" || (v3 && element.table)) {
      if (element.table!.rowRegionIds.some((regionId) => !element.regionIds.includes(regionId))) fail("invalid_table");
      if (v3) validateSpans(element.table!, regions, pages);
    }
    if (v3 && element.image) {
      const provenance = element.image.provenance!;
      if (!element.regionIds.includes(provenance.regionId)
        || regions.get(provenance.regionId)?.pageIndex !== provenance.pageIndex) fail("invalid_image_provenance");
    }
  }

  if (v3) validateRelationReferences(value.relations!, elements);

  const ordered = new Set<string>();
  for (const page of value.pages) {
    for (const regionId of page.readingOrder) {
      const region = regions.get(regionId);
      if (!region) fail("unknown_reading_order_region");
      if (region.pageIndex !== page.index) fail("reading_order_page_mismatch");
      if (ordered.has(regionId)) fail("duplicate_reading_order_region");
      ordered.add(regionId);
    }
  }
  if (ordered.size !== value.regions.length) fail("region_missing_from_reading_order");
  return value;
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
}

function validateGeometry(value: DocumentGeometry, page: { width: number; height: number }): void {
  const hasGeometry = value.bounds !== undefined || value.polygon !== undefined;
  if (hasGeometry !== (value.geometry !== undefined)
    || (hasGeometry && !["Trusted", "Approximate"].includes(String(value.geometry)))) fail("invalid_region_geometry");
  if (value.bounds !== undefined) {
    const box = record(value.bounds, "invalid_region_geometry");
    exactKeys(box, ["x", "y", "width", "height"]);
    const { x, y, width, height } = value.bounds;
    if (![x, y, width, height].every(part => typeof part === "number" && finiteNonNegative(part))
      || x + width > page.width || y + height > page.height) fail("invalid_region_geometry");
  }
  if (value.polygon !== undefined) {
    if (!Array.isArray(value.polygon) || value.polygon.length < 3 || value.polygon.length > 256) fail("invalid_region_geometry");
    for (const point of value.polygon) {
      exactKeys(record(point, "invalid_region_geometry"), ["x", "y"]);
      if (typeof point.x !== "number" || typeof point.y !== "number" || !finiteNonNegative(point.x)
        || !finiteNonNegative(point.y) || point.x > page.width || point.y > page.height) fail("invalid_region_geometry");
      const b = value.bounds;
      if (b && (point.x < b.x || point.y < b.y || point.x > b.x + b.width + 1e-8
        || point.y > b.y + b.height + 1e-8)) fail("invalid_region_geometry");
    }
    const points = value.polygon;
    const area = points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length]!;
      return sum + p.x * q.y - q.x * p.y;
    }, 0);
    if (Math.abs(area) < 1e-8) fail("invalid_region_geometry");
  }
}

function validateSpans(table: NonNullable<DocumentElement["table"]>, regions: Map<string, DocumentRegion>,
  pages: Map<number, DocumentIr["pages"][number]>): void {
  const size = table.rows.length * table.columns;
  if (!Number.isSafeInteger(size) || size > 1_000_000) fail("table_grid_too_large");
  const occupied = new Uint8Array(size);
  let covered = 0;
  for (const [rowIndex, row] of table.rows.entries()) for (const rawCell of row) {
    if (typeof rawCell === "string") fail("invalid_table");
    const cell = rawCell;
    const { row: r, column: c, rowSpan: rs, columnSpan: cs } = cell;
    if (![r, c, rs, cs].every(Number.isSafeInteger) || r !== rowIndex || c! < 0 || rs! < 1 || cs! < 1
      || r! + rs! > table.rows.length || c! + cs! > table.columns) fail("invalid_table_span");
    for (let rr = r!; rr < r! + rs!; rr++) {
      if (table.rowRegionIds[rr] !== table.rowRegionIds[r!]) fail("invalid_table_span");
      for (let cc = c!; cc < c! + cs!; cc++) {
        const slot = rr * table.columns + cc;
        if (occupied[slot]) fail("overlapping_table_cells");
        occupied[slot] = 1; covered++;
      }
    }
    const region = regions.get(table.rowRegionIds[rowIndex]!)!;
    validateGeometry(cell, pages.get(region.pageIndex)!);
    if (cell.bounds && region.bounds) {
      const inner = cell.bounds, outer = region.bounds;
      if (inner.x < outer.x - 1e-8 || inner.y < outer.y - 1e-8
        || inner.x + inner.width > outer.x + outer.width + 1e-8
        || inner.y + inner.height > outer.y + outer.height + 1e-8) fail("invalid_cell_geometry");
    }
  }
  if (covered !== size) fail("table_grid_hole");
}

function validateRelations(input: unknown): ElementRelation[] {
  if (!Array.isArray(input)) fail("invalid_element_relations");
  return input.map(value => {
    const relation = record(value, "invalid_element_relation");
    exactKeys(relation, ["id", "type", "fromElementId", "toElementId"]);
    if ([relation.id, relation.fromElementId, relation.toElementId].some(v => typeof v !== "string" || !v)
      || !["CaptionOf", "FootnoteOf", "Continues"].includes(String(relation.type))) fail("invalid_element_relation");
    return relation as unknown as ElementRelation;
  });
}

function validateRelationReferences(relations: ElementRelation[], elements: Map<string, DocumentElement>): void {
  const ids = new Set<string>();
  const edges = new Set<string>();
  for (const relation of relations) {
    const from = elements.get(relation.fromElementId), to = elements.get(relation.toElementId);
    const edge = JSON.stringify([relation.type, relation.fromElementId, relation.toElementId]);
    if (ids.has(relation.id) || edges.has(edge) || !from || !to || from.id === to.id) fail("invalid_element_relation_reference");
    ids.add(relation.id); edges.add(edge);
    if (relation.type === "CaptionOf" && (!["Image", "Table"].includes(to.kind) || !["Paragraph", "Heading"].includes(from.kind))) fail("invalid_caption_relation");
    if (relation.type === "FootnoteOf" && from.kind !== "Paragraph") fail("invalid_footnote_relation");
    if (relation.type === "Continues" && from.kind !== to.kind) fail("invalid_continuation_relation");
  }
  // A continuation is a chain, never a loop or branching merge. Captions and footnotes may be shared.
  const continuations = relations.filter(r => r.type === "Continues");
  const next = new Map<string, string>(), targets = new Set<string>();
  for (const r of continuations) {
    if (next.has(r.fromElementId) || targets.has(r.toElementId)) fail("invalid_continuation_relation");
    next.set(r.fromElementId, r.toElementId); targets.add(r.toElementId);
  }
  const completed = new Set<string>();
  for (const id of next.keys()) {
    if (completed.has(id)) continue;
    const seen = new Set<string>();
    for (let current: string | undefined = id; current !== undefined && !completed.has(current); current = next.get(current)) {
      if (seen.has(current)) fail("invalid_continuation_relation");
      seen.add(current);
    }
    for (const visited of seen) completed.add(visited);
  }
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/** Lossy text view; canonical v2 cell states remain in Document IR. */
export function documentTableTextRows(table: NonNullable<DocumentElement["table"]>): string[][] {
  return table.rows.map(row => {
    if (!row.some(cell => typeof cell !== "string" && cell.column !== undefined)) {
      return row.length ? row.map(cell => typeof cell === "string" ? cell : cell.kind === "Text" ? cell.text : "")
        : Array<string>(table.columns).fill("");
    }
    const cells = Array<string>(table.columns).fill("");
    for (const cell of row) if (typeof cell !== "string") cells[cell.column!] = cell.kind === "Text" ? cell.text : "";
    return cells;
  });
}

export function renderDocumentElement(element: DocumentElement, regionId: string, version?: DocumentIr["schemaVersion"]): string {
  if (element.kind === "Table" && element.table) {
    if (version === "document-ir-v3" && !element.table.rows.length) return `<!-- empty-table:${encodeURIComponent(element.id)} -->`;
    const textRows = documentTableTextRows(element.table);
    const header = textRows[0] ?? Array.from({ length: element.table.columns }, () => "");
    const rows = textRows.filter((_, index) =>
      index > 0 && element.table!.rowRegionIds[index] === regionId);
    return [
      `| ${header.map(escapeCell).join(" | ")} |`,
      `| ${header.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`),
    ].join("\n");
  }
  if (element.kind === "Image" && element.image?.artifactId) {
    return `<!-- image:${element.id} artifact=${element.image.artifactId} ${element.image.width}x${element.image.height} -->`;
  }
  if (element.kind === "Image") {
    return `<!-- rendered-page:${element.id} ${element.image!.width}x${element.image!.height}${
      element.image!.sha256 ? ` sha256=${element.image!.sha256}` : ""
    } -->`;
  }
  const text = element.textRuns.filter((run) => run.regionId === undefined || run.regionId === regionId)
    .map((run) => run.text).join("");
  return element.kind === "Heading" ? `## ${text}` : text;
}

export function documentIrToMarkdown(document: DocumentIr): string {
  validateDocumentIr(document);
  const regions = new Map(document.regions.map((region) => [region.id, region]));
  const elements = new Map(document.elements.map((element) => [element.id, element]));
  const rendered = new Set<string>();
  const lines: string[] = document.schemaVersion === "document-ir-v3"
    ? ["<!-- lossy-projection:document-ir-v3; spans, polygons, relations and image bytes remain in Document IR -->"] : [];
  for (const page of document.pages) {
    lines.push(`<!-- page:index=${page.index}${page.label ? ` label=${page.label}` : ""} -->`);
    for (const regionId of page.readingOrder) {
      const element = elements.get(regions.get(regionId)!.elementId)!;
      if (rendered.has(element.id)) lines.push(`<!-- continued:${element.id} -->`);
      lines.push(renderDocumentElement(element, regionId, document.schemaVersion));
      rendered.add(element.id);
      lines.push("");
    }
  }
  return lines.join("\n");
}

export interface DocumentRagChunk {
  chunkIndex: number;
  pageIndex: number;
  pageLabel?: string;
  regionIds: string[];
  text: string;
}

export interface DocumentRagProjection {
  schemaVersion: "rag-projection-v1" | "rag-projection-v2";
  losses?: string[];
  chunks: DocumentRagChunk[];
}

export function documentIrToRagProjection(document: DocumentIr): DocumentRagProjection {
  validateDocumentIr(document);
  const regions = new Map(document.regions.map((region) => [region.id, region]));
  const elements = new Map(document.elements.map((element) => [element.id, element]));
  const chunks: DocumentRagChunk[] = [];
  let chunkIndex = 1;

  for (const page of document.pages) {
    const parts: string[] = [];
    for (const regionId of page.readingOrder) {
      const region = regions.get(regionId);
      if (!region) continue;
      const element = elements.get(region.elementId);
      if (!element) continue;
      const part = renderDocumentElement(element, regionId, document.schemaVersion).trim();
      if (part.length > 0) {
        parts.push(part);
      }
    }
    chunks.push({
      chunkIndex: chunkIndex++,
      pageIndex: page.index,
      ...(page.label !== undefined ? { pageLabel: page.label } : {}),
      regionIds: [...page.readingOrder],
      text: parts.join("\n\n"),
    });
  }

  return {
    schemaVersion: document.schemaVersion === "document-ir-v3" ? "rag-projection-v2" : "rag-projection-v1",
    ...(document.schemaVersion === "document-ir-v3" ? { losses: ["CellSpans", "Geometry", "ElementRelations", "ImageBytes"] } : {}),
    chunks,
  };
}

export interface UpdateTextCorrection {
  type: "UpdateText";
  elementId: string;
  regionId?: string;
  text: string;
  language?: string;
  direction?: TextDirection;
}

export interface ConfirmKindCorrection {
  type: "ConfirmKind";
  elementId: string;
  kind: "Heading" | "Paragraph" | "Table" | "Image";
}

export interface UpdateTableCellCorrection {
  type: "UpdateTableCell";
  elementId: string;
  row: number;
  column: number;
  text: string;
}

export interface SetReadingOrderCorrection {
  type: "SetReadingOrder";
  pageIndex: number;
  readingOrder: string[];
}

export type DocumentIrCorrection =
  | UpdateTableCellCorrection
  | UpdateTextCorrection
  | ConfirmKindCorrection
  | SetReadingOrderCorrection;

export function applyDocumentIrCorrections(
  document: DocumentIr,
  corrections: readonly DocumentIrCorrection[],
): DocumentIr {
  validateDocumentIr(document);
  if (!Array.isArray(corrections)) fail("invalid_corrections");
  const derived = structuredClone(document);

  const elementsMap = new Map(derived.elements.map((e) => [e.id, e]));
  const pagesMap = new Map(derived.pages.map((p) => [p.index, p]));

  for (const correction of corrections) {
    if (!correction || typeof correction !== "object") fail("invalid_correction");

    if (correction.type === "UpdateTableCell") {
      const element = elementsMap.get(correction.elementId);
      if (derived.schemaVersion !== "document-ir-v3" || !element?.table
        || !Number.isSafeInteger(correction.row) || !Number.isSafeInteger(correction.column)
        || typeof correction.text !== "string") fail("invalid_table_correction");
      const row = element.table.rows[correction.row];
      const index = row?.findIndex(cell => typeof cell !== "string" && cell.column === correction.column) ?? -1;
      if (!row || index < 0) fail("invalid_table_correction");
      const cell = row[index] as DocumentTableCell;
      const { kind, text: previousText, ...placement } = cell as DocumentTableCell & { text?: string };
      row[index] = { ...placement, ...(correction.text ? { kind: "Text", text: correction.text } : { kind: "Blank" }) };
      // Table text comes from cells; keep the redundant extraction text consistent in the derived artifact.
      element.textRuns = element.table.rows.flatMap((cells, r) => {
        const text = cells.map(c => typeof c === "string" ? c : c.kind === "Text" ? c.text : "").filter(Boolean).join(" | ");
        return text ? [{ text, source: "OwnerCorrection" as const, direction: element.textRuns[0]?.direction ?? "Neutral",
          regionId: element.table!.rowRegionIds[r]! }] : [];
      });
    } else if (correction.type === "UpdateText") {
      const element = elementsMap.get(correction.elementId);
      if (!element) fail("element_not_found");
      if (derived.schemaVersion === "document-ir-v3" && element.table) fail("use_table_cell_correction");
      if (element.kind === "Image") fail("cannot_edit_image_element_text");
      if (typeof correction.text !== "string" || correction.text.length === 0) fail("invalid_text_run");

      if (correction.regionId) {
        if (!element.regionIds.includes(correction.regionId)) fail("text_run_region_mismatch");
        if (element.regionIds.length > 1 && element.textRuns.some((run) => run.regionId === undefined)) {
          fail("ambiguous_text_correction_target");
        }
        const targetsRegion = (run: TextRun) => run.regionId === correction.regionId
          || (element.regionIds.length === 1 && run.regionId === undefined);
        const firstTargetIndex = element.textRuns.findIndex(targetsRegion);
        const existingRun = firstTargetIndex >= 0 ? element.textRuns[firstTargetIndex] : undefined;
        const replacement: TextRun = {
          text: correction.text,
          source: "OwnerCorrection",
          regionId: correction.regionId,
          direction: correction.direction ?? existingRun?.direction ?? "LTR",
          ...(correction.language ?? existingRun?.language
            ? { language: correction.language ?? existingRun?.language }
            : {}),
        };
        if (firstTargetIndex < 0) {
          element.textRuns.push(replacement);
        } else {
          element.textRuns = element.textRuns.flatMap((run, index) => {
            if (index === firstTargetIndex) return [replacement];
            return targetsRegion(run) ? [] : [run];
          });
        }
      } else {
        if (element.regionIds.length > 1 || element.textRuns.length > 1) {
          fail("ambiguous_text_correction_target");
        }
        const existingRun = element.textRuns[0];
        element.textRuns = [{
          text: correction.text,
          source: "OwnerCorrection" as const,
          direction: correction.direction ?? existingRun?.direction ?? "LTR",
          ...(element.regionIds[0] ? { regionId: element.regionIds[0] } : {}),
          ...(correction.language ?? existingRun?.language ? { language: correction.language ?? existingRun?.language } : {}),
        }];
      }
    } else if (correction.type === "ConfirmKind") {
      const element = elementsMap.get(correction.elementId);
      if (!element) fail("element_not_found");
      if (!["Heading", "Paragraph", "Table", "Image"].includes(correction.kind)) {
        fail("invalid_element_kind");
      }
      if (correction.kind === "Table" && !element.table) fail("missing_table_structure");
      if (correction.kind === "Image" && !element.image) fail("missing_image_structure");
      element.kind = correction.kind;
      if (correction.kind !== "Table") delete element.table;
      if (correction.kind !== "Image") delete element.image;
      delete element.typeHint;
    } else if (correction.type === "SetReadingOrder") {
      const page = pagesMap.get(correction.pageIndex);
      if (!page) fail("invalid_page");
      if (!Array.isArray(correction.readingOrder)) fail("invalid_reading_order");
      const currentRegions = [...page.readingOrder].sort();
      const requestedRegions = [...correction.readingOrder].sort();
      if (
        currentRegions.length !== requestedRegions.length
        || currentRegions.some((id, idx) => id !== requestedRegions[idx])
      ) {
        fail("invalid_reading_order");
      }
      page.readingOrder = [...correction.readingOrder];
    } else {
      fail("unknown_correction_type");
    }
  }

  return validateDocumentIr(derived);
}
