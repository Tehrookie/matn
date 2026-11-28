import assert from "node:assert/strict";
import test from "node:test";

import { compareDocumentIrToGoldenReference, validateGoldenReference } from "../src/documents/golden-reference.js";
import { validateDocumentIr, type DocumentIr } from "../src/documents/document-ir.js";
import {
  CorpusError,
  buildCorpusReport,
  validateCorpusRevision,
  type CaseAdjudication,
  type CorpusCaseMaterialization,
  type CorpusPlatformDefaultRun,
  type CorpusRevision,
  type CorpusRunObservation,
} from "../src/experiments/corpus.js";
import { CORPUS_QUALITY_AXES } from "../src/documents/golden-reference.js";
import {
  DOCUMENT_OCR_CORPUS_REVISIONS,
  EXTRACT_CORPUS_REVISION,
  EXTRACT_CORPUS_V2_REVISION,
  OCR_CORPUS_REVISION,
  OCR_CORPUS_V2_REVISION,
  findCorpusRevision,
  latestCorpusRevision,
} from "../src/experiments/corpus-catalog.js";
import type { ExperimentManifest, ExperimentView } from "../src/experiments/types.js";

const clock = () => new Date("2026-09-27T09:00:00.000Z");
const authority = { clientIdentityId: "owner-client", authorizationGrantId: "grant-1" };

interface Block { id: string; kind: string; text: string; tableRows?: string[][] }

function legalDocumentIr(pages: Array<{ index: number; blocks: Block[] }>): DocumentIr {
  const defaultRows = [["Item", "Count"], ["Alpha", "3"]];
  const image = { source: "RenderedPage" as const, width: 612, height: 400, sha256: "c".repeat(64) };
  return validateDocumentIr({
    schemaVersion: "document-ir-v1",
    pages: pages.map((page) => ({
      index: page.index,
      label: String(page.index),
      width: 612,
      height: 792,
      readingOrder: page.blocks.map((block) => `region-${block.id}`),
    })),
    elements: pages.flatMap((page) => page.blocks.map((block) => {
      const rows = block.tableRows ?? defaultRows;
      return {
        id: `element-${block.id}`,
        kind: block.kind,
        textRuns: block.kind === "Table"
          ? rows.map((row) => ({ text: row.join(" | "), source: "EmbeddedText" as const,
            direction: "LTR" as const, regionId: `region-${block.id}` }))
          : block.kind === "Image"
            ? []
            : [{ text: block.text, source: "EmbeddedText" as const, direction: "LTR" as const, regionId: `region-${block.id}` }],
        regionIds: [`region-${block.id}`],
        ...(block.kind === "Table"
          ? { table: { columns: rows[0]!.length, rows, rowRegionIds: rows.map(() => `region-${block.id}`) } }
          : {}),
        ...(block.kind === "Image" ? { image } : {}),
      };
    })),
    regions: pages.flatMap((page) => page.blocks.map((block, index) => ({
      id: `region-${block.id}`,
      elementId: `element-${block.id}`,
      pageIndex: page.index,
      bounds: { x: 10, y: 10 + index * 30, width: 100, height: 20 },
      geometry: "Trusted",
    }))),
  });
}

test("a Golden Reference comparison scores each declared axis separately", () => {
  const document = legalDocumentIr([{ index: 1, blocks: [
    { id: "1-1", kind: "Paragraph", text: "First reference line." },
    { id: "1-2", kind: "Table", text: "" },
  ] }]);
  const reference = validateGoldenReference({
    schemaVersion: "golden-reference-v1",
    text: "First reference line.",
    structure: { pages: [{ pageIndex: 1, elements: [
      { kind: "Paragraph", text: "First reference line." }, { kind: "Table" }] }] },
    readingOrder: { pages: [{ pageIndex: 1, text: "First reference line." }] },
    tables: { tables: [{ pageIndex: 1, columns: 2, rows: 2, headerRow: ["Item", "Count"] }] },
  });
  const comparisons = compareDocumentIrToGoldenReference(document, reference);
  assert.deepEqual(comparisons.map((entry) => entry.axis), ["Structure", "ReadingOrder", "Tables"]);
  for (const comparison of comparisons) {
    assert.equal(comparison.errorRate, 0, comparison.axis);
    assert.deepEqual(comparison.mismatches, []);
  }
});

test("a reversed page text is visible on the ReadingOrder axis it belongs to", () => {
  const document = legalDocumentIr([{ index: 1, blocks: [
    { id: "1-1", kind: "Paragraph", text: "third second first" },
  ] }]);
  const comparisons = compareDocumentIrToGoldenReference(document, validateGoldenReference({
    schemaVersion: "golden-reference-v1",
    readingOrder: { pages: [{ pageIndex: 1, text: "first second third" }] },
  }));
  assert.equal(comparisons.length, 1);
  assert.equal(comparisons[0]!.axis, "ReadingOrder");
  assert.ok((comparisons[0]!.errorRate ?? 0) > 0);
});

