import { documentTableTextRows, type DocumentIr } from "./document-ir.js";
import {
  normalizeWhitespace,
  roundRatio,
  tokenOrderErrorRate,
} from "../shared/text-distance.js";

/**
 * The independent quality axes of the document and OCR Acceptance Corpus. They are
 * measured and reported separately on purpose: there is deliberately no overall score,
 * because a single number would let a strong CER hide a broken table or reading order.
 */
export const CORPUS_QUALITY_AXES = [
  "TextAccuracy",
  "Structure",
  "ReadingOrder",
  "Tables",
  "PdfSafety",
  "Resources",
] as const;

export type CorpusQualityAxis = typeof CORPUS_QUALITY_AXES[number];

export function isCorpusQualityAxis(value: string): value is CorpusQualityAxis {
  return (CORPUS_QUALITY_AXES as readonly string[]).includes(value);
}

/**
 * A Golden Reference fixes the expected outcome or the measuring basis of one Corpus
 * Input Case. Every field is optional and every field is declared by the corpus, never
 * guessed by the platform: an axis the reference does not declare is reported as
 * unmeasured rather than as passing.
 */
export interface GoldenReference {
  schemaVersion: "golden-reference-v1";
  /** Exact reference text for the character error rate of the case. */
  text?: string | undefined;
  structure?: GoldenReferenceStructure | undefined;
  readingOrder?: GoldenReferenceReadingOrder | undefined;
  tables?: GoldenReferenceTables | undefined;
  pdfSafety?: GoldenReferencePdfSafety | undefined;
  resources?: GoldenReferenceResources | undefined;
}

/** Per page, the semantic elements expected in reading order, optionally with their exact text. */
export interface GoldenReferenceStructure {
  pages: Array<{
    pageIndex: number;
    elements: Array<{ kind: GoldenReferenceElementKind; text?: string | undefined }>;
  }>;
}

export type GoldenReferenceElementKind = "Heading" | "Paragraph" | "Table" | "Image" | "Unknown";

/**
 * Per page, the reference reading-order text of the whole page. Reading order is measured as
 * order fidelity against the page text assembled in reading order, so a column order mistake
 * or a dropped segment is visible without depending on Adapter-owned region IDs.
 */
export interface GoldenReferenceReadingOrder {
  pages: Array<{ pageIndex: number; text: string }>;
}

export interface GoldenReferenceTables {
  tables: Array<{
    pageIndex: number;
    columns: number;
    rows: number;
    headerRow: string[];
  }>;
}

/**
 * Correctness expectations, never quality thresholds. Active content and render safety
 * are enforced by the Execution Candidate Result validator, so a Succeeded Trial is the
 * evidence that no active content survived; a Trial rejected by that validator is a
 * violation of this expectation rather than a low score.
 */
export interface GoldenReferencePdfSafety {
  pageCount: number;
  requiresUnicodeTextLayer: boolean;
  forbidsActiveContent: true;
}

/** Owner-declared resource ceilings. Absent means the axis is reported but never gated. */
export interface GoldenReferenceResources {
  maxDurationMilliseconds?: number | undefined;
  maxCpuMilliseconds?: number | undefined;
  maxPeakMemoryBytes?: number | undefined;
}

/**
 * The outcome of comparing one published Document IR against one Golden Reference on a
 * single axis. `errorRate` is `null` when the reference declares nothing for the axis,
 * which is a distinct state from a rate of zero.
 */
export interface GoldenReferenceAxisComparison {
  axis: CorpusQualityAxis;
  comparedItems: number;
  matchedItems: number;
  errorRate: number | null;
  mismatches: string[];
}

const MAX_RECORDED_MISMATCHES = 20;

function record(mismatches: string[], message: string): void {
  if (mismatches.length < MAX_RECORDED_MISMATCHES) mismatches.push(message);
}

