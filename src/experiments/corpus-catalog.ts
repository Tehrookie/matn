import type { CorpusCaseDeclaration, CorpusRevision } from "./corpus.js";
import { validateCorpusRevision } from "./corpus.js";

/**
 * The exported document and OCR Acceptance Corpus.
 *
 * Each revision is a frozen declaration: case revisions, licences, sensitivity, risk tags
 * and Golden References. Nothing here is measured and nothing here is guessed. A case whose
 * document has not been ingested on this installation is declared as `AwaitingOwnerSource`
 * and is reported as such instead of being scored.
 *
 * Two rules constrain what may appear here:
 *
 * - No numeric quality threshold is declared. Thresholds are an output of calibrating
 *   Platform Defaults against a published Corpus Report, so declaring one in the catalog
 *   would be inventing the very evidence the Corpus exists to produce.
 * - The Owner Challenge Corpus needs the Owner's own private documents. Those cases are
 *   declared with an explicit unavailable reason and are never synthesized, and their
 *   Golden Reference stays pending until the Owner supplies the document.
 */

const CORE_LICENSE = {
  spdx: "CC0-1.0",
  redistributable: true,
  notes: "Synthesized by this repository's own generator scripts; no third-party document is used.",
};

const OWNER_LICENSE = {
  spdx: "Proprietary",
  redistributable: false,
  notes: "The Owner's own document. Never redistributed and never used outside this installation.",
};

const OWNER_SOURCE_UNAVAILABLE =
  "Requires the Owner's own private document; it is not synthesized and cannot be produced without them.";

const SLICE_DIMENSIONS = ["documentType", "language", "scriptDirection", "corpusRole", "holdout"] as const;

/**
 * What every declaration states for itself; the three factories below own the policy fields
 * (role, licence, sensitivity, coverage obligation, materializability and the slice axes the
 * report breaks results down by) so a case author cannot forget one.
 */
type CaseShape = Omit<CorpusCaseDeclaration,
  "role" | "license" | "holdout" | "sensitivity" | "disclosureAllowed" | "requiredForCoverage"
  |   "materializableByPlatform" | "unavailableReason" | "goldenReferencePending" | "slices" | "preprocessing">
  & {
    slices: Pick<CorpusCaseDeclaration["slices"], "documentType" | "language" | "scriptDirection">;
    preprocessing?: string[] | undefined;
  };

function coreCase(declaration: CaseShape, holdout = false): CorpusCaseDeclaration {
  return {
    ...declaration,
    role: "Core",
    license: CORE_LICENSE,
    sensitivity: "Internal",
    holdout,
    disclosureAllowed: false,
    requiredForCoverage: true,
    materializableByPlatform: true,
    preprocessing: declaration.preprocessing ?? [],
    slices: { ...declaration.slices, corpusRole: "Core", holdout: String(holdout) },
  };
}

function ownerChallengeCase(declaration: CaseShape, holdout = false): CorpusCaseDeclaration {
  return {
    ...declaration,
    role: "OwnerChallenge",
    license: OWNER_LICENSE,
    sensitivity: "OwnerPrivate",
    holdout,
    disclosureAllowed: false,
    requiredForCoverage: false,
    materializableByPlatform: false,
    unavailableReason: OWNER_SOURCE_UNAVAILABLE,
    goldenReferencePending: true,
    preprocessing: declaration.preprocessing ?? [],
    slices: { ...declaration.slices, corpusRole: "OwnerChallenge", holdout: String(holdout) },
  };
}

const EN_PROSE_LINES = [
  "Personal Processing Platform acceptance corpus.",
  "Deterministic digital English prose for extraction measurement.",
  "The third line closes the single column page.",
];

const EN_REPORT_LINES = [
  "Second digital English document for the corpus.",
  "Independent documents are required for critical risk coverage.",
  "This case is a holdout reserved from threshold derivation.",
];

const ARABIC_DIGITAL_LINES = ["تقرير عن المستندات العربية", "السطر الثاني من الصفحة", "السطر الثالث من الصفحة"];

