import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script, createContext } from "node:vm";
import { cloudTranscribeModels } from "../src/execution/cloud-transcribe-models.js";
test("UI mode changes hide stale local settings, show corrected notes, and submit all six choices plus MAI default", async () => {
  const html = await readFile("src/web/public/index.html", "utf8");
  assert(html.includes('id="transcribe-mode"'));
  assert(html.includes('id="transcribe-cloud-options" hidden disabled'));
  const source = await readFile("src/web/public/app.js", "utf8");
  const handlers = new Map<string, Function>();
  function control(name: string, value = "") { return { value, hidden: false, disabled: false, textContent: "", children: [] as any[], addEventListener(event: string, fn: Function) { handlers.set(name + ":" + event, fn); }, append(option: unknown) { this.children.push(option); } }; }
  const mode = control("mode", "local"), model = control("model"), note = control("note"), cloud = control("cloud"), local = control("local");
  const button = control("button"), status = control("status") as any;
  status.dataset = {};
  const form = { elements: { mode, model, artifactId: control("artifact", "audio-id") }, querySelector: () => button,
    addEventListener(event: string, fn: Function) { handlers.set("form:" + event, fn); } };
  let sent: any;
  const context = createContext({ transcribeForm: form, document: { querySelector: (selector: string) => selector.includes("cloud-options") ? cloud : selector.includes("local-options") ? local : note, createElement: () => control("option") },
    operationDetails: { hidden: false }, operationStatus: status, crypto: { randomUUID: () => "test-key" }, renderOperation: () => { }, followOperation: async () => { },
    fetch: async (url: string, init?: any) => url.includes("models") ? { ok: true, json: async () => ({ models: cloudTranscribeModels, defaultModelId: cloudTranscribeModels[0].id }) } : { ok: true, json: async () => { sent = JSON.parse(init.body); return { id: "operation" }; } } });
  // Execute the actual form wiring; only the rest of this unrelated multi-form page is excluded.
  new Script(source.slice(source.indexOf("if (transcribeForm) {"), source.indexOf("cancellationForm.addEventListener"))).runInContext(context);
  mode.value = "cloud";
  await handlers.get("mode:change")!();
  assert(local.disabled && local.hidden);
  assert(!cloud.disabled && !cloud.hidden);
  for (const id of ["", ...cloudTranscribeModels.map(m => m.id)]) {
    model.value = id;
    handlers.get("model:change")!();
    await handlers.get("form:submit")!({ preventDefault() { } });
    assert.equal(sent.transcription.mode, "cloud");
    assert.equal(sent.transcription.modelId, id || undefined);
    assert.equal(sent.profileRevisionId, undefined);
    assert.equal(sent.runOverride, undefined);
    if (id.includes("soniox") || id.includes("gpt")) {
      assert(note.textContent.includes("قد يتفوّق في بعض الحالات"));
      assert(note.textContent.includes("يميل لكتابة المصطلحات الإنجليزية بالعربية"));
    }
  }
  mode.value = "local";
  await handlers.get("mode:change")!();
  await handlers.get("form:submit")!({ preventDefault() { } });
  assert.equal(sent.profileRevisionId, undefined);
  assert.equal(sent.runOverride, undefined);
  assert.equal(sent.transcription.mode, "local");
});