function comparison(
  axis: CorpusQualityAxis,
  comparedItems: number,
  matchedItems: number,
  mismatches: string[],
): GoldenReferenceAxisComparison {
  return {
    axis,
    comparedItems,
    matchedItems,
    errorRate: comparedItems === 0 ? null : roundRatio((comparedItems - matchedItems) / comparedItems),
    mismatches,
  };
}

function normalized(text: string | undefined): string {
  return normalizeWhitespace(text ?? "");
}

/** The page's regions assembled in the Document IR's explicit reading order. */
export function readingOrderRegions(document: DocumentIr, pageIndex: number) {
  const page = document.pages.find((item) => item.index === pageIndex);
  if (!page) return [];
  return page.readingOrder.map((regionId) => {
    const region = document.regions.find((item) => item.id === regionId);
    const element = region
      ? document.elements.find((item) => item.id === region.elementId)
      : undefined;
    return { regionId, element, text: element ? normalized(element.textRuns.filter(run => document.schemaVersion !== "document-ir-v3" || run.regionId === undefined || run.regionId === regionId).map(run => run.text).join(" ")) : "" };
  });
}

function compareStructure(document: DocumentIr, reference: GoldenReferenceStructure): GoldenReferenceAxisComparison {
  const mismatches: string[] = [];
  let compared = 0;
  let matched = 0;
  for (const expectedPage of reference.pages) {
    const actual = readingOrderRegions(document, expectedPage.pageIndex);
    for (const [index, expected] of expectedPage.elements.entries()) {
      compared += 1;
      const observed = actual[index];
      if (!observed) {
        record(mismatches, `page ${expectedPage.pageIndex} position ${index + 1}: no element in reading order`);
        continue;
      }
      const observedKind = observed.element?.kind;
      const kindMatches = observedKind === expected.kind;
      const textMatches = expected.text === undefined || normalized(observed.text) === normalized(expected.text);
      if (kindMatches && textMatches) {
        matched += 1;
      } else {
        record(mismatches, `page ${expectedPage.pageIndex} position ${index + 1}: expected ${expected.kind}`
          + `${expected.text === undefined ? "" : ` "${expected.text}"`}`
          + `, observed ${observedKind ?? "nothing"} "${observed.text}"`);
      }
    }
  }
  return comparison("Structure", compared, matched, mismatches);
}

function compareReadingOrder(document: DocumentIr, reference: GoldenReferenceReadingOrder): GoldenReferenceAxisComparison {
  const mismatches: string[] = [];
  const rates: number[] = [];
  for (const expected of reference.pages) {
    const observedText = readingOrderRegions(document, expected.pageIndex)
      .map((entry) => entry.text)
      .filter((text) => text.length > 0)
      .join(" ");
    const rate = tokenOrderErrorRate(normalized(expected.text), observedText);
    if (rate === null) continue;
    rates.push(rate);
    if (rate > 0) {
      record(mismatches, `page ${expected.pageIndex}: reading order token error rate ${rate}`);
    }
  }
  if (rates.length === 0) {
    return comparison("ReadingOrder", 0, 0, mismatches);
  }
  // The published rate is the token-level order error across every declared page, so a page
  // with slight disorder reports a slight rate rather than a whole-page failure.
  const meanRate = rates.reduce((total, rate) => total + rate, 0) / rates.length;
  return {
    axis: "ReadingOrder",
    comparedItems: rates.length,
    matchedItems: rates.filter((rate) => rate === 0).length,
    errorRate: roundRatio(meanRate),
    mismatches,
  };
}

