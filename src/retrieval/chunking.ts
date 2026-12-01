import { createHash } from "node:crypto";
import { renderDocumentElement, type DocumentIr } from "../documents/document-ir.js";
import type { ChunkSetArtifact, ChunkSetChunk } from "./types.js";

export const CHUNKING_STRATEGY_ID = "document-ir-elements-v1";
export const CHUNKING_STRATEGY_REVISION = "chunk-strategy-elements-v1";
export const DEFAULT_MAX_TOKENS = 512;

function deterministicUuid(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function estimateTokens(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return Math.max(1, Math.ceil(words.length * 1.3));
}

export function chunkPlainText(text: string, documentRevisionId: string, maxTokens: number): ChunkSetArtifact {
  // Budget for the model prefix and special tokens. UTF-8 bytes also bound
  // segments containing Arabic, emoji or unbroken text more safely than word counts.
  const byteBudget = maxTokens - 16;
  const chunks: ChunkSetChunk[] = [];
  let pending = "";
  let pendingBytes = 0;
  const append = (value: string) => {
    const text = value.trim();
    if (!text) return;
    const chunkIndex = chunks.length;
    chunks.push({
      id: deterministicUuid(`${documentRevisionId}:${chunkIndex}:${text}`),
      chunkIndex, text, regionIds: [], elementIds: [], tokenEstimate: estimateTokens(text),
    });
  };
  for (const character of text.normalize("NFKC").trim().replace(/\s+/gu, " ")) {
    const bytes = Buffer.byteLength(character);
    if (pendingBytes + bytes > byteBudget) {
      const boundary = character === " " ? pending.length : pending.lastIndexOf(" ");
      const splitAt = boundary > 0 ? boundary : pending.length;
      append(pending.slice(0, splitAt));
      pending = pending.slice(splitAt).trimStart();
      pendingBytes = Buffer.byteLength(pending);
      if (pendingBytes + bytes > byteBudget) {
        append(pending);
        pending = "";
        pendingBytes = 0;
      }
    }
    if (pending || character !== " ") {
      pending += character;
      pendingBytes += bytes;
    }
  }
  append(pending);
  return {
    schemaVersion: "chunk-set-v1", documentRevisionId, chunks,
    strategy: { id: "plain-text-v1", revision: "chunk-strategy-plain-text-v1", maxTokens, overlapTokens: 0 },
  };
}

function splitTextIntoBoundedSegments(text: string, maxTokens: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (estimateTokens(trimmed) <= maxTokens) return [trimmed];

  const sentences = trimmed.split(/(?<=[.!?؟])\s+/);
  const segments: string[] = [];
  let currentSegment = "";

  for (const sentence of sentences) {
    const sTrimmed = sentence.trim();
    if (!sTrimmed) continue;

    const sTokens = estimateTokens(sTrimmed);
    if (sTokens > maxTokens) {
      if (currentSegment) {
        segments.push(currentSegment);
        currentSegment = "";
      }
      const words = sTrimmed.split(/\s+/).filter(Boolean);
      let wordBuf = "";
      for (const word of words) {
        const candidate = wordBuf ? `${wordBuf} ${word}` : word;
        if (estimateTokens(candidate) > maxTokens && wordBuf) {
          segments.push(wordBuf);
          wordBuf = word;
        } else {
          wordBuf = candidate;
        }
      }
      if (wordBuf) {
        segments.push(wordBuf);
      }
    } else {
      const candidate = currentSegment ? `${currentSegment} ${sTrimmed}` : sTrimmed;
      if (estimateTokens(candidate) > maxTokens && currentSegment) {
        segments.push(currentSegment);
        currentSegment = sTrimmed;
      } else {
        currentSegment = candidate;
      }
    }
  }

  if (currentSegment) {
    segments.push(currentSegment);
  }

  return segments;
}

export function chunkDocumentIr(
  documentIr: DocumentIr,
  documentRevisionId: string,
  options?: {
    maxTokens?: number;
    overlapTokens?: number;
    now?: () => Date;
  },
): ChunkSetArtifact {
  const maxTokens = options?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlapTokens = options?.overlapTokens ?? 0;

  const elementMap = new Map(documentIr.elements.map((el) => [el.id, el]));
  const regionMap = new Map(documentIr.regions.map((reg) => [reg.id, reg]));

  const chunks: ChunkSetChunk[] = [];
  let chunkIndex = 0;

  // Process pages in order
  const sortedPages = [...documentIr.pages].sort((a, b) => a.index - b.index);

  for (const page of sortedPages) {
    const pageIndex = page.index;
    const pageLabel = page.label ?? String(pageIndex);

    // Identify elements referenced on this page via readingOrder or regions
    const seenElementIds = new Set<string>();
    const pageElements: Array<{ elementId: string; regionIds: string[] }> = [];

    if (page.readingOrder && page.readingOrder.length > 0) {
      for (const regionId of page.readingOrder) {
        const region = regionMap.get(regionId);
        if (region && region.pageIndex === pageIndex) {
          if (!seenElementIds.has(region.elementId)) {
            seenElementIds.add(region.elementId);
            pageElements.push({ elementId: region.elementId, regionIds: [regionId] });
          } else {
            const entry = pageElements.find((e) => e.elementId === region.elementId);
            if (entry && !entry.regionIds.includes(regionId)) {
              entry.regionIds.push(regionId);
            }
          }
        }
      }
    }

    // Also include any other elements that have regions on this page
    for (const region of documentIr.regions) {
      if (region.pageIndex === pageIndex && !seenElementIds.has(region.elementId)) {
        seenElementIds.add(region.elementId);
        pageElements.push({ elementId: region.elementId, regionIds: [region.id] });
      }
    }

    // If an element had no regions but exists in documentIr, include if single page
    if (sortedPages.length === 1 && pageElements.length === 0) {
      for (const element of documentIr.elements) {
        pageElements.push({ elementId: element.id, regionIds: element.regionIds ?? [] });
      }
    }

    // Group or emit chunks per element or accumulated small elements
    let currentText = "";
    let currentRegionIds: string[] = [];
    let currentElementIds: string[] = [];

    const flushCurrent = () => {
      const trimmed = currentText.trim();
      if (!trimmed) return;
      const id = deterministicUuid(`${documentRevisionId}:${chunkIndex}:${trimmed}`);
      chunks.push({
        id,
        chunkIndex,
        text: trimmed,
        pageIndex,
        pageLabel,
        regionIds: [...currentRegionIds],
        elementIds: [...currentElementIds],
        tokenEstimate: estimateTokens(trimmed),
      });
      chunkIndex++;
      currentText = "";
      currentRegionIds = [];
      currentElementIds = [];
    };

    for (const { elementId, regionIds } of pageElements) {
      const element = elementMap.get(elementId);
      if (!element) continue;

      const elementText = documentIr.schemaVersion === "document-ir-v3"
        ? regionIds.map(id => renderDocumentElement(element, id, documentIr.schemaVersion)).join("\n").trim()
        : element.textRuns.map((r) => r.text).join(" ").trim();
      if (!elementText) continue;

      const elementTokens = estimateTokens(elementText);
      // If single element is very large, split into bounded segments
      if (elementTokens > maxTokens) {
        flushCurrent();
        const segments = splitTextIntoBoundedSegments(elementText, maxTokens);
        for (const segment of segments) {
          const id = deterministicUuid(`${documentRevisionId}:${chunkIndex}:${segment}`);
          chunks.push({
            id,
            chunkIndex,
            text: segment,
            pageIndex,
            pageLabel,
            regionIds: [...regionIds],
            elementIds: [elementId],
            tokenEstimate: estimateTokens(segment),
          });
          chunkIndex++;
        }
        continue;
      }

      // Check if adding this element exceeds maxTokens
      if (estimateTokens(currentText + " " + elementText) > maxTokens && currentText) {
        flushCurrent();
      }

      currentText = currentText ? `${currentText}\n${elementText}` : elementText;
      for (const rId of regionIds) {
        if (!currentRegionIds.includes(rId)) currentRegionIds.push(rId);
      }
      if (!currentElementIds.includes(elementId)) currentElementIds.push(elementId);
    }

    flushCurrent();
  }

  return {
    schemaVersion: "chunk-set-v1",
    strategy: {
      id: CHUNKING_STRATEGY_ID,
      revision: documentIr.schemaVersion === "document-ir-v3" ? "chunk-strategy-elements-v2" : CHUNKING_STRATEGY_REVISION,
      maxTokens,
      overlapTokens,
    },
    documentRevisionId,
    chunks,
  };
}
