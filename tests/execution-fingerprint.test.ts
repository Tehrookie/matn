import assert from "node:assert/strict";
import test from "node:test";

import { executionFingerprint, pdfExecutionFingerprint } from "../src/execution/fingerprint.js";

const baseInput = {
  capability: { id: "InspectPdf", contractRevision: "inspect-pdf-v1" },
  providerRevision: "local-pypdf-5.9.0-v1",
  adapter: { id: "pypdf", revision: "pypdf-adapter-v1" },
  runtimeDependencies: { package: "pypdf", version: "5.9.0" },
  effectiveSettings: { language: "ara", options: { deskew: true, scale: 2 } },
  inputs: [
    { role: "document", position: 0, payloadSha256: "a".repeat(64) },
    { role: "appendix", position: 1, payloadSha256: "b".repeat(64) },
  ],
  declaredEffects: { promptRevision: "none", seed: 17 },
};

test("Execution Fingerprint is canonical for object keys and sensitive to every declared influence", () => {
  const fingerprint = executionFingerprint(baseInput);
  const reorderedObjectKeys = executionFingerprint({
    ...baseInput,
    effectiveSettings: { options: { scale: 2, deskew: true }, language: "ara" },
    runtimeDependencies: { version: "5.9.0", package: "pypdf" },
    declaredEffects: { seed: 17, promptRevision: "none" },
  });

  assert.equal(reorderedObjectKeys, fingerprint);
  assert.notEqual(executionFingerprint({
    ...baseInput,
    effectiveSettings: { ...baseInput.effectiveSettings, language: "eng" },
  }), fingerprint);
  assert.notEqual(executionFingerprint({
    ...baseInput,
    inputs: [...baseInput.inputs].reverse(),
  }), fingerprint);
  assert.notEqual(executionFingerprint({
    ...baseInput,
    inputs: [baseInput.inputs[0]!, { ...baseInput.inputs[1]!, payloadSha256: "c".repeat(64) }],
  }), fingerprint);
  assert.notEqual(executionFingerprint({
    ...baseInput,
    declaredEffects: { ...baseInput.declaredEffects, seed: 18 },
  }), fingerprint);
  assert.notEqual(executionFingerprint({
    ...baseInput,
    adapter: { ...baseInput.adapter, revision: "pypdf-adapter-v2" },
  }), fingerprint);
});
test("PDF Execution Fingerprint changes with the platform runtime revision", () => {
  const input = {
    capability: "InspectPdf" as const,
    contractRevision: "inspect-pdf-v1",
    providerRevision: "local-pypdf-5.9.0-v1",
    adapter: { id: "pypdf", revision: "pypdf-adapter-v1" },
    runtime: { package: "pypdf", version: "5.9.0" },
    effectiveSettings: {},
    inputPayloadSha256: "a".repeat(64),
  };

  assert.notEqual(
    pdfExecutionFingerprint({ ...input, runtimeRevision: "node-22.19.0-python-3.12" }),
    pdfExecutionFingerprint({ ...input, runtimeRevision: "node-22.19.0-python-3.13" }),
  );
});

test("ExtractDigitalPdf fingerprint distinguishes digital-pdf and pp-structurev3 adapters", () => {
  const base = {
    capability: "ExtractDigitalPdf" as const,
    contractRevision: "extract-digital-pdf-v1",
    runtimeRevision: "node-22.19.0-python-3.13",
    effectiveSettings: {},
    inputPayloadSha256: "a".repeat(64),
  };
  const digitalPdf = pdfExecutionFingerprint({
    ...base,
    providerRevision: "local-digital-pdf-v1",
    adapter: { id: "digital-pdf", revision: "digital-pdf-adapter-v1" },
    runtime: { package: "digital-pdf-runtime", version: "pypdf-5.9.0_pdfplumber-0.11.7_pypdfium2-4.30.0" },
  });
  const ppStructure = pdfExecutionFingerprint({
    ...base,
    providerRevision: "local-pp-structurev3-layout-v1",
    adapter: { id: "pp-structurev3", revision: "pp-structurev3-adapter-v1" },
    runtime: { package: "pp-structurev3-runtime", version: "paddlepaddle-3.3.0_paddleocr-3.7.0_paddlex-3.7.2_picodet-s_slanet-plus-v1" },
  });
  assert.notEqual(digitalPdf, ppStructure);
});

test("CorrectDocumentIr fingerprint incorporates corrections canonically and is sensitive to changes", () => {
  const base = {
    capability: "CorrectDocumentIr" as const,
    contractRevision: "correct-document-ir-v1",
    providerRevision: "local-document-correction-v1",
    adapter: { id: "document-correction", revision: "document-correction-adapter-v1" },
    runtimeRevision: "node-22.19.0",
    runtime: { package: "internal-corrector", version: "1.0.0" },
    effectiveSettings: {},
    inputPayloadSha256: "d".repeat(64),
  };

  const fp1 = pdfExecutionFingerprint({
    ...base,
    corrections: [
      { type: "UpdateText", elementId: "e-1", text: "New text" },
      { type: "ConfirmKind", elementId: "e-2", kind: "Heading" },
      { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-2", "r-1"] },
    ],
  });

  // Canonical ordering inside correction objects produces the identical fingerprint
  const fpCanonical = pdfExecutionFingerprint({
    ...base,
    corrections: [
      { text: "New text", type: "UpdateText", elementId: "e-1" },
      { kind: "Heading", elementId: "e-2", type: "ConfirmKind" },
      { readingOrder: ["r-2", "r-1"], pageIndex: 1, type: "SetReadingOrder" },
    ],
  });
  assert.equal(fp1, fpCanonical);

  // Different text produces different fingerprint
  const fpDifferentText = pdfExecutionFingerprint({
    ...base,
    corrections: [
      { type: "UpdateText", elementId: "e-1", text: "Other text" },
      { type: "ConfirmKind", elementId: "e-2", kind: "Heading" },
      { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-2", "r-1"] },
    ],
  });
  assert.notEqual(fp1, fpDifferentText);

  // Different kind produces different fingerprint
  const fpDifferentKind = pdfExecutionFingerprint({
    ...base,
    corrections: [
      { type: "UpdateText", elementId: "e-1", text: "New text" },
      { type: "ConfirmKind", elementId: "e-2", kind: "Paragraph" },
      { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-2", "r-1"] },
    ],
  });
  assert.notEqual(fp1, fpDifferentKind);

  // Different reading order produces different fingerprint
  const fpDifferentOrder = pdfExecutionFingerprint({
    ...base,
    corrections: [
      { type: "UpdateText", elementId: "e-1", text: "New text" },
      { type: "ConfirmKind", elementId: "e-2", kind: "Heading" },
      { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["r-1", "r-2"] },
    ],
  });
  assert.notEqual(fp1, fpDifferentOrder);

  // Empty corrections produces different fingerprint
  const fpEmpty = pdfExecutionFingerprint({
    ...base,
    corrections: [],
  });
  assert.notEqual(fp1, fpEmpty);
});
