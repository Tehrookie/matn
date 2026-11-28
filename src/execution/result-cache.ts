export type ResultCacheMode = "Use" | "Bypass";
export type ResultCacheSelectionPurpose = "Execution" | "ResultReuse";

export async function areResultCachePayloadsPresent(
  storageKeys: string[] | undefined,
  payloadExists: (storageKey: string) => Promise<boolean>,
): Promise<boolean> {
  if (!storageKeys || storageKeys.length === 0) return false;
  return (await Promise.all(storageKeys.map(payloadExists))).every(Boolean);
}

export async function orchestrateResultCache<Selection, Candidate extends { storageKeys: string[] }, Result>(
  input: {
    mode: ResultCacheMode;
    select: (purpose: ResultCacheSelectionPurpose) => Selection;
    fingerprint: (selection: Selection) => string;
    lookup: (fingerprint: string) => Promise<Candidate | undefined>;
    payloadExists: (storageKey: string) => Promise<boolean>;
    reuse: (selection: Selection, fingerprint: string, candidate: Candidate) => Promise<Result>;
    invalidate: (fingerprint: string) => Promise<void>;
    execute: (selection: Selection, fingerprint: string) => Promise<Result>;
  },
): Promise<Result> {
  if (input.mode === "Bypass") {
    const selection = input.select("Execution");
    return input.execute(selection, input.fingerprint(selection));
  }

  const reuseSelection = input.select("ResultReuse");
  const reuseFingerprint = input.fingerprint(reuseSelection);
  const candidate = await input.lookup(reuseFingerprint);
  if (candidate && await areResultCachePayloadsPresent(candidate.storageKeys, input.payloadExists)) {
    return input.reuse(reuseSelection, reuseFingerprint, candidate);
  }

  await input.invalidate(reuseFingerprint);
  const executionSelection = input.select("Execution");
  return input.execute(executionSelection, input.fingerprint(executionSelection));
}