test("a wrong element kind and a broken table are each visible on their own axis", () => {
  const document = legalDocumentIr([{ index: 1, blocks: [
    { id: "1-1", kind: "Table", text: "" },
    { id: "1-2", kind: "Paragraph", text: "Second line." },
  ] }]);
  const reference = validateGoldenReference({
    schemaVersion: "golden-reference-v1",
    structure: { pages: [{ pageIndex: 1, elements: [{ kind: "Paragraph" }, { kind: "Table" }] }] },
    tables: { tables: [{ pageIndex: 1, columns: 3, rows: 2, headerRow: ["Item", "Count", "Extra"] }] },
  });
  const comparisons = compareDocumentIrToGoldenReference(document, reference);
  const byAxis = new Map(comparisons.map((entry) => [entry.axis, entry]));
  assert.ok((byAxis.get("Structure")?.errorRate ?? 0) > 0);
  assert.ok((byAxis.get("Tables")?.errorRate ?? 0) > 0);
  assert.match(String(byAxis.get("Structure")?.mismatches.join(" ")), /expected Paragraph/);
});

test("an axis the Golden Reference does not declare is unmeasured rather than passing", () => {
  const document = legalDocumentIr([{ index: 1, blocks: [{ id: "1-1", kind: "Paragraph", text: "Only text." }] }]);
  const comparisons = compareDocumentIrToGoldenReference(document, validateGoldenReference({
    schemaVersion: "golden-reference-v1", text: "Only text.",
  }));
  assert.deepEqual(comparisons, []);
});

test("every critical risk of every exported revision has at least two independent declared cases", () => {
  for (const revision of DOCUMENT_OCR_CORPUS_REVISIONS) {
    assert.ok(revision.cases.length > 0);
    for (const risk of revision.criticalRisks) {
      const covering = revision.cases.filter((item) => item.criticalRisks.includes(risk.riskId));
      assert.ok(covering.length >= 2, `${revision.revision}/${risk.riskId} declares ${covering.length} cases`);
      // Independence is only provable for the cases the platform can build itself: each must
      // come from its own document generator.
      const core = covering.filter((item) => item.materializableByPlatform);
      assert.ok(core.length >= 2, `${revision.revision}/${risk.riskId} has ${core.length} reproducible cases`);
      assert.equal(new Set(core.map((item) => item.source)).size, core.length,
        `${revision.revision}/${risk.riskId} must not be covered by copies of one document`);
    }
    assert.ok(revision.cases.some((item) => item.holdout), `${revision.revision} must reserve holdout cases`);
    assert.ok(revision.cases.some((item) => item.role === "OwnerChallenge"),
      `${revision.revision} must declare an Owner Challenge Corpus`);
    for (const item of revision.cases) {
      assert.ok(item.license.spdx.length > 0 && item.license.notes.length > 0);
      assert.ok(item.sensitivity.length > 0);
      assert.equal(typeof item.disclosureAllowed, "boolean");
      assert.ok(item.caseRevision >= 1);
      assert.ok(item.goldenReferencePending || item.goldenReference.text || item.goldenReference.pdfSafety,
        `${item.caseId} declares nothing to measure`);
      if (!item.materializableByPlatform) {
        assert.ok(item.unavailableReason, `${item.caseId} must say why it is unavailable`);
      }
    }
  }
});

test("the exported corpus covers digital, scanned, mixed, recovered, Arabic, English, RTL and tables", () => {
  const cases = DOCUMENT_OCR_CORPUS_REVISIONS.flatMap((revision) => revision.cases);
  for (const expected of ["digital", "scanned", "mixed", "recovered"]) {
    assert.ok(cases.some((item) => item.slices.documentType === expected), `no ${expected} case is declared`);
  }
  for (const expected of ["en", "ar", "ar-en"]) {
    assert.ok(cases.some((item) => item.slices.language === expected), `no ${expected} case is declared`);
  }
  for (const expected of ["LTR", "RTL", "BiDi"]) {
    assert.ok(cases.some((item) => item.slices.scriptDirection === expected), `no ${expected} case is declared`);
  }
  assert.ok(cases.some((item) => item.riskTags.includes("features:table")));
  assert.ok(cases.some((item) => item.criticalRisks.includes("pdf_recovery")));
});

