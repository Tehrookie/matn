/** Reference-based evaluation only. Never used to correct OCR or claim runtime
 * loss detection: an independent, sealed reference is required for every fact.
 * Whitespace/case changes are harmless here; numeric punctuation is preserved.
 */
export interface OcrContentReference {
  importantNumbers: string[];
  requiredSentences: string[];
  tableRows?: string[][];
}

const normalize = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();
// Preserve decimal/group punctuation and signs. Arabic-Indic digits are mapped by
// value; do not erase punctuation (846.25 and 84625 are different numbers).
const digits = (text: string) => text.replace(/[٠-٩۰-۹]/gu, value =>
  String("٠١٢٣٤٥٦٧٨٩".includes(value) ? "٠١٢٣٤٥٦٧٨٩".indexOf(value) : "۰۱۲۳۴۵۶۷۸۹".indexOf(value)));
const numbers = (text: string): string[] => digits(text).match(/(?:(?<![\p{L}\p{N}])[+−-])?[0-9]+(?:[.,٫٬:/-][0-9]+)*(?:[%٪])?/gu) ?? [];

export function evaluateOcrContent(reference: OcrContentReference, observedText: string, observedTableRows: string[][] = []) {
  const available = numbers(observedText);
  const missingOrChangedNumbers: string[] = [];
  for (const expected of reference.importantNumbers) {
    const value = digits(expected);
    const index = available.indexOf(value);
    if (index === -1) missingOrChangedNumbers.push(expected);
    else available.splice(index, 1); // repeated facts require repeated evidence
  }
  const normalized = normalize(observedText);
  const missingOrChangedSentences = reference.requiredSentences.filter(sentence => !normalized.includes(normalize(sentence)));
  const unmatchedRows = observedTableRows.map(row => row.map(normalize));
  const missingOrChangedTableRows: string[][] = [];
  for (const expected of reference.tableRows ?? []) {
    const index = unmatchedRows.findIndex(row => row.length === expected.length
      && row.every((cell, column) => cell === normalize(expected[column]!)));
    if (index === -1) missingOrChangedTableRows.push(expected);
    else unmatchedRows.splice(index, 1);
  }
  return { revision: "ocr-protected-content-evaluation-v1", missingOrChangedNumbers,
    missingOrChangedSentences, missingOrChangedTableRows,
    requiresImpactReview: Boolean(missingOrChangedNumbers.length || missingOrChangedSentences.length || missingOrChangedTableRows.length),
    limitation: "Reference mismatch requires impact adjudication; this is not a production detector, full semantic proof, or full-text CER." };
}

export function ocrWarningConfusionMatrix(rows: { materialError: boolean; warned: boolean }[]) {
  const tp = rows.filter(row => row.materialError && row.warned).length;
  const fn = rows.filter(row => row.materialError && !row.warned).length;
  const fp = rows.filter(row => !row.materialError && row.warned).length;
  const tn = rows.filter(row => !row.materialError && !row.warned).length;
  return { truePositive: tp, falseNegative: fn, falsePositive: fp, trueNegative: tn,
    recall: tp + fn ? tp / (tp + fn) : null,
    falsePositiveRate: fp + tn ? fp / (fp + tn) : null,
    precision: tp + fp ? tp / (tp + fp) : null,
    evaluatedDocuments: rows.length };
}
