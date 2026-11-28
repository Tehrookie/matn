import assert from "node:assert/strict";
import test from "node:test";
import { elapsedBudgetAvailable,maximumJobMilliseconds,attemptExecutionMilliseconds } from "../src/execution/timeouts.js";

test("retry elapsed budget expires at the exact boundary independently of a renewable lease",()=> {
  const created = new Date("2026-11-01T00:00:00Z");
  assert(elapsedBudgetAvailable(created,new Date(created.getTime()+999),1000));
  assert(!elapsedBudgetAvailable(created,new Date(created.getTime()+1000),1000));
  assert(!elapsedBudgetAvailable(created,created,maximumJobMilliseconds+1));
  assert(attemptExecutionMilliseconds("surya-2-gguf","OcrScannedPdf") <= maximumJobMilliseconds);
  assert(attemptExecutionMilliseconds("azure-document-intelligence","ExtractDigitalPdf") <= maximumJobMilliseconds);
});
