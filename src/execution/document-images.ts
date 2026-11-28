import { createHash } from "node:crypto";
import { documentImageDimensions } from "../documents/image.js";
import type { DocumentIr } from "../documents/document-ir.js";
import type { CandidatePublication, ExecutionContext } from "./worker-control.js";

/** Provider image candidates remain private until the complete document is validated and adopted. */
export async function stageDocumentImages(evidence: unknown, context: Pick<ExecutionContext, "stageOutput">, createId: () => string) {
  const value = evidence as { documentIr?: DocumentIr; imageCandidates?: Array<{ elementId: string; pngBase64: string }> };
  const document = value.documentIr ? structuredClone(value.documentIr) : undefined;
  const outputs: NonNullable<CandidatePublication["additionalOutputs"]> = [];
  if (value.imageCandidates !== undefined && !Array.isArray(value.imageCandidates)) throw new Error("invalid_image_candidates");
  const seen = new Set<string>();
  for (const candidate of value.imageCandidates ?? []) {
    if (!candidate || typeof candidate.elementId !== "string" || seen.has(candidate.elementId)
      || typeof candidate.pngBase64 !== "string" || candidate.pngBase64.length > 88 * 1024 ** 2
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(candidate.pngBase64)) throw new Error("invalid_image_candidates");
    const element = document?.elements.find(e => e.id === candidate.elementId);
    const region = document?.regions.find(r => r.id === element?.regionIds[0]);
    if (document?.schemaVersion !== "document-ir-v3" || !element?.image || !region || element.kind !== "Image") throw new Error("invalid_image_candidates");
    const bytes = Buffer.from(candidate.pngBase64, "base64");
    if (bytes.toString("base64") !== candidate.pngBase64) throw new Error("invalid_image_candidates");
    const dimensions = documentImageDimensions(bytes);
    if (dimensions.width !== element.image.width || dimensions.height !== element.image.height) throw new Error("invalid_image_dimensions");
    const artifactId = createId(), contentDescriptorId = createId();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const reference = await context.stageOutput(bytes);
    element.image = { ...element.image, artifactId, contentDescriptor: { id: contentDescriptorId, mediaType: "image/png", sizeBytes: bytes.length, sha256 },
      provenance: { pageIndex: region.pageIndex, regionId: region.id } };
    outputs.push({ artifactId, contentDescriptorId, outputPort: "images", mediaType: "image/png", reference, sha256, sizeBytes: bytes.length });
    seen.add(candidate.elementId);
  }
  return { document, outputs };
}