function compareTables(document: DocumentIr, reference: GoldenReferenceTables): GoldenReferenceAxisComparison {
  const mismatches: string[] = [];
  let compared = 0;
  let matched = 0;
  const observedByPage = new Map<number, Array<{ columns: number; rows: string[][] }>>();
  for (const page of document.pages) {
    observedByPage.set(page.index, readingOrderRegions(document, page.index)
      .map((entry) => entry.element)
      .filter((element): element is NonNullable<typeof element> => element?.kind === "Table")
      .map((element) => ({ columns: element.table?.columns ?? 0, rows: element.table ? documentTableTextRows(element.table) : [] })));
  }
  const consumed = new Map<number, number>();
  for (const expected of reference.tables) {
    const candidates = observedByPage.get(expected.pageIndex) ?? [];
    const position = consumed.get(expected.pageIndex) ?? 0;
    consumed.set(expected.pageIndex, position + 1);
    const observed = candidates[position];
    const check = (itemMatches: boolean, message: string): void => {
      compared += 1;
      if (itemMatches) {
        matched += 1;
      } else {
        record(mismatches, message);
      }
    };
    check(observed !== undefined && observed.columns === expected.columns,
      `page ${expected.pageIndex} table ${position + 1}: expected ${expected.columns} columns,`
      + ` observed ${observed?.columns ?? "no table"}`);
    check(observed !== undefined && observed.rows.length === expected.rows,
      `page ${expected.pageIndex} table ${position + 1}: expected ${expected.rows} rows,`
      + ` observed ${observed?.rows.length ?? "no table"}`);
    // The reference declares the header row only; body cell content is not a declared
    // expectation, so body text is never compared and never invented.
    for (const [column, expectedCell] of expected.headerRow.entries()) {
      check(observed !== undefined && normalized(observed.rows[0]?.[column]) === normalized(expectedCell),
        `page ${expected.pageIndex} table ${position + 1} header column ${column + 1}:`
        + ` expected ${JSON.stringify(expectedCell)},`
        + ` observed ${JSON.stringify(observed ? normalized(observed.rows[0]?.[column]) : undefined)}`);
    }
  }
  return comparison("Tables", compared, matched, mismatches);
}

/**
 * Compares the published Document IR against the case's Golden Reference on every axis the
 * reference declares. `TextAccuracy`, `PdfSafety` and `Resources` are not decided here:
 * text accuracy is measured by the Experiments evaluator against `GoldenReference.text`,
 * PDF safety by the Execution validator's Trial outcome, and resources by recorded
 * measurements, so this comparator returns only the structural axes it can prove.
 */
export function compareDocumentIrToGoldenReference(
  document: DocumentIr,
  reference: GoldenReference,
): GoldenReferenceAxisComparison[] {
  const comparisons: GoldenReferenceAxisComparison[] = [];
  if (reference.structure) comparisons.push(compareStructure(document, reference.structure));
  if (reference.readingOrder) comparisons.push(compareReadingOrder(document, reference.readingOrder));
  if (reference.tables) comparisons.push(compareTables(document, reference.tables));
  return comparisons;
}