test("a corpus revision is fingerprinted over its own content and rejects an under-specified case", () => {
  assert.equal(findCorpusRevision("document-ocr-corpus", "ocr-v1"), OCR_CORPUS_REVISION);
  assert.equal(latestCorpusRevision("document-ocr-corpus"), OCR_CORPUS_REVISION);
  assert.equal(findCorpusRevision("document-ocr-corpus", "missing-v1"), undefined);
  const { fingerprint: pinned, ...declaration } = EXTRACT_CORPUS_REVISION;
  assert.equal(validateCorpusRevision(declaration).fingerprint, pinned);

  assert.throws(() => validateCorpusRevision({ ...declaration, criticalRisks: [{ riskId: "x" }] }),
    (error: unknown) => error instanceof CorpusError && error.code === "invalid_corpus_revision");
  assert.throws(() => validateCorpusRevision({
    ...declaration,
    cases: declaration.cases.map((item, index) => index === 0 ? { ...item, criticalRisks: ["undeclared"] } : item),
  }), CorpusError);
});

test("a Golden Reference may not be pending for a case the coverage verdict depends on", () => {
  const { fingerprint: _, ...declaration } = OCR_CORPUS_REVISION;
  assert.throws(() => validateCorpusRevision({
    ...declaration,
    cases: declaration.cases.map((item) => item.caseId === "core-ocr-ar-invoice"
      ? { ...item, goldenReference: { schemaVersion: "golden-reference-v1" }, goldenReferencePending: true } : item),
  }), (error: unknown) => error instanceof CorpusError && /goldenReferencePending/.test(error.message));
});

function manifestFor(revision: CorpusRevision, caseIds: readonly string[]): ExperimentManifest {
  return {
    schemaVersion: "experiment-manifest-v1",
    name: `corpus run ${revision.revision}`,
    evaluationTarget: revision.evaluationTarget,
    catalogSnapshotId: "snapshot-1",
    seed: 7,
    repetitionCount: 2,
    inputSet: {
      revision: revision.revision,
      cases: revision.cases.filter((item) => caseIds.includes(item.caseId)).map((item) => ({
        caseId: item.caseId,
        name: item.name,
        inputArtifactId: `artifact-${item.caseId}`,
        slices: { ...item.slices, caseRevision: String(item.caseRevision) },
        ...(item.goldenReference.text ? { groundTruth: { text: item.goldenReference.text } } : {}),
      })),
    },
    variants: [{
      variantId: "platform-default",
      name: "Platform Default",
      capability: revision.evaluationTarget,
      providerRevisionId: "provider-default",
      role: "Baseline" as const,
    }],
    evaluationContract: {
      contractRevision: "eval-1",
      evaluationMethod: "automated" as const,
      eligibilityGates: [],
      metrics: [{ metricId: "cer", name: "CER", unit: "ratio", direction: "lower_is_better" as const, aggregationMethod: "mean" as const }],
    },
    selectionPolicy: {
      policyRevision: "select-1",
      rankedObjectives: [{ metricId: "cer", direction: "minimize" as const }],
      noImplicitOverallScore: true as const,
    },
    resourceProtocol: { protocolRevision: "resource-1", environment: {}, mode: "warm" as const, concurrencyLimit: 1 },
    budget: {},
    reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
  };
}

interface HarnessOptions {
  repetitionCount?: number;
  failedTrial?: boolean;
  /** Marks only the first N Platform Default runs as eligible evidence. */
  eligibleRunLimit?: number;
  duplicateDigest?: boolean;
}

