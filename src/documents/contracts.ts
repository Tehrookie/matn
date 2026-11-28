/** Engine-neutral document capability ports and publication policies. */
export const DOCUMENT_CAPABILITY_CONTRACTS = {
  InspectPdf: {
    inputs: { inputArtifact: "application/pdf" },
    outputs: {
      inspection: "application/vnd.personal-platform.pdf-inspection+json",
    },
  },
  ExtractDigitalPdf: {
    optionalOutputs: { images: "image/png" },
    inputs: { inputArtifact: "application/pdf" },
    outputs: {
      documentIr: "application/vnd.ppp.document-ir+json",
      markdown: "text/markdown; charset=utf-8",
    },
  },
  OcrScannedPdf: {
    optionalOutputs: { images: "image/png" },
    inputs: { inputArtifact: "application/pdf" },
    outputs: {
      searchablePdf: "application/pdf",
      documentIr: "application/vnd.ppp.document-ir+json",
    },
  },
  DeriveMarkdown: {
    inputs: { inputArtifact: "application/vnd.ppp.document-ir+json" },
    outputs: {
      markdown: "text/markdown; charset=utf-8",
    },
  },
} as const;

export const DOCUMENT_OUTPUT_POLICIES = {
  InspectPdf: {
    rawEvidenceMediaType: "application/vnd.pypdf.inspection+json",
    primaryMediaType: "application/vnd.personal-platform.pdf-inspection+json",
    primaryPort: "inspection",
    outputs(primaryArtifactId: string) {
      return { inspection: [primaryArtifactId] };
    },
  },
  ExtractDigitalPdf: {
    rawEvidenceMediaType: "application/vnd.personal-platform.digital-pdf-evidence+json",
    primaryMediaType: "application/vnd.personal-platform.document-ir+json",
    primaryPort: "documentIr",
    outputs(primaryArtifactId: string, additional: Array<{ artifactId: string; outputPort: string }>) {
      return {
        documentIr: [primaryArtifactId],
        ...(additional.some(output => output.outputPort === "images") ? { images: additional.filter(output => output.outputPort === "images").map(output => output.artifactId) } : {}),
        markdown: additional.filter((output) => output.outputPort === "markdown")
          .map((output) => output.artifactId),
      };
    },
  },
  OcrScannedPdf: {
    rawEvidenceMediaType: "application/vnd.personal-platform.ocr-evidence+json",
    primaryMediaType: "application/vnd.personal-platform.document-ir+json",
    primaryPort: "documentIr",
    outputs(primaryArtifactId: string, additional: Array<{ artifactId: string; outputPort: string }>) {
      return {
        documentIr: [primaryArtifactId],
        ...(additional.some(output => output.outputPort === "images") ? { images: additional.filter(output => output.outputPort === "images").map(output => output.artifactId) } : {}),
        searchablePdf: additional.filter((output) => output.outputPort === "searchablePdf")
          .map((output) => output.artifactId),
      };
    },
  },
  CorrectDocumentIr: {
    rawEvidenceMediaType: "application/vnd.personal-platform.document-correction-evidence+json",
    primaryMediaType: "application/vnd.personal-platform.document-ir+json",
    primaryPort: "documentIr",
    outputs(primaryArtifactId: string, additional: Array<{ artifactId: string; outputPort: string }>) {
      return {
        documentIr: [primaryArtifactId],
        markdown: additional.filter((output) => output.outputPort === "markdown")
          .map((output) => output.artifactId),
        ragProjection: additional.filter((output) => output.outputPort === "ragProjection")
          .map((output) => output.artifactId),
      };
    },
  },
  DeriveMarkdown: {
    rawEvidenceMediaType: "application/vnd.personal-platform.derive-markdown-evidence+json",
    primaryMediaType: "text/markdown; charset=utf-8",
    primaryPort: "markdown",
    outputs(primaryArtifactId: string) {
      return {
        markdown: [primaryArtifactId],
      };
    },
  },
} as const;

export interface PdfInspectionResult {
  schemaVersion: "pdf-inspection-v1";
  pageCount: number;
  encrypted: boolean;
  pdfVersion: string;
}
export function validateInspection(value: unknown): PdfInspectionResult | null {
  if (typeof value !== "object" || value === null) return null;
  const result = value as Record<string, unknown>;
  if (
    result.schemaVersion !== "pdf-inspection-v1"
    || !Number.isSafeInteger(result.pageCount)
    || (result.pageCount as number) < 1
    || typeof result.encrypted !== "boolean"
    || typeof result.pdfVersion !== "string"
    || !/^\d+\.\d+$/.test(result.pdfVersion)
  ) return null;
  return {
    schemaVersion: "pdf-inspection-v1",
    pageCount: result.pageCount as number,
    encrypted: result.encrypted,
    pdfVersion: result.pdfVersion,
  };
}