export function validateGoldenReference(value: unknown, path = "goldenReference"): GoldenReference {
  const fail: (message: string) => never = (message) => {
    throw new Error(`invalid_golden_reference: ${path} ${message}`);
  };
  if (!value || typeof value !== "object") fail("must be a non-null object.");
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== "golden-reference-v1") fail('must declare schemaVersion "golden-reference-v1".');
  if (raw.text !== undefined && typeof raw.text !== "string") fail("text must be a string.");
  const numbers = (record: Record<string, unknown> | undefined, fields: readonly string[]): void => {
    if (record === undefined) return;
    for (const field of fields) {
      const candidate = record[field];
      if (candidate !== undefined && (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0)) {
        fail(`${field} must be a finite non-negative number.`);
      }
    }
  };
  if (raw.structure !== undefined) {
    const pages = (raw.structure as Record<string, unknown>).pages;
    if (!Array.isArray(pages) || pages.length === 0) fail("structure.pages must be a non-empty array.");
    for (const [index, page] of pages.entries()) {
      const pageRecord = page as Record<string, unknown>;
      if (!Number.isSafeInteger(pageRecord.pageIndex) || Number(pageRecord.pageIndex) < 1) {
        fail(`structure.pages[${index}].pageIndex must be an integer >= 1.`);
      }
      if (!Array.isArray(pageRecord.elements) || pageRecord.elements.length === 0) {
        fail(`structure.pages[${index}].elements must be a non-empty array.`);
      }
      for (const element of pageRecord.elements as Array<Record<string, unknown>>) {
        if (!["Heading", "Paragraph", "Table", "Image", "Unknown"].includes(String(element.kind))) {
          fail(`structure.pages[${index}].elements kind is not a legal Document IR element kind.`);
        }
        if (element.text !== undefined && typeof element.text !== "string") {
          fail(`structure.pages[${index}].elements text must be a string.`);
        }
      }
    }
  }
  if (raw.readingOrder !== undefined) {
    const pages = (raw.readingOrder as Record<string, unknown>).pages;
    if (!Array.isArray(pages) || pages.length === 0) fail("readingOrder.pages must be a non-empty array.");
    for (const [index, page] of pages.entries()) {
      const pageRecord = page as Record<string, unknown>;
      if (!Number.isSafeInteger(pageRecord.pageIndex) || Number(pageRecord.pageIndex) < 1) {
        fail(`readingOrder.pages[${index}].pageIndex must be an integer >= 1.`);
      }
      if (typeof pageRecord.text !== "string" || pageRecord.text.trim() === "") {
        fail(`readingOrder.pages[${index}].text must be a non-empty string.`);
      }
    }
  }
  if (raw.tables !== undefined) {
    const tables = (raw.tables as Record<string, unknown>).tables;
    if (!Array.isArray(tables) || tables.length === 0) fail("tables.tables must be a non-empty array.");
    for (const [index, table] of tables.entries()) {
      const tableRecord = table as Record<string, unknown>;
      if (!Number.isSafeInteger(tableRecord.pageIndex) || Number(tableRecord.pageIndex) < 1) {
        fail(`tables.tables[${index}].pageIndex must be an integer >= 1.`);
      }
      for (const field of ["columns", "rows"] as const) {
        if (!Number.isSafeInteger(tableRecord[field]) || Number(tableRecord[field]) < 1) {
          fail(`tables.tables[${index}].${field} must be an integer >= 1.`);
        }
      }
      if (!Array.isArray(tableRecord.headerRow) || tableRecord.headerRow.length !== Number(tableRecord.columns)) {
        fail(`tables.tables[${index}].headerRow must list exactly ${String(tableRecord.columns)} cells.`);
      }
    }
  }
  if (raw.pdfSafety !== undefined) {
    const safety = raw.pdfSafety as Record<string, unknown>;
    if (!Number.isSafeInteger(safety.pageCount) || Number(safety.pageCount) < 1) {
      fail("pdfSafety.pageCount must be an integer >= 1.");
    }
    if (typeof safety.requiresUnicodeTextLayer !== "boolean") {
      fail("pdfSafety.requiresUnicodeTextLayer must be a boolean.");
    }
    if (safety.forbidsActiveContent !== true) fail('pdfSafety.forbidsActiveContent must be true.');
  }
  if (raw.resources !== undefined) {
    if (typeof raw.resources !== "object" || raw.resources === null) fail("resources must be an object.");
    numbers(raw.resources as Record<string, unknown>, ["maxDurationMilliseconds", "maxCpuMilliseconds", "maxPeakMemoryBytes"]);
  }
  return {
    schemaVersion: "golden-reference-v1",
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(raw.structure !== undefined ? { structure: raw.structure as GoldenReferenceStructure } : {}),
    ...(raw.readingOrder !== undefined ? { readingOrder: raw.readingOrder as GoldenReferenceReadingOrder } : {}),
    ...(raw.tables !== undefined ? { tables: raw.tables as GoldenReferenceTables } : {}),
    ...(raw.pdfSafety !== undefined ? { pdfSafety: raw.pdfSafety as GoldenReferencePdfSafety } : {}),
    ...(raw.resources !== undefined ? { resources: raw.resources as GoldenReferenceResources } : {}),
  };
}
