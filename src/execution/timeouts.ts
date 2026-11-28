/** Independent bounds. Unknown completion estimates never become fabricated durations. */
export const maximumJobMilliseconds = 24 * 60 * 60_000;
export function attemptExecutionMilliseconds(adapter: string, capability: string): number {
  if (adapter === "azure-document-intelligence") return 23 * 60 * 60_000;
  if (adapter === "cloud-transcribe") return 10 * 60_000 + 90_000;
  if (adapter === "docling-layout") return 300_000;
  if (adapter === "pp-structurev3") return 180_000;
  if (adapter === "surya-2-gguf") return 3_600_000;
  if (capability === "OcrScannedPdf") return 180_000;
  if (capability === "Transcribe" || capability === "MediaNormalize") return 300_000;
  if (capability === "MediaFetch") return 120_000;
  if (capability === "InspectPdf" || capability === "ExtractDigitalPdf") return 35_000;
  return 60_000;
}
export function elapsedBudgetAvailable(createdAt: Date, now: Date, budgetMilliseconds: number): boolean {
  return Number.isFinite(budgetMilliseconds) && budgetMilliseconds > 0 && budgetMilliseconds <= maximumJobMilliseconds
    && now.getTime() < createdAt.getTime() + budgetMilliseconds;
}

export const providerOperationTimeouts = {
  azureRequestMilliseconds: 30_000,
  azureOperationMilliseconds: 23 * 60 * 60_000,
  cloudRequestMilliseconds: 90_000,
  cloudOperationMilliseconds: 600_000,
} as const;
