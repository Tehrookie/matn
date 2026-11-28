import assert from "node:assert/strict";
import test from "node:test";
import { isSuryaInferenceProcess, suryaInferenceSocket } from "./acceptance/surya-process-observer.js";

test("cancellation observer excludes real runtime-probe argv before checking inference sockets", () => {
  // Captured from actual frozen-image /proc; the old observer failed on this argv.
  assert.equal(isSuryaInferenceProcess(["/opt/surya-runtime/backend/llama-server", "--version"]), false);
  assert.equal(isSuryaInferenceProcess(["/opt/pypdf/bin/python", "/app/dist/src/execution/adapters/surya_pdf.py", "--runtime-probe"]), false);
  assert.equal(suryaInferenceSocket(["/opt/surya-runtime/backend/llama-server", "--version"]), undefined);
});
test("cancellation observer retains active Surya OCR descendants", () => {
  for (const mode of ["ocr"]) {
    assert.equal(isSuryaInferenceProcess(["/opt/pypdf/bin/python", "/app/dist/src/execution/adapters/surya_pdf.py", mode, "Quality"]), true);
  }
  const argv = ["/opt/surya-runtime/backend/llama-server", "-m", "/opt/surya-runtime/surya-2.gguf", "--host", "/tmp/worker-exec-real/surya-pages/inference.sock"];
  assert.equal(isSuryaInferenceProcess(argv), true);
  assert.equal(suryaInferenceSocket(argv), "/tmp/worker-exec-real/surya-pages/inference.sock");
});
