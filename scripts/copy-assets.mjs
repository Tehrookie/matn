import { cp, mkdir } from "node:fs/promises";

await mkdir("dist/src/web", { recursive: true });
await cp("src/web/public", "dist/src/web/public", { recursive: true });
await mkdir("dist/src/infrastructure", { recursive: true });
await cp("src/infrastructure/migrations", "dist/src/infrastructure/migrations", {
  recursive: true,
});
await mkdir("dist/src/execution/adapters", { recursive: true });
await cp("src/execution/adapters/adapter_common.py", "dist/src/execution/adapters/adapter_common.py");
await cp("src/execution/adapters/pypdf_inspect.py", "dist/src/execution/adapters/pypdf_inspect.py");
await cp("src/execution/adapters/pdf_extract.py", "dist/src/execution/adapters/pdf_extract.py");
await cp("src/execution/adapters/ocr_text_layout.py", "dist/src/execution/adapters/ocr_text_layout.py");
await cp("src/execution/adapters/pdf_output.py", "dist/src/execution/adapters/pdf_output.py");
await cp("src/execution/adapters/ocr_pdf_layout.py", "dist/src/execution/adapters/ocr_pdf_layout.py");
await cp("src/execution/adapters/ocr_layout_regions.py", "dist/src/execution/adapters/ocr_layout_regions.py");
await cp("src/execution/adapters/docling_layout.py", "dist/src/execution/adapters/docling_layout.py");
await cp("src/execution/adapters/pp_structure_pdf.py", "dist/src/execution/adapters/pp_structure_pdf.py");
await cp("src/execution/adapters/pdf_recovery.py", "dist/src/execution/adapters/pdf_recovery.py");
await cp("src/execution/adapters/media_normalize.py", "dist/src/execution/adapters/media_normalize.py");
await cp("src/execution/adapters/media_transcript.py", "dist/src/execution/adapters/media_transcript.py");
await cp("src/execution/adapters/whisper_transcribe.py", "dist/src/execution/adapters/whisper_transcribe.py");
await cp("src/execution/adapters/whisper-runtime-manifest.json", "dist/src/execution/adapters/whisper-runtime-manifest.json");
await cp("src/execution/adapters/model_runtime.py", "dist/src/execution/adapters/model_runtime.py");
await cp("src/execution/adapters/e5_embed.py", "dist/src/execution/adapters/e5_embed.py");
await cp("src/execution/adapters/rerank_scoring.py", "dist/src/execution/adapters/rerank_scoring.py");
await cp("src/execution/adapters/bge_rerank.py", "dist/src/execution/adapters/bge_rerank.py");
await cp("src/execution/adapters/minilm_rerank.py", "dist/src/execution/adapters/minilm_rerank.py");
await mkdir("dist/tests/acceptance", { recursive: true });
await cp("tests/acceptance/generate_document_pdf.py", "dist/tests/acceptance/generate_document_pdf.py");
await cp("tests/acceptance/generate_scanned_pdf.py", "dist/tests/acceptance/generate_scanned_pdf.py");
await cp("tests/acceptance/generate_docling_pdf.py", "dist/tests/acceptance/generate_docling_pdf.py");
await cp("tests/acceptance/generate_corrupt_pdf.py", "dist/tests/acceptance/generate_corrupt_pdf.py");
await cp("tests/acceptance/generate_encrypted_pdf.py", "dist/tests/acceptance/generate_encrypted_pdf.py");
await cp("tests/acceptance/generate_corpus_pdfs.py", "dist/tests/acceptance/generate_corpus_pdfs.py");
await cp("tests/acceptance/generate_test_media.py", "dist/tests/acceptance/generate_test_media.py");
await mkdir("dist/tests/acceptance/fixtures", { recursive: true });
await cp("tests/acceptance/fixtures", "dist/tests/acceptance/fixtures", { recursive: true });
await mkdir("dist/scripts", { recursive: true });
await cp("scripts/docker-preflight-lib.mjs", "dist/scripts/docker-preflight-lib.mjs");

await mkdir("dist/src/readiness", { recursive: true });
await cp("src/readiness/report.mjs", "dist/src/readiness/report.mjs");
await cp("scripts/readiness-reporter.mjs", "dist/scripts/readiness-reporter.mjs");

await cp("tests/acceptance/generate_digital_corpus_v2.py", "dist/tests/acceptance/generate_digital_corpus_v2.py");
await cp("tests/acceptance/corpus-fixture-regression.py", "dist/tests/acceptance/corpus-fixture-regression.py");

await cp("src/readiness/quality.mjs", "dist/src/readiness/quality.mjs");
await cp("src/readiness/live.mjs", "dist/src/readiness/live.mjs");

await cp("tests/acceptance/paddle-layout-regression.py", "dist/tests/acceptance/paddle-layout-regression.py");

for (const file of ["paddleocr_fast_pdf.py", "surya_pdf.py", "surya_preprocess.py", "surya-runtime-manifest.json", "surya-runtime-manifest-arm64.json"]) {
  await cp(`src/execution/adapters/${file}`, `dist/src/execution/adapters/${file}`);
}

await cp("tests/acceptance/surya-serialization-regression.py", "dist/tests/acceptance/surya-serialization-regression.py");

await cp("tests/acceptance/surya-network-regression.py", "dist/tests/acceptance/surya-network-regression.py");

await cp("tests/acceptance/surya-table-context-regression.py", "dist/tests/acceptance/surya-table-context-regression.py");
await cp("src/readiness/current-use.mjs", "dist/src/readiness/current-use.mjs");

await cp("tests/acceptance/generate_ir_v3_pdf.py", "dist/tests/acceptance/generate_ir_v3_pdf.py");