/** Builds a completed Experiment whose Trials faithfully execute the pinned revision. */
function harness(revision: CorpusRevision, options: HarnessOptions = {}) {
  const {
    repetitionCount = 2, failedTrial = false, eligibleRunLimit = Number.POSITIVE_INFINITY, duplicateDigest = false,
  } = options;
  const caseIds = revision.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(revision, caseIds);
  const trials: Array<Record<string, unknown>> = [];
  const runs: CorpusPlatformDefaultRun[] = [];
  let slot = 0;
  for (const declaration of revision.cases.filter((item) => caseIds.includes(item.caseId))) {
    for (let repetitionIndex = 1; repetitionIndex <= repetitionCount; repetitionIndex++) {
      const operationRunId = `operation-run-${++slot}`;
      const succeeded = !(failedTrial && declaration.caseId === caseIds[0]);
      trials.push({
        id: `trial-${slot}`,
        experimentId: "experiment-1",
        caseId: declaration.caseId,
        variantId: "platform-default",
        repetitionIndex,
        scheduleSlot: slot,
        operationRunId,
        status: succeeded ? "Succeeded" : "Failed",
        executionOutcome: {
          status: succeeded ? "Succeeded" : "Failed",
          operationRunId,
          ...(succeeded
            ? { durationMilliseconds: 120, cpuMilliseconds: 90, peakMemoryBytes: 1_000_000,
              outputArtifacts: [{ port: "documentIr", artifactId: `output-${slot}` }] }
            : { errorCode: "ocr_failed" }),
        },
        evaluationOutcome: {
          status: succeeded ? "Completed" : "Failed",
          metrics: succeeded ? { cer: 0.12 } : {},
          missingMetrics: succeeded ? [] : ["cer"],
        },
        eligibilityOutcome: { status: "Eligible", passedGates: [], failedGates: [] },
      });
      runs.push({
        operationRunId,
        variantId: "platform-default",
        caseId: declaration.caseId,
        repetitionIndex,
        providerRevision: "local-tesseract-5.5.0-v1",
        catalogSnapshot: "catalog-revision-1",
        eligible: runs.length < eligibleRunLimit,
        recordedAt: "2026-09-27T08:00:00.000Z",
      });
    }
  }
  const view = {
    schemaVersion: "experiment-v1",
    id: "experiment-1",
    name: manifest.name,
    status: "Completed",
    manifest,
    manifestFingerprint: "fingerprint-1",
    coverage: {
      totalPlannedTrials: trials.length, executedTrials: trials.length, succeededTrials: trials.length,
      failedTrials: 0, coveragePercentage: 100, byVariant: {}, byCase: {}, bySlice: {},
    },
    sliceSummaries: [],
    paretoFront: [],
    trials,
    selections: [],
    createdAt: "2026-09-27T07:00:00.000Z",
    completedAt: "2026-09-27T08:00:00.000Z",
  } as unknown as ExperimentView;
  const materializations: CorpusCaseMaterialization[] = caseIds.map((caseId, index) => ({
    corpusId: revision.corpusId,
    caseId,
    caseRevision: revision.cases.find((item) => item.caseId === caseId)!.caseRevision,
    inputArtifactId: `artifact-${caseId}`,
    contentSha256: duplicateDigest ? "d".repeat(64) : `${index}`.repeat(64),
    mediaType: "application/pdf",
    authority,
    recordedAt: "2026-09-27T07:30:00.000Z",
  }));
  return { view, manifest, materializations, runs, caseIds };
}

/** The Document IR a perfectly conforming Adapter would publish for a declared case. */
function conformingDocumentIr(revision: CorpusRevision, caseId: string): DocumentIr {
  const declaration = revision.cases.find((item) => item.caseId === caseId)!;
  const expectedTables = declaration.goldenReference.tables?.tables ?? [];
  const expected = declaration.goldenReference.structure?.pages
    ?? (declaration.goldenReference.readingOrder?.pages ?? []).map((page) => ({ pageIndex: page.pageIndex, elements: [] }));
  const first = declaration.goldenReference.readingOrder?.pages[0]?.text ?? declaration.goldenReference.text ?? "";
  let tableIndex = 0;
  const pages = expected.map((page) => ({
    index: page.pageIndex,
    blocks: page.elements.map((element, index) => {
      const block: Block = {
        id: `${page.pageIndex}-${index + 1}`,
        kind: element.kind,
        text: element.kind === "Image" ? "" : element.text ?? `reference line ${index + 1}`,
      };
      if (element.kind !== "Table") return block;
      const table = expectedTables[tableIndex++];
      const header = table?.headerRow ?? ["Item", "Count"];
      block.tableRows = [header, ...Array.from({ length: Math.max((table?.rows ?? 2) - 1, 1) },
        (_, row) => header.map((cell) => `${cell.toLowerCase()}${row + 1}`))];
      return block;
    }),
  }));
  if (pages.length === 0 || pages[0]!.blocks.length === 0) {
    return legalDocumentIr([{ index: 1, blocks: [{ id: "1-1", kind: "Paragraph", text: first }] }]);
  }
  return legalDocumentIr(pages);
}

function build(
  revision: CorpusRevision,
  options: HarnessOptions = {},
  observe?: (caseId: string) => CorpusRunObservation | undefined,
) {
  const built = harness(revision, options);
  return buildCorpusReport({
    reportId: "report-1",
    revision,
    experiment: built.view,
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: async ({ caseId, outputs }) => {
      if (!outputs.some((entry) => entry.port === "documentIr")) return undefined;
      return observe
        ? observe(caseId)
        : { documentIr: conformingDocumentIr(revision, caseId), searchablePdfPublished: true };
    },
    clock,
  });
}

