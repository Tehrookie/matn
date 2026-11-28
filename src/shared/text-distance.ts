/**
 * Pure text comparison primitives with no module ownership and no I/O.
 *
 * The Documents Golden Reference comparator and the Experiments evaluator measure character
 * error and order fidelity, and they must not be able to drift apart, so both use these
 * definitions rather than each keeping its own copy.
 */

export function levenshteinDistance(a: readonly string[] | string, b: readonly string[] | string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prevRow = new Array<number>(n + 1);
  let currRow = new Array<number>(n + 1);

  for (let j = 0; j <= n; j++) {
    prevRow[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    currRow[0] = i;
    const aItem = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const bItem = b[j - 1];
      const cost = aItem === bItem ? 0 : 1;
      currRow[j] = Math.min(
        prevRow[j]! + 1,       // deletion
        currRow[j - 1]! + 1,   // insertion
        prevRow[j - 1]! + cost // substitution
      );
    }
    const temp = prevRow;
    prevRow = currRow;
    currRow = temp;
  }

  return prevRow[n]!;
}

export function roundRatio(value: number): number {
  return Number(value.toFixed(4));
}

/**
 * Normalized character error rate. An empty reference is a full error unless the
 * hypothesis is also empty, so a case that expects no text never scores as free.
 */
export function characterErrorRate(reference: string, hypothesis: string): number {
  const referenceChars = Array.from(reference);
  const hypothesisChars = Array.from(hypothesis);
  if (referenceChars.length === 0) {
    return hypothesisChars.length === 0 ? 0 : 1;
  }
  return roundRatio(levenshteinDistance(referenceChars, hypothesisChars) / referenceChars.length);
}

/**
 * Collapses runs of whitespace into single spaces.
 *
 * Only the structural comparators apply this. The Documents Golden Reference comparator
 * normalizes because region and table-cell text carries layout whitespace that the
 * comparator never intended to score, while the Experiments character error rate compares the
 * published text exactly as it was extracted.
 */
export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/**
 * Order fidelity error: the fraction of reference tokens that do not appear in the
 * hypothesis in the same relative order.
 *
 * This is deliberately not a character error rate. A page whose words are all correct but
 * read in the wrong order has a perfect CER and a real reading-order defect, so measuring
 * order this way keeps the two axes genuinely independent. There is no pass mark: the
 * platform has no basis for inventing one, so the caller decides what the number means.
 */
export function tokenOrderErrorRate(reference: string, hypothesis: string): number | null {
  const referenceTokens = reference.trim().split(/\s+/).filter(Boolean);
  if (referenceTokens.length === 0) return null;
  const hypothesisTokens = hypothesis.trim().split(/\s+/).filter(Boolean);
  let previous = new Array<number>(hypothesisTokens.length + 1).fill(0);
  for (const referenceToken of referenceTokens) {
    const current = new Array<number>(hypothesisTokens.length + 1).fill(0);
    for (let j = 1; j <= hypothesisTokens.length; j++) {
      current[j] = referenceToken === hypothesisTokens[j - 1]
        ? previous[j - 1]! + 1
        : Math.max(previous[j]!, current[j - 1]!);
    }
    previous = current;
  }
  return roundRatio(1 - previous[hypothesisTokens.length]! / referenceTokens.length);
}
