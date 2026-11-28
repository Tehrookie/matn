import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function normalize(words: Array<{ text: string; x0: number; x1: number; top: number; bottom: number }>) {
  const path = fileURLToPath(new URL("../src/execution/adapters", import.meta.url));
  const result = spawnSync("python3", ["-c", "import sys,json; sys.path.insert(0,sys.argv[1]); from ocr_text_layout import group_ocr_lines; print(json.dumps(group_ocr_lines(json.load(sys.stdin)),ensure_ascii=False))", path], { input: JSON.stringify(words), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Array<{ text: string; x0: number; x1: number; top: number; bottom: number }>;
}

test("OCR PDF glyph fragments form readable Arabic words and lines without reversing logical text", () => {
  const words: Array<{ text: string; x0: number; x1: number; top: number; bottom: number }> = [];
  let right = 180;
  for (const word of ["مرحبا", "بالعالم"]) {
    for (const text of word) { words.push({ text, x0: right - 8, x1: right, top: 20, bottom: 40 }); right -= 8; }
    right -= 8;
  }
  const result = normalize(words);
  assert.equal(result.length, 1);
  assert.equal(result[0]!.text, "مرحبا بالعالم");
  assert.equal(result[0]!.x1, 180);
  assert.equal(result[0]!.top, 20);
});

test("OCR groups English words by line and keeps separate columns and rows apart", () => {
  const result = normalize([
    { text: "PLATFORM", x0: 10, x1: 90, top: 20, bottom: 40 },
    { text: "OCR", x0: 100, x1: 130, top: 20, bottom: 40 },
    { text: "2026", x0: 140, x1: 180, top: 20, bottom: 40 },
    { text: "Other column", x0: 350, x1: 470, top: 20, bottom: 40 },
    { text: "Second row", x0: 10, x1: 110, top: 70, bottom: 90 },
  ]);
  assert.deepEqual(result.map(line => line.text), ["PLATFORM OCR 2026", "Other column", "Second row"]);
});

test("OCR retains the PDF's logical order for RTL columns on the same row", () => {
  const result = normalize([
    { text: "اليمين", x0: 350, x1: 430, top: 20, bottom: 40 },
    { text: "اليسار", x0: 10, x1: 90, top: 20, bottom: 40 },
  ]);
  assert.deepEqual(result.map(line => line.text), ["اليمين", "اليسار"]);
});

test("OCR retains column-major PDF reading order across rows", () => {
  const result = normalize([
    { text: "L1", x0: 10, x1: 40, top: 20, bottom: 40 },
    { text: "L2", x0: 10, x1: 40, top: 70, bottom: 90 },
    { text: "R1", x0: 350, x1: 380, top: 20, bottom: 40 },
    { text: "R2", x0: 350, x1: 380, top: 70, bottom: 90 },
  ]);
  assert.deepEqual(result.map(line => line.text), ["L1", "L2", "R1", "R2"]);
});

test("OCR block candidate derives complete words from PDF spaces, including overlapping RTL glyph bounds", async () => {
  const { readFile } = await import("node:fs/promises");
  const fixtures = JSON.parse(await readFile(new URL("../../tests/fixtures/ocr-pdf-chars.json", import.meta.url), "utf8"));
  const path = fileURLToPath(new URL("../src/execution/adapters", import.meta.url));
  for (const fixture of fixtures) {
    const result = spawnSync("python3", ["-c", "import sys,json; sys.path.insert(0,sys.argv[1]); from ocr_text_layout import group_ocr_pdf_char_lines; print(json.dumps(group_ocr_pdf_char_lines(json.load(sys.stdin)),ensure_ascii=False))", path], { input: JSON.stringify(fixture.chars), encoding: "utf8" });
    assert.equal(result.status, 0, `${fixture.caseId}: ${result.stderr}`);
    const lines = JSON.parse(result.stdout);
    assert.equal(lines.map((line: any) => line.text).join(" "), fixture.expectedText, fixture.caseId);
    assert.ok(lines.every((line: any) => line.x1 > line.x0 && line.bottom > line.top));
  }
});