test("a fully covered corpus reports every axis per slice, without an overall score", async () => {
  const report = await build(OCR_CORPUS_REVISION);
  assert.equal(report.status, "Draft");
  assert.equal(report.verdict, "Valid", JSON.stringify(report.verdictReasons, null, 2));
  assert.deepEqual(report.unresolvedAnomalyIds, []);
  assert.equal(report.corpusRevision, "ocr-v1");
  assert.equal(report.evaluationTarget, "OcrScannedPdf");
  assert.ok(report.thresholdCalibration.eligible);
  assert.ok(report.thresholdCalibration.eligiblePlatformDefaultRunIds.length >= 2);
  assert.deepEqual(
    report.thresholdCalibration.measuredHoldoutCaseIds,
    OCR_CORPUS_REVISION.cases.filter((item) => item.holdout).map((item) => item.caseId),
  );
  assert.deepEqual(report.thresholdCalibration.thresholdEligibleCaseIds,
    report.cases.filter((item) => item.thresholdEligible).map((item) => item.caseId));
  assert.equal(
    report.thresholdCalibration.thresholdEligibleCaseIds
      .some((caseId) => report.thresholdCalibration.measuredHoldoutCaseIds.includes(caseId)),
    false,
    "a Holdout Case may be measured but must never be a basis for a threshold",
  );
  assert.ok(report.criticalRiskCoverage.every((coverage) => coverage.sufficient));
  assert.ok(report.platformDefaultRuns.length >= 2);

  const dimensions = new Set(report.axes.map((axis) => axis.sliceDimension));
  assert.ok(dimensions.has("all") && dimensions.has("language") && dimensions.has("scriptDirection"));
  const overall = new Set(report.axes.filter((axis) => axis.sliceDimension === "all").map((axis) => axis.axis));
  for (const axis of ["TextAccuracy", "ReadingOrder", "PdfSafety", "Resources"] as const) {
    assert.ok(overall.has(axis), `axis ${axis} must be reported for the whole corpus`);
  }
  for (const axis of report.axes) {
    assert.equal(axis.direction, "lower_is_better");
    assert.ok(axis.evidence.length > 0, `${axis.axis}/${axis.sliceValue} must cite its cases`);
    if (axis.axis !== "Resources") {
      assert.ok(axis.value !== null && axis.value >= 0 && axis.value <= 1, `${axis.axis}/${axis.sliceValue} must be a rate`);
    }
  }
  assert.equal(JSON.stringify(report).includes("overallScore"), false);
  assert.equal(CORPUS_QUALITY_AXES.length, 6);
});

test("the digital revision measures structure, tables and PDF safety for every declared axis", async () => {
  const report = await build(EXTRACT_CORPUS_REVISION);
  assert.equal(report.verdict, "Valid", JSON.stringify(report.verdictReasons, null, 2));
  for (const axis of ["TextAccuracy", "Structure", "ReadingOrder", "Tables", "PdfSafety"] as const) {
    assert.ok(report.declaredAxes.includes(axis), `the digital revision must declare the ${axis} axis`);
  }
  for (const axis of CORPUS_QUALITY_AXES) {
    const summary = report.axes.find((entry) => entry.axis === axis && entry.sliceDimension === "all");
    assert.ok(summary && summary.measuredCases > 0, `the ${axis} axis must carry a measurement`);
  }
  const tableCases = report.cases.filter((item) => item.riskTags.includes("features:table"));
  assert.equal(tableCases.length >= 2, true, "the tables axis needs at least two cases");
  const mixedCases = report.cases.filter((item) => item.slices.documentType === "mixed");
  assert.equal(mixedCases.length >= 2, true, "the mixed-document risk needs at least two cases");
  const recoveredCases = report.cases.filter((item) => item.slices.documentType === "recovered");
  assert.equal(recoveredCases.length >= 2, true, "the recovery risk needs at least two cases");
  for (const coverage of report.criticalRiskCoverage) {
    assert.equal(coverage.sufficient, true, `${coverage.riskId}: ${coverage.reason}`);
  }
  // Every resource metric keeps its own unit; milliseconds and bytes are never averaged.
  const resourceMetrics = report.axes.filter((entry) => entry.sliceDimension === "all" && entry.axis === "Resources");
  assert.deepEqual(resourceMetrics.map((entry) => entry.metricId).sort(),
    ["cpu_ms", "duration_ms", "peak_memory_bytes"]);
  for (const metric of resourceMetrics) {
    assert.ok(metric.unmeasuredCases >= 0, `${metric.metricId} must not report a negative unmeasured count`);
    assert.equal(metric.unit, metric.metricId === "peak_memory_bytes" ? "bytes" : "milliseconds");
  }
});

