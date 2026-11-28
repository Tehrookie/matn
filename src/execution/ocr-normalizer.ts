// Independent implementation asset: approved model/provider settings stay pinned.
export const suryaNormalizerAsset = {
  id: "surya-document-ir-normalizer",
  revision: "surya-table-context-v3",
} as const;

export function ocrNormalizerAsset(adapterId: string): typeof suryaNormalizerAsset | undefined {
  return adapterId === "surya-2-gguf"
    ? suryaNormalizerAsset : undefined;
}

export const documentNormalizerAsset = { id: "document-ir-normalizer", revision: "document-ir-v3-normalizer-v1" } as const;
export function documentNormalizer(adapterId: string): typeof documentNormalizerAsset | undefined {
  return ["digital-pdf", "azure-document-intelligence", "paddleocr-local-fast", "surya-2-gguf", "document-correction", "document-ir-markdown"].includes(adapterId)
    ? documentNormalizerAsset : undefined;
}