const EXTRACT_CASES: CorpusCaseDeclaration[] = [
  coreCase({
    caseId: "core-extract-en-prose",
    caseRevision: 1,
    name: "Single column English prose",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:en", "scriptDirection:LTR", "features:prose"],
    criticalRisks: ["digital_text_extraction"],
    slices: { documentType: "digital", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-en-prose",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: EN_PROSE_LINES.join(" "),
      structure: { pages: [{ pageIndex: 1, elements: EN_PROSE_LINES.map((text) => ({ kind: "Paragraph", text })) }] },
      readingOrder: { pages: [{ pageIndex: 1, text: EN_PROSE_LINES.join(" ") }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-extract-en-report",
    caseRevision: 1,
    name: "Single column English report holdout",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:en", "scriptDirection:LTR", "features:prose"],
    criticalRisks: ["digital_text_extraction"],
    slices: { documentType: "digital", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-en-report",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: EN_REPORT_LINES.join(" "),
      structure: { pages: [{ pageIndex: 1, elements: EN_REPORT_LINES.map((text) => ({ kind: "Paragraph", text })) }] },
      readingOrder: { pages: [{ pageIndex: 1, text: EN_REPORT_LINES.join(" ") }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  coreCase({
    caseId: "core-extract-mixed-pages",
    caseRevision: 1,
    name: "Digital text page followed by a raster only page",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:mixed", "language:en", "scriptDirection:LTR", "features:raster-page"],
    criticalRisks: ["mixed_pdf_pages"],
    slices: { documentType: "mixed", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-mixed-pages",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "Digital page of a mixed document. The following page carries raster content only.",
      structure: { pages: [
        { pageIndex: 1, elements: [
          { kind: "Paragraph", text: "Digital page of a mixed document." },
          { kind: "Paragraph", text: "The following page carries raster content only." },
        ] },
        { pageIndex: 2, elements: [{ kind: "Image" }] },
      ] },
      readingOrder: { pages: [{ pageIndex: 1,
        text: "Digital page of a mixed document. The following page carries raster content only." }] },
      pdfSafety: { pageCount: 2, requiresUnicodeTextLayer: false, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-extract-mixed-raster",
    caseRevision: 1,
    name: "Arabic digital text page followed by a raster only page",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:mixed", "language:ar", "scriptDirection:RTL", "features:raster-page"],
    criticalRisks: ["mixed_pdf_pages", "rtl_reading_order"],
    slices: { documentType: "mixed", language: "ar", scriptDirection: "RTL" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-mixed-raster",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "صفحة رقمية عربية الصفحة الثانية مصورة",
      structure: { pages: [
        { pageIndex: 1, elements: [{ kind: "Paragraph" }, { kind: "Paragraph" }] },
        { pageIndex: 2, elements: [{ kind: "Image" }] },
      ] },
      readingOrder: { pages: [{ pageIndex: 1, text: "صفحة رقمية عربية الصفحة الثانية مصورة" }] },
      pdfSafety: { pageCount: 2, requiresUnicodeTextLayer: false, forbidsActiveContent: true },
    },
  }),
  coreCase({
    caseId: "core-extract-table-report",
    caseRevision: 1,
    name: "Ruled two column table",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:en", "scriptDirection:LTR", "features:table"],
    criticalRisks: ["table_structure"],
    slices: { documentType: "digital", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-table-report",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "Item | Count Alpha | 3",
      structure: { pages: [{ pageIndex: 1, elements: [{ kind: "Table" }] }] },
      readingOrder: { pages: [{ pageIndex: 1, text: "Item | Count Alpha | 3" }] },
      tables: { tables: [{ pageIndex: 1, columns: 2, rows: 2, headerRow: ["Item", "Count"] }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-extract-table-invoice",
    caseRevision: 1,
    name: "Ruled three column invoice table holdout",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:en", "scriptDirection:LTR", "features:table"],
    criticalRisks: ["table_structure"],
    slices: { documentType: "digital", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-table-invoice",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "Description | Quantity | Amount Widget | 2 | 19.50",
      structure: { pages: [{ pageIndex: 1, elements: [{ kind: "Table" }] }] },
      readingOrder: { pages: [{ pageIndex: 1, text: "Description | Quantity | Amount Widget | 2 | 19.50" }] },
      tables: { tables: [{ pageIndex: 1, columns: 3, rows: 2, headerRow: ["Description", "Quantity", "Amount"] }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  coreCase({
    caseId: "core-extract-rtl-arabic",
    caseRevision: 1,
    name: "Right to left Arabic digital document",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:ar", "scriptDirection:RTL", "features:prose"],
    criticalRisks: ["rtl_reading_order"],
    slices: { documentType: "digital", language: "ar", scriptDirection: "RTL" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-rtl-arabic",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: ARABIC_DIGITAL_LINES.join(" "),
      structure: { pages: [{ pageIndex: 1, elements: ARABIC_DIGITAL_LINES.map(() => ({ kind: "Paragraph" })) }] },
      readingOrder: { pages: [{ pageIndex: 1, text: ARABIC_DIGITAL_LINES.join(" ") }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-extract-bidi-lines",
    caseRevision: 1,
    name: "Bidirectional Arabic and Latin digital document",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:ar-en", "scriptDirection:BiDi", "features:prose"],
    criticalRisks: ["rtl_reading_order"],
    slices: { documentType: "digital", language: "ar-en", scriptDirection: "BiDi" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-bidi-lines",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "Invoice رقم 10045 Balance الرصيد 250.75 USD Due date تاريخ الاستحقاق",
      structure: { pages: [{ pageIndex: 1,
        elements: [{ kind: "Paragraph" }, { kind: "Paragraph" }, { kind: "Paragraph" }] }] },
      readingOrder: { pages: [{ pageIndex: 1,
        text: "Invoice رقم 10045 Balance الرصيد 250.75 USD Due date تاريخ الاستحقاق" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  coreCase({
    caseId: "core-extract-recovered-xref",
    caseRevision: 1,
    name: "Two page document recovered from a destroyed cross-reference table",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:recovered", "language:en", "scriptDirection:LTR", "features:recovery"],
    criticalRisks: ["pdf_recovery"],
    slices: { documentType: "recovered", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-recovered-xref",
    preprocessing: ["ingestion_pdf_recovery:pikepdf"],
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "Recovered page one line one Recovered page one line two "
        + "Recovered page two line one Recovered page two line two",
      structure: { pages: [
        { pageIndex: 1, elements: [
          { kind: "Paragraph", text: "Recovered page one line one" },
          { kind: "Paragraph", text: "Recovered page one line two" },
        ] },
        { pageIndex: 2, elements: [
          { kind: "Paragraph", text: "Recovered page two line one" },
          { kind: "Paragraph", text: "Recovered page two line two" },
        ] },
      ] },
      readingOrder: { pages: [
        { pageIndex: 1, text: "Recovered page one line one Recovered page one line two" },
        { pageIndex: 2, text: "Recovered page two line one Recovered page two line two" },
      ] },
      pdfSafety: { pageCount: 2, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-extract-recovered-trailer",
    caseRevision: 1,
    name: "Three page document recovered from a destroyed cross-reference table",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:recovered", "language:en", "scriptDirection:LTR", "features:recovery"],
    criticalRisks: ["pdf_recovery"],
    slices: { documentType: "recovered", language: "en", scriptDirection: "LTR" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-extract-recovered-trailer",
    preprocessing: ["ingestion_pdf_recovery:pikepdf"],
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "Second recovery document page one Second recovery document page two Second recovery document page three",
      structure: { pages: [
        { pageIndex: 1, elements: [{ kind: "Paragraph", text: "Second recovery document page one" }] },
        { pageIndex: 2, elements: [{ kind: "Paragraph", text: "Second recovery document page two" }] },
        { pageIndex: 3, elements: [{ kind: "Paragraph", text: "Second recovery document page three" }] },
      ] },
      readingOrder: { pages: [
        { pageIndex: 1, text: "Second recovery document page one" },
        { pageIndex: 2, text: "Second recovery document page two" },
        { pageIndex: 3, text: "Second recovery document page three" },
      ] },
      pdfSafety: { pageCount: 3, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  ownerChallengeCase({
    caseId: "owner-extract-ar-invoice",
    caseRevision: 1,
    name: "Owner's real Arabic invoice",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:ar", "scriptDirection:RTL", "features:table"],
    criticalRisks: ["digital_text_extraction", "table_structure", "rtl_reading_order"],
    slices: { documentType: "digital", language: "ar", scriptDirection: "RTL" },
    source: "Owner supplied document",
    goldenReference: { schemaVersion: "golden-reference-v1" },
  }),
  ownerChallengeCase({
    caseId: "owner-extract-en-contract",
    caseRevision: 1,
    name: "Owner's real multi column English contract",
    evaluationTarget: "ExtractDigitalPdf",
    riskTags: ["documentType:digital", "language:en", "scriptDirection:LTR", "features:columns"],
    criticalRisks: ["digital_text_extraction"],
    slices: { documentType: "digital", language: "en", scriptDirection: "LTR" },
    source: "Owner supplied document",
    goldenReference: { schemaVersion: "golden-reference-v1" },
  }, true),
];

const OCR_CASES: CorpusCaseDeclaration[] = [
  coreCase({
    caseId: "core-ocr-ar-invoice",
    caseRevision: 1,
    name: "Scanned Arabic invoice",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar", "scriptDirection:RTL", "features:scan"],
    criticalRisks: ["scanned_arabic_ocr"],
    slices: { documentType: "scanned", language: "ar", scriptDirection: "RTL" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-ocr-ar-invoice",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "فاتورة رقم 4821 المبلغ الإجمالي مئة ريال",
      readingOrder: { pages: [{ pageIndex: 1, text: "فاتورة رقم 4821 المبلغ الإجمالي مئة ريال" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-ocr-ar-letter",
    caseRevision: 1,
    name: "Scanned Arabic letter holdout",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar", "scriptDirection:RTL", "features:scan"],
    criticalRisks: ["scanned_arabic_ocr"],
    slices: { documentType: "scanned", language: "ar", scriptDirection: "RTL" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-ocr-ar-letter",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "خطاب إلى السيد مدير شكرا على حسن تعاونكم",
      readingOrder: { pages: [{ pageIndex: 1, text: "خطاب إلى السيد مدير شكرا على حسن تعاونكم" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  coreCase({
    caseId: "core-ocr-mixed-script",
    caseRevision: 1,
    name: "Scanned document mixing Latin and Arabic",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar-en", "scriptDirection:BiDi", "features:scan"],
    criticalRisks: ["scanned_mixed_script"],
    slices: { documentType: "scanned", language: "ar-en", scriptDirection: "BiDi" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-ocr-mixed-script",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "PLATFORM OCR 2026 وثيقة عربية English Reference رقم 7734",
      readingOrder: { pages: [{ pageIndex: 1,
        text: "PLATFORM OCR 2026 وثيقة عربية English Reference رقم 7734" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-ocr-mixed-script-form",
    caseRevision: 1,
    name: "Scanned bilingual form holdout",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar-en", "scriptDirection:BiDi", "features:scan"],
    criticalRisks: ["scanned_mixed_script"],
    slices: { documentType: "scanned", language: "ar-en", scriptDirection: "BiDi" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-ocr-mixed-script-form",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "FORM 22B الاسم الاسم الكامل Total 480.00 SAR",
      readingOrder: { pages: [{ pageIndex: 1,
        text: "FORM 22B الاسم الاسم الكامل Total 480.00 SAR" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  coreCase({
    caseId: "core-ocr-rtl-order",
    caseRevision: 1,
    name: "Scanned Arabic page with three ordered lines",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar", "scriptDirection:RTL", "features:scan"],
    criticalRisks: ["scanned_rtl_reading_order"],
    slices: { documentType: "scanned", language: "ar", scriptDirection: "RTL" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-ocr-rtl-order",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "السطر الأول للترتيب السطر الثاني للترتيب السطر الثالث للترتيب",
      readingOrder: { pages: [{ pageIndex: 1,
        text: "السطر الأول للترتيب السطر الثاني للترتيب السطر الثالث للترتيب" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }, true),
  coreCase({
    caseId: "core-ocr-rtl-sections",
    caseRevision: 1,
    name: "Scanned Arabic page with two titled sections",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar", "scriptDirection:RTL", "features:scan"],
    criticalRisks: ["scanned_rtl_reading_order"],
    slices: { documentType: "scanned", language: "ar", scriptDirection: "RTL" },
    source: "tests/acceptance/generate_corpus_pdfs.py core-ocr-rtl-sections",
    goldenReference: {
      schemaVersion: "golden-reference-v1",
      text: "عنوان القسم الأول نص القسم الأول عنوان القسم الثاني نص القسم الثاني",
      readingOrder: { pages: [{ pageIndex: 1,
        text: "عنوان القسم الأول نص القسم الأول عنوان القسم الثاني نص القسم الثاني" }] },
      pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true },
    },
  }),
  ownerChallengeCase({
    caseId: "owner-ocr-ar-handwritten",
    caseRevision: 1,
    name: "Owner's real handwritten Arabic scan",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar", "scriptDirection:RTL", "features:handwriting"],
    criticalRisks: ["scanned_arabic_ocr", "scanned_rtl_reading_order"],
    slices: { documentType: "scanned", language: "ar", scriptDirection: "RTL" },
    source: "Owner supplied document",
    goldenReference: { schemaVersion: "golden-reference-v1" },
  }),
  ownerChallengeCase({
    caseId: "owner-ocr-ar-low-quality",
    caseRevision: 1,
    name: "Owner's real low quality Arabic scan",
    evaluationTarget: "OcrScannedPdf",
    riskTags: ["documentType:scanned", "language:ar", "scriptDirection:RTL", "features:noise"],
    criticalRisks: ["scanned_arabic_ocr", "scanned_mixed_script"],
    slices: { documentType: "scanned", language: "ar", scriptDirection: "RTL" },
    source: "Owner supplied document",
    goldenReference: { schemaVersion: "golden-reference-v1" },
  }),
];

function revision(declaration: Omit<CorpusRevision, "fingerprint">): CorpusRevision {
  return validateCorpusRevision(declaration);
}

export const EXTRACT_CORPUS_REVISION = revision({
  corpusId: "document-ocr-corpus",
  revision: "extract-v1",
  changeNote: "Initial",
  evaluationTarget: "ExtractDigitalPdf",
  criticalRisks: [
    { riskId: "digital_text_extraction", description: "Embedded text of a born-digital PDF must reach Document IR." },
    { riskId: "mixed_pdf_pages", description: "A document mixing digital text pages and raster pages must not lose either." },
    { riskId: "table_structure", description: "Ruled tables must survive as tables with their cells, not as loose text." },
    { riskId: "rtl_reading_order", description: "Arabic and bidirectional text must be extracted in reading order." },
    { riskId: "pdf_recovery", description: "A repaired document must extract as completely as its recoverable pages allow." },
  ],
  sliceDimensions: [...SLICE_DIMENSIONS],
  cases: EXTRACT_CASES,
});

/** T94 correction candidate. Exporting permits measurement, not Owner approval/publication.
 * References and historical revisions stay unchanged; only digital fixture sources change.
 */
export const EXTRACT_CORPUS_V2_REVISION = revision({
  ...((({ fingerprint, ...declaration }) => declaration)(EXTRACT_CORPUS_REVISION)),
  revision: "extract-v2",
  previousRevision: "extract-v1",
  changeNote: "CaseCorrected",
  cases: EXTRACT_CORPUS_REVISION.cases.map(item => item.materializableByPlatform
    && !item.riskTags.includes("features:table") ? {
      ...item,
      caseRevision: item.caseRevision + 1,
      source: `tests/acceptance/generate_digital_corpus_v2.py ${item.caseId}`,
    } : item),
});

export const OCR_CORPUS_REVISION = revision({
  corpusId: "document-ocr-corpus",
  revision: "ocr-v1",
  changeNote: "Initial",
  evaluationTarget: "OcrScannedPdf",
  criticalRisks: [
    { riskId: "scanned_arabic_ocr", description: "Scanned Arabic must be recognized into a searchable PDF and Document IR." },
    { riskId: "scanned_mixed_script", description: "Latin and Arabic on one scanned page must both be recognized." },
    { riskId: "scanned_rtl_reading_order", description: "Recognized words must be assembled in right to left reading order." },
  ],
  sliceDimensions: [...SLICE_DIMENSIONS],
  cases: OCR_CASES,
});

/** T95 measurement candidate; source correction/publication still requires Owner review. */
export const OCR_CORPUS_V2_REVISION = revision({
  ...((({ fingerprint, ...declaration }) => declaration)(OCR_CORPUS_REVISION)),
  revision: "ocr-v2", previousRevision: "ocr-v1", changeNote: "CaseCorrected",
  cases: OCR_CORPUS_REVISION.cases.map(item => item.materializableByPlatform ? {
    ...item, caseRevision: item.caseRevision + 1,
    source: `tests/acceptance/generate_ocr_corpus_v2.py ${item.caseId}`,
  } : item),
});

export const DOCUMENT_OCR_CORPUS_REVISIONS: readonly CorpusRevision[] = [EXTRACT_CORPUS_REVISION, EXTRACT_CORPUS_V2_REVISION, OCR_CORPUS_REVISION, OCR_CORPUS_V2_REVISION];

export function findCorpusRevision(corpusId: string, revisionId: string): CorpusRevision | undefined {
  return DOCUMENT_OCR_CORPUS_REVISIONS
    .find((item) => item.corpusId === corpusId && item.revision === revisionId);
}

export function latestCorpusRevision(corpusId: string): CorpusRevision | undefined {
  return [...DOCUMENT_OCR_CORPUS_REVISIONS].reverse()
    .find((item) => item.corpusId === corpusId && item !== OCR_CORPUS_V2_REVISION);
}