test("a declared axis with no evidence left is reported, not treated as a pass", async () => {
  // Two Core cases declare a table expectation, and the published Document IR of neither could
  // be read. Nothing was wrong and nothing was right: the axis simply has no evidence.
  const revision = validateCorpusRevision({
    corpusId: "document-ocr-corpus",
    revision: "probe-v1",
    changeNote: "Initial",
    evaluationTarget: "ExtractDigitalPdf",
    criticalRisks: [{ riskId: "table_probe", description: "A ruled table must survive as a table." }],
    sliceDimensions: ["documentType"],
    cases: ["probe-a", "probe-b"].map((caseId) => ({
      caseId,
      caseRevision: 1,
      name: caseId,
      role: "Core" as const,
      holdout: false,
      evaluationTarget: "ExtractDigitalPdf" as const,
      riskTags: ["features:table"],
      criticalRisks: ["table_probe"],
      slices: { documentType: "digital" },
      source: `tests/acceptance/generate_corpus_pdfs.py ${caseId}`,
      license: { spdx: "CC0-1.0", redistributable: true, notes: "synthetic" },
      sensitivity: "Internal" as const,
      disclosureAllowed: false,
      requiredForCoverage: true,
      materializableByPlatform: true,
      preprocessing: [],
      goldenReference: {
        schemaVersion: "golden-reference-v1" as const,
        text: `${caseId} reference line`,
        tables: { tables: [{ pageIndex: 1, columns: 2, rows: 2, headerRow: ["Item", "Count"] }] },
        pdfSafety: { pageCount: 1, requiresUnicodeTextLayer: true, forbidsActiveContent: true as const },
      },
    })),
  });
  const report = await build(revision, {}, () => undefined);
  assert.ok(report.declaredAxes.includes("Tables"), "the revision declares the Tables axis");
  assert.equal(report.axes.some((entry) => entry.axis === "Tables" && entry.measuredCases > 0), false);
  assert.equal(report.verdict, "NeedsHumanReview");
  const reason = report.verdictReasons.find((entry) => entry.code === "axis_unmeasured");
  assert.ok(reason, "the report must name the declared axis that has no measurement");
  assert.match(reason.message, /Tables/);
  assert.ok(reason.evidence.length > 0);
  assert.ok(report.verdictReasons.some((entry) => entry.code === "anomalies_awaiting_adjudication"));
});

test("a critical risk without two independent materialized cases is InsufficientCoverage", async () => {
  const { fingerprint: _, ...declaration } = OCR_CORPUS_REVISION;
  const revision = validateCorpusRevision({
    ...declaration,
    cases: declaration.cases.filter((item) => item.caseId !== "core-ocr-rtl-sections"),
  });
  const report = await build(revision);
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "critical_risk_coverage_insufficient"));
  assert.equal(report.thresholdCalibration.eligible, false);
});

test("two cases sharing one document do not count as independent coverage", async () => {
  const report = await build(OCR_CORPUS_REVISION, { duplicateDigest: true });
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.anomalies.some((anomaly) => anomaly.code === "duplicate_case_content"));
  assert.ok(report.criticalRiskCoverage.some((coverage) => !coverage.sufficient));
});

test("fewer than two eligible Platform Default runs is InsufficientCoverage", async () => {
  const oneRun = await build(OCR_CORPUS_REVISION, { eligibleRunLimit: 1 });
  assert.equal(oneRun.verdict, "InsufficientCoverage");
  assert.ok(oneRun.verdictReasons.some((reason) => reason.code === "insufficient_platform_default_runs"));
  assert.equal(oneRun.thresholdCalibration.eligible, false);
});

test("a failed Trial is an unresolved correctness anomaly that makes the report Invalid", async () => {
  const report = await build(OCR_CORPUS_REVISION, { failedTrial: true });
  assert.equal(report.verdict, "Invalid");
  assert.ok(report.anomalies.some((anomaly) => anomaly.code === "execution_failed" && anomaly.severity === "Blocking"));
  assert.ok(report.unresolvedAnomalyIds.length > 0);
  for (const reason of report.verdictReasons) assert.ok(reason.evidence.length > 0, reason.code);
});

test("an Experiment that did not run the pinned corpus revision is refused rather than scored", async () => {
  const built = harness(OCR_CORPUS_REVISION);
  const report = await buildCorpusReport({
    reportId: "report-2",
    revision: OCR_CORPUS_REVISION,
    experiment: { ...built.view, manifest: { ...built.manifest, inputSet: { ...built.manifest.inputSet, revision: "ocr-v0" } } },
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: async () => undefined,
    clock,
  });
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "corpus_revision_mismatch"));
  assert.deepEqual(report.platformDefaultRuns, []);
  assert.deepEqual(report.axes, []);
});

test("an Input Case that drops the case revision or the reference text is not a faithful run", async () => {
  const built = harness(OCR_CORPUS_REVISION);
  const weakened = {
    ...built.manifest,
    inputSet: {
      ...built.manifest.inputSet,
      cases: built.manifest.inputSet.cases.map((item) => ({ ...item, groundTruth: undefined })),
    },
  };
  const report = await buildCorpusReport({
    reportId: "report-3",
    revision: OCR_CORPUS_REVISION,
    experiment: { ...built.view, manifest: weakened },
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: async () => undefined,
    clock,
  });
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "input_case_not_faithful"));
});

test("a report refuses an Experiment that uses another Artifact for a registered case", async () => {
  const built = harness(OCR_CORPUS_REVISION);
  const cases = built.manifest.inputSet.cases.map((item, index) =>
    index === 0 ? { ...item, inputArtifactId: "unrelated-artifact" } : item);
  const report = await buildCorpusReport({
    reportId: "wrong-artifact", revision: OCR_CORPUS_REVISION,
    experiment: { ...built.view, manifest: { ...built.manifest,
      inputSet: { ...built.manifest.inputSet, cases } } },
    materializations: built.materializations, platformDefaultRuns: built.runs, authority,
    observeRun: async ({ caseId }) => ({ documentIr: conformingDocumentIr(OCR_CORPUS_REVISION, caseId),
      searchablePdfPublished: true }), clock,
  });
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "input_case_not_faithful"));
});

