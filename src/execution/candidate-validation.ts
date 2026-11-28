import { createHash } from "node:crypto";
import { validateDocumentIr, type DocumentIr } from "../documents/document-ir.js";
import { ocrNormalizerAsset } from "./ocr-normalizer.js";

export function validateExtraction(value: unknown): DocumentIr | null {
  if (typeof value !== "object" || value === null || !("documentIr" in value)) return null;
  try {
    return validateDocumentIr((value as { documentIr: DocumentIr }).documentIr);
  } catch {
    return null;
  }
}

export function validateOcrEvidence(
  value: unknown,
  searchablePdf: Buffer,
  expectedProfile: "Fast" | "Balanced" | "Quality",
  expectedAdapter: { id: string; revision: string },
): DocumentIr | null {
  if (typeof value !== "object" || value === null) return null;
  const evidence = value as Record<string, unknown>;
  const validation = evidence.validation as Record<string, unknown> | undefined;
  const output = evidence.output as Record<string, unknown> | undefined;
  const sidecar = evidence.sidecar as Record<string, unknown> | undefined;
  const adapter = evidence.adapter as Record<string, unknown> | undefined;
  const normalizer = ocrNormalizerAsset(expectedAdapter.id);
  if (normalizer && (evidence.normalizer as { revision?: unknown } | undefined)?.revision !== normalizer.revision) return null;
  if (
    evidence.schemaVersion !== "ocr-scanned-pdf-evidence-v1"
    || evidence.profile !== expectedProfile
    || evidence.jobs !== 1
    || !Array.isArray(evidence.languages)
    || evidence.languages.join("+") !== "ara+eng"
    || sidecar?.used !== false
    || sidecar.legalRepresentation !== false
    || validation?.strictParsing !== "Passed"
    || validation.rendering !== "Passed"
    || validation.activeContent !== "Absent"
    || validation.unicodeTextLayer !== "Passed"
    || !Number.isSafeInteger(validation.pageCount)
    || (validation.pageCount as number) < 1
    || !Number.isSafeInteger(validation.textWordCount)
    || !Number.isSafeInteger(validation.alignedTextWords)
    || (validation.alignedTextWords as number) < Math.ceil((validation.textWordCount as number) / 2)
    || output?.mediaType !== "application/pdf"
    || output.sizeBytes !== searchablePdf.byteLength
    || output.sha256 !== createHash("sha256").update(searchablePdf).digest("hex")
    || adapter?.id !== expectedAdapter.id
    || adapter.revision !== expectedAdapter.revision
  ) return null;
  return validateExtraction(value);
}

