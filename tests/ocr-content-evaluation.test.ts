import test from "node:test";
import assert from "node:assert/strict";
import { evaluateOcrContent, ocrWarningConfusionMatrix } from "../src/experiments/ocr-content-evaluation.js";

test("protected OCR facts retain numeric punctuation, occurrence counts, sentences and cell associations", () => {
  const reference = { importantNumbers: ["846.25", "17", "17"],
    requiredSentences: ["لا تسلم الشحنة قبل السداد", "Do not release before payment."],
    tableRows: [["Clips", "8", "114.00"], ["Trays", "3", "187.50"]] };
  const text = "لا تسلم الشحنة قبل السداد\nDO NOT RELEASE BEFORE PAYMENT. ٨٤٦.٢٥ 17 ١٧ Clips 8 114.00 Trays 3 187.50";
  assert.equal(evaluateOcrContent(reference, text, reference.tableRows).requiresImpactReview, false);
  const lost = evaluateOcrContent(reference, text.replace("٨٤٦.٢٥", "84625").replace("١٧", "")
    .replace("لا تسلم", "تسلم").replace("DO NOT RELEASE BEFORE PAYMENT.", ""),
    [["Clips", "8", "187.50"], ["Trays", "3", "114.00"]]);
  assert.deepEqual(lost.missingOrChangedNumbers, ["846.25", "17"]);
  assert.equal(lost.missingOrChangedSentences.length, 2);
  assert.equal(lost.missingOrChangedTableRows.length, 2);
});

test("moving an intact sentence is distinct from losing it; signed numbers stay distinct", () => {
  const reference = { importantNumbers: ["-12.5", "20%", "6284"], requiredSentences: ["Payment is not approved."] };
  assert.equal(evaluateOcrContent(reference, "20%\nPAYMENT IS NOT APPROVED.\n-12.5 RT-6284").requiresImpactReview, false);
  assert.deepEqual(evaluateOcrContent(reference, "12.5 20 RT-6284 Payment is not approved.").missingOrChangedNumbers, ["-12.5", "20%"]);
});

test("a blanket warning exposes false positives and undefined rates remain unmeasured", () => {
  assert.deepEqual(ocrWarningConfusionMatrix([{ materialError: true, warned: true }, { materialError: false, warned: true }]),
    { truePositive: 1, falseNegative: 0, falsePositive: 1, trueNegative: 0, recall: 1, falsePositiveRate: 1, precision: 0.5, evaluatedDocuments: 2 });
  assert.equal(ocrWarningConfusionMatrix([]).recall, null);
  assert.equal(ocrWarningConfusionMatrix([{ materialError: false, warned: true }]).recall, null);
});