test("each materialized Core Case needs two eligible Platform Default runs", async () => {
  const built = harness(OCR_CORPUS_REVISION);
  const firstCase = built.caseIds[0];
  const runs = built.runs.filter((run) => run.caseId !== firstCase || run.repetitionIndex === 1);
  const report = await buildCorpusReport({
    reportId: "one-case-run", revision: OCR_CORPUS_REVISION, experiment: built.view,
    materializations: built.materializations, platformDefaultRuns: runs, authority,
    observeRun: async ({ caseId }) => ({ documentIr: conformingDocumentIr(OCR_CORPUS_REVISION, caseId),
      searchablePdfPublished: true }), clock,
  });
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "insufficient_case_platform_default_runs"));
});

test("a bad second repetition fails structural and PDF checks with its own Trial evidence", async () => {
  const built = harness(OCR_CORPUS_REVISION);
  const firstCase = built.caseIds[0];
  const report = await buildCorpusReport({
    reportId: "bad-second-run", revision: OCR_CORPUS_REVISION, experiment: built.view,
    materializations: built.materializations, platformDefaultRuns: built.runs, authority,
    observeRun: async ({ caseId, repetitionIndex }) => {
      const documentIr = conformingDocumentIr(OCR_CORPUS_REVISION, caseId);
      if (caseId === firstCase && repetitionIndex === 2) documentIr.pages.length = 0;
      return { documentIr, searchablePdfPublished: true };
    }, clock,
  });
  assert.equal(report.verdict, "Invalid");
  assert.ok(report.anomalies.some((anomaly) => anomaly.code === "pdf_safety_violation"
    && anomaly.repetitionIndex === 2 && anomaly.evidence.includes("trial:trial-2")));
});

test("an Owner Challenge case is reported as awaiting the Owner instead of being scored", async () => {
  const report = await build(OCR_CORPUS_REVISION);
  const ownerCase = report.cases.find((item) => item.role === "OwnerChallenge");
  assert.ok(ownerCase, "the Owner Challenge Corpus must appear in the report");
  assert.equal(ownerCase.materialization, "AwaitingOwnerSource");
  assert.equal(ownerCase.thresholdEligible, false);
  assert.match(String(ownerCase.thresholdIneligibleReason), /Owner/);
  assert.equal(report.thresholdCalibration.eligible, true);
});

test("a reversed reading order is graded on its own axis without becoming a correctness failure", async () => {
  const built = harness(OCR_CORPUS_REVISION);
  const report = await buildCorpusReport({
    reportId: "report-4",
    revision: OCR_CORPUS_REVISION,
    experiment: built.view,
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: async ({ caseId }) => {
      const declaration = OCR_CORPUS_REVISION.cases.find((item) => item.caseId === caseId)!;
      const reference = declaration.goldenReference.readingOrder?.pages[0];
      if (!reference) return undefined;
      return {
        documentIr: legalDocumentIr([{ index: reference.pageIndex, blocks: [
          { id: "1-1", kind: "Paragraph", text: [...reference.text.split(" ")].reverse().join(" ") },
        ] }]),
        searchablePdfPublished: true,
      };
    },
    clock,
  });
  const readingOrder = report.axes.find((axis) => axis.axis === "ReadingOrder" && axis.sliceDimension === "all");
  assert.ok((readingOrder?.value ?? 0) > 0, "a reversed page must be visible on the ReadingOrder axis");
  assert.equal(report.verdict, "Valid");
});

test("a proposed case change cannot waive a blocking anomaly on the old revision", async () => {
  const built = harness(OCR_CORPUS_REVISION, { failedTrial: true });
  const observing = async ({ caseId, outputs }: { caseId: string; outputs: ReadonlyArray<{ port: string }> }) =>
    outputs.some((output) => output.port === "documentIr")
      ? { documentIr: conformingDocumentIr(OCR_CORPUS_REVISION, caseId), searchablePdfPublished: true }
      : undefined;
  const measured = await buildCorpusReport({
    reportId: "report-5",
    revision: OCR_CORPUS_REVISION,
    experiment: built.view,
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: observing,
    clock,
  });
  assert.equal(measured.verdict, "Invalid");
  const partial = await buildCorpusReport({
    reportId: "report-5",
    revision: OCR_CORPUS_REVISION,
    experiment: built.view,
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: observing,
    adjudications: [adjudicationFor(measured, measured.unresolvedAnomalyIds[0]!)],
    clock,
  });
  assert.deepEqual(partial.unresolvedAnomalyIds, measured.unresolvedAnomalyIds);

  const report = await buildCorpusReport({
    reportId: "report-5",
    revision: OCR_CORPUS_REVISION,
    experiment: built.view,
    materializations: built.materializations,
    platformDefaultRuns: built.runs,
    authority,
    observeRun: observing,
    adjudications: measured.unresolvedAnomalyIds.map((anomalyId) => adjudicationFor(measured, anomalyId)),
    clock,
  });
  assert.deepEqual(report.unresolvedAnomalyIds, measured.unresolvedAnomalyIds);
  assert.equal(report.adjudicationIds.length, measured.unresolvedAnomalyIds.length);
  assert.equal(report.verdict, "Invalid");
  assert.equal(report.corpusRevision, "ocr-v1", "adjudicating never rewrites the observed revision");
  assert.deepEqual(measured.anomalies, report.anomalies, "the anomaly history is unchanged");
});

function adjudicationFor(
  report: Awaited<ReturnType<typeof buildCorpusReport>>,
  anomalyId: string,
): CaseAdjudication {
  const anomaly = report.anomalies.find((item) => item.anomalyId === anomalyId)!;
  return {
    schemaVersion: "case-adjudication-v1",
    id: `adjudication-${anomalyId}`,
    reportId: report.id,
    corpusId: report.corpusId,
    corpusRevision: report.corpusRevision,
    caseId: anomaly.caseId,
    caseRevision: anomaly.caseRevision,
    anomalyId: anomaly.anomalyId,
    anomalyCode: anomaly.code,
    finding: anomaly.finding,
    evidence: anomaly.evidence,
    decision: "CaseWithdrawn",
    rationale: "The document could not be produced on this installation; it is withdrawn in a new revision.",
    resultingCorpusRevision: "ocr-v2",
    authority,
    createdAt: clock().toISOString(),
  };
}

test("a corpus report carries evidence references for its verdict", async () => {
  const report = await build(OCR_CORPUS_REVISION, { failedTrial: true });
  assert.ok(report.evidence.length > 0);
  assert.ok(report.evidence.some((entry) => entry.startsWith("corpus:document-ocr-corpus:ocr-v1:")));
  assert.ok(report.evidence.some((entry) => entry.startsWith("experiment:experiment-1:")));
  assert.ok(report.evidence.some((entry) => entry.startsWith("risk:")));
  assert.ok(report.evidence.some((entry) => entry.startsWith("operation-run:")));
  assert.ok(report.evidence.some((entry) => entry.startsWith("anomaly:")));
});


test("T94 corrects fixture identity without mutating historical references or implicit corpus selection", () => {
  assert.equal(EXTRACT_CORPUS_REVISION.fingerprint, "be491305ed86cb20d2856060c8cd7415756f2c5c17ed228936eb75107a3f167e");
  assert.notEqual(EXTRACT_CORPUS_V2_REVISION.fingerprint, EXTRACT_CORPUS_REVISION.fingerprint);
  assert.equal(EXTRACT_CORPUS_V2_REVISION.previousRevision, "extract-v1");
  assert.equal(latestCorpusRevision("document-ocr-corpus"), OCR_CORPUS_REVISION);
  for (const original of EXTRACT_CORPUS_REVISION.cases) {
    const proposed = EXTRACT_CORPUS_V2_REVISION.cases.find(item => item.caseId === original.caseId)!;
    assert.deepEqual(proposed.goldenReference, original.goldenReference);
    assert.deepEqual(proposed.preprocessing, original.preprocessing);
    if (original.materializableByPlatform && !original.riskTags.includes("features:table")) {
      assert.equal(proposed.caseRevision, 2);
      assert.match(proposed.source, /generate_digital_corpus_v2/);
    } else assert.deepEqual(proposed, original);
  }
});


test("T95 OCR source correction is explicit and preserves all references and private cases", () => {
  assert.equal(latestCorpusRevision("document-ocr-corpus"), OCR_CORPUS_REVISION);
  assert.notEqual(OCR_CORPUS_V2_REVISION.fingerprint, OCR_CORPUS_REVISION.fingerprint);
  assert.equal(OCR_CORPUS_V2_REVISION.previousRevision, "ocr-v1");
  for (const original of OCR_CORPUS_REVISION.cases) {
    const candidate = OCR_CORPUS_V2_REVISION.cases.find(item => item.caseId === original.caseId)!;
    assert.deepEqual(candidate.goldenReference, original.goldenReference);
    assert.equal(candidate.holdout, original.holdout);
    if (original.materializableByPlatform) {
      assert.equal(candidate.caseRevision, original.caseRevision + 1);
      assert.match(candidate.source, /generate_ocr_corpus_v2/);
    } else assert.deepEqual(candidate, original);
  }
});
