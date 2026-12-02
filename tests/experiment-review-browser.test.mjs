import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);
const { buildManualReview, validateManualJudgment, manualReviewReport, manualReviewPresentation } = await import("../dist/src/experiments/manual-review.js");
const { validateExperimentManifest } = await import("../dist/src/experiments/manifest.js");
const assets = new URL("../src/web/public/", import.meta.url);

// A real browser against local API fixtures: this checks UI behavior, not Docker acceptance.
test("review shows and saves the same repetition without changing evaluation or Workflow", async () => {
  const browser = process.env.REVIEW_BROWSER_EXECUTABLE;
  assert(browser, "Set REVIEW_BROWSER_EXECUTABLE to a Chrome/Chromium executable");
  const profile = await mkdtemp(join(process.env.REVIEW_BROWSER_PROFILE_ROOT ?? tmpdir(), "review-browser-"));
  const trials = ["first", "second", "other", "ineligible"].map((id, index) => ({
    id, operationRunId: id, caseId: "case", variantId: index < 2 ? "a" : id,
    repetitionIndex: index === 1 ? 2 : 1, status: "Succeeded",
    eligibilityOutcome: { status: id === "ineligible" ? "Ineligible" : "Eligible" },
    evaluationOutcome: { metrics: { accuracy: id === "ineligible" ? 1 : index === 1 ? 0.9 : id === "other" ? 0.7 : 0.5 } },
    executionOutcome: { outputArtifacts: [{ port: "documentIr", artifactId: `artifact-${id}` }] },
  }));
  const workflowTrial = trials.find(trial => trial.id === "other");
  delete workflowTrial.operationRunId;
  workflowTrial.workflowRunId = "workflow-other";
  workflowTrial.executionOutcome.outputArtifacts = [{ port: "documentIr", artifactId: "artifact-other" }, { port: "finalText", artifactId: "artifact-workflow-other" }];
  const experiment = { id: "experiment", name: "Browser regression", status: "Succeeded", trials,
    selections: [], paretoFront: [], manifest: {
      variants: ["a", "other", "ineligible"].map((variantId) => ({ variantId, name: `Provider ${variantId}`, role: "Baseline", ...(variantId === "other" ? { kind: "Workflow", workflow: { evaluationOutput: "finalText" } } : {}) })),
      inputSet: { cases: [{ caseId: "case", name: "Case" }] },
      evaluationContract: { metrics: [{ metricId: "accuracy", name: "Accuracy", unit: "ratio", direction: "higher_is_better" }] },
      selectionPolicy: { rankedObjectives: [] },
    } };
  let selection = null, workflowSelection = null;
  let invalidWorkflowOperationReads = 0;
  let workflowWrites = 0;
  let grantsAvailable = false;
  const manualProtocol = { revision: "browser-fixture-v1", purpose: "IntegrationFixture", seed: "browser-129", blinded: true, randomized: true,
    sample: [{ trialId: "first", artifactId: "artifact-first" }, { trialId: "other", artifactId: "artifact-workflow-other" }],
    rubric: { revision: "browser-rubric-v1", criteria: [{ id: "fidelity", instruction: "Keep meaning <script>",
      anchors: [{ value: "poor", description: "Meaning changed" }, { value: "good", description: "Meaning preserved" }] }] } };
  const manualReview = await buildManualReview({ id: "browser-review", experiment: { id: "experiment", manifestFingerprint: "browser-manifest", manifest: { inputSet: { cases: [{ caseId: "case", inputArtifactId: "source-artifact" }] } } },
    trials, protocol: manualProtocol, authority: { clientIdentityId: "browser-fixture" }, createdAt: "2026-11-04T00:00:00Z", readContent: async () => ({ sha256: "a".repeat(64) }) });
  const manualJudgments = [];
  let createdManualProtocol = null;
  let createdManifest = null;
  let startedExperimentId = null;
  const startCommandKeys = [];
  const harness = `
    import "/experiment-review.js";
    const failures = [];
    const check = (ok, name) => { if (!ok) failures.push(name); };
    const wait = async (predicate) => {
      for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 20)); }
      throw new Error("UI condition timed out: " + predicate.toString());
    };
    const element = id => document.getElementById(id);
    const card = () => document.querySelector('[data-variant-id="a"]');
    const change = (id, value) => { element(id).value = value; element(id).dispatchEvent(new Event("change")); };
    try {
      check(document.title.startsWith("متن") && !document.querySelector("main").textContent.includes("INV-008"),
        "production home omits the prototype invoice");
      check([...document.querySelectorAll(".masthead nav a")].map(a => a.getAttribute("href")).join() ===
        "/workspace#processing,/workspace#rag,/workspace#artifacts,/compare,/workspace#settings" &&
        document.querySelector(".masthead nav [aria-current]").pathname === "/compare" &&
        getComputedStyle(document.querySelector(".synthesis-heading")).display === "flex",
        "review navigation and styles load");
      element("open-create").click();
      const file = new DataTransfer();
      file.items.add(new File(["%PDF-1.4"], "browser-upload.pdf", { type: "application/pdf" }));
      element("experiment-file").files = file.files;
      element("create-experiment-form").requestSubmit();
      await wait(() => location.search === "?experiment=browser-upload" &&
        element("status-message").textContent.includes("المنصة تنفذ عملًا آخر"));
      check(!element("start-experiment").hidden, "saved experiment can start again after a busy runner");
      element("start-experiment").click();
      await wait(() => element("status-message").textContent.includes("انتهى التشغيل"));
      check(element("experiment-id").value === "browser-upload", "saved comparison links to its real server ID");
      element("experiment-id").value = "experiment";
      element("load-form").requestSubmit();
      await wait(() => card()?.querySelector("table"));
      check(element("blinding-toggle").checked && element("randomize-toggle").checked, "evaluation defaults");
      await wait(() => element("security-state").querySelector("strong").textContent === "تعذر قراءة حالة التفويض");
      check(!element("security-state").querySelector("strong").textContent.includes("Strict"), "unknown grants must not claim Strict");
      const order = () => [...document.querySelectorAll(".result-card")].map(c => c.dataset.variantId).join();
      const before = order();
      change("theme-select", "dark");
      check(document.documentElement.dataset.theme === "dark" && localStorage.getItem("matn.appearance.theme") === "dark", "review theme applied and saved");
      check(order() === before && element("blinding-toggle").checked && element("randomize-toggle").checked, "appearance independence");
      const ineligible = document.querySelector('[data-variant-id="ineligible"]');
      await wait(() => ineligible.querySelector("table"));
      check(ineligible.querySelector(".metric-value")?.textContent !== "مفقود"
        && ineligible.textContent.includes("100.00%"), "ineligible result keeps approved content and metrics");
      check(!ineligible.querySelector('button[aria-label^="اختر"]'), "ineligible selection blocked");
      check(!ineligible.querySelector(".metric-value.best"), "ineligible result excluded from best values");
      const options = [...element("select-trial").options].filter(o => o.value);
      check(!options.some(o => o.value === "ineligible"), "ineligible result excluded from selection list");
      const second = options.find(o => o.value === "second");
      check(options[0].textContent !== second.textContent, "repetitions have distinct labels");
      change("select-trial", second.value);
      await wait(() => card()?.querySelector("table")?.textContent.includes("SECOND"));
      check(card().querySelector("tbody tr").children[1].textContent === "", "v2 blank cell preserved");
      check(card().querySelector(".metric-value.best")?.textContent === "90.00%", "selected repetition metrics and best-value highlight");
      check(!element("selected-result-summary").textContent.includes("Provider"), "blinded summary");
      element("select-purpose").value = "review";
      element("select-reason").value = "Verified the displayed repetition";
      element("selection-form").requestSubmit();
      await wait(() => element("status-message").textContent.includes("تم حفظ"));
      change("select-trial", "other");
      await wait(() => document.querySelector('[data-variant-id="other"] .output-preview')?.textContent.includes("PIPELINE"));
      const workflowPreview = document.querySelector('[data-variant-id="other"] .output-preview');
      check(workflowPreview.textContent.includes("<script>") && !workflowPreview.querySelector("script"), "safe Workflow text preview");
      change("select-output", "finalText");
      element("select-purpose").value = "workflow-review";
      element("select-reason").value = "Choose the explicit Workflow output";
      element("status-message").textContent = "";
      element("selection-form").requestSubmit();
      await wait(() => element("status-message").textContent.includes("تم حفظ"));
      await fetch("/test/grants-available", { method: "POST" });
      element("load-form").requestSubmit();
      await wait(() => element("security-state").textContent.includes("منحة سارية"));
      check(element("security-state").textContent.includes("Strict / Easy"), "active scoped grants");
      const details = card().querySelector(".result-details");
      check(!details.open && details.querySelector(".metric-row"), "metrics use the existing comparison");
      details.querySelector("summary").click();
      element("manual-review-section").querySelector("summary").click();
      element("manual-sample").options[0].selected = true;
      [...element("manual-sample").options].find(o => JSON.parse(o.value).trialId === "other").selected = true;
      element("manual-approve").checked = true;
      element("manual-create").requestSubmit();
      await wait(() => !element("manual-judgment").hidden && element("manual-results").textContent.includes("RESULT"));
      check(element("manual-status").textContent.includes("بيانات اختبار"), "fixture clearly identified");
      check(getComputedStyle(element("step-results")).display === "none" && getComputedStyle(element("step-selection")).display === "none", "manual acceptance hides general comparison and Selection");
      check(!element("manual-rubric").querySelector("script"), "rubric rendered as text");
      check(!element("manual-item").textContent.includes("duplicate"), "duplicate mapping hidden");
      const manualOrder = () => [...element("manual-item").options].map(o => o.value).join();
      const manualBefore = manualOrder();
      change("theme-select", "light");
      check(!element("font-select"), "typography is automatic");
      element("blinding-toggle").checked = false; element("blinding-toggle").dispatchEvent(new Event("change"));
      check(manualOrder() === manualBefore && element("manual-protocol-state").textContent.includes("تعمية مفعلة"), "manual protocol independent of appearance and later comparison toggles");
      const optionsManual = [...element("manual-decision").options].map(o => o.value).filter(Boolean);
      element("manual-decision").value = optionsManual[0];
      for (const select of element("manual-ratings").querySelectorAll("select")) select.value = "good";
      check(!element("manual-reason").required, "manual note optional");
      element("manual-reason").value = "";
      element("manual-judgment").requestSubmit();
      await wait(() => element("manual-status").textContent.includes("حُفظ 1") && !element("manual-judgment").hidden);
      check(element("manual-report").hidden, "consistency audit deferred while judging");
      check(element("manual-reason").value === "", "empty manual note survives save/reload");
      element("manual-reason").value = "Browser fixture revised reason";
      element("manual-judgment").requestSubmit();
      await wait(() => element("manual-status").textContent.includes("حُفظ 1") && !element("manual-judgment").hidden && element("manual-reason").value === "Browser fixture revised reason");
      element("manual-close").click();
      check(!document.body.classList.contains("manual-review-active"), "manual close restores comparison independently");
      element("manual-id").value = "missing";
      element("manual-load").requestSubmit();
      await wait(() => element("manual-status").textContent.includes("Not found"));
      check(element("manual-workspace").hidden, "failed manual load clears previous review");
      element("experiment-id").value = "missing";
      element("load-form").requestSubmit();
      await wait(() => element("status-message").className === "error");
      check(element("step-results").hidden && element("step-selection").hidden, "failed load clears previous review");
      check(element("manual-sample").options.length === 0, "failed load clears manual sample choices");
    } catch (error) { failures.push(error.message); }
    const report = document.createElement("pre");
    report.id = "browser-test-result";
    report.textContent = JSON.stringify(failures);
    document.body.appendChild(report);
  `;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = (value, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value));
    };
    try {
      if (request.method === "POST" && url.pathname.startsWith("/api/workflow-")) { workflowWrites++; return json({}); }
      if (url.pathname === "/api/owner/sessions") return json({}, 201);
      if (url.pathname === "/api/provider-catalog") {
        return json({ catalogSnapshot: { id: "019e0000-0000-7000-8000-000000000702" },
          providers: ["surya-2-gguf", "paddleocr-local-fast"].map(adapter => ({
            administrativeState: "Enabled",
            revisions: [{ id: `${adapter}-revision`, state: "Active", bindings: [{ adapter: { id: adapter } }] }],
          })) });
      }
      if (url.pathname === "/api/ingestion-sessions") return json({ id: "browser-ingestion" }, 201);
      if (url.pathname === "/api/ingestion-requests/browser-ingestion/content") return json({}, 200);
      if (url.pathname === "/api/ingestion-requests/browser-ingestion/finalize") {
        return json({ status: "Accepted", artifactId: "browser-input-artifact" });
      }
      if (url.pathname === "/api/experiments" && request.method === "POST") {
        let body = ""; for await (const chunk of request) body += chunk;
        createdManifest = validateExperimentManifest(JSON.parse(body));
        return json({ id: "browser-upload", name: createdManifest.name, manifest: createdManifest,
          status: "Planned", trials: [], selections: [], paretoFront: [] }, 201);
      }
      if (url.pathname === "/api/experiments/browser-upload") {
        return json({ id: "browser-upload", name: createdManifest.name, manifest: createdManifest,
          status: "Planned", trials: [], selections: [], paretoFront: [] });
      }
      if (url.pathname === "/api/experiments/browser-upload/start" && request.method === "POST") {
        startCommandKeys.push(request.headers["idempotency-key"]);
        if (startCommandKeys.length === 1) return json({ error: { code: "experiment_busy" } }, 409);
        startedExperimentId = url.pathname.split("/")[3];
        return json({ id: startedExperimentId, name: createdManifest.name, manifest: createdManifest,
          status: "Completed", trials: [], selections: [], paretoFront: [] });
      }
      if (url.pathname === "/test/grants-available") { grantsAvailable = true; return json({}); }
      if (url.pathname === "/api/easy-mode-grants") return grantsAvailable
        ? json({ grants: [{ providerRevision: "azure-test", destination: "https://example.invalid", revokedAt: null, expiresAt: null }], nextCursor: null })
        : json({}, 503);
      if (url.pathname === "/api/experiments/experiment/manual-reviews") {
        let body = ""; for await (const chunk of request) body += chunk;
        createdManualProtocol = JSON.parse(body).protocol;
        return json(manualReview, 201);
      }
      if (url.pathname === "/api/manual-reviews/browser-review") return json({ ...manualReview, judgments: manualJudgments, report: manualReviewReport(manualReview, manualJudgments) });
      if (url.pathname.startsWith("/api/manual-reviews/browser-review/items/")) return json(manualReviewPresentation(manualReview, url.pathname.split("/").at(-1)));
      if (url.pathname === "/api/manual-reviews/browser-review/judgments") {
        let body = ""; for await (const chunk of request) body += chunk;
        const fields = validateManualJudgment(manualReview, JSON.parse(body).judgment);
        const saved = { ...fields, id: `browser-judgment-${manualJudgments.length}`, reviewId: manualReview.id,
          authority: { clientIdentityId: "browser-fixture" }, createdAt: "2026-11-04T00:00:00Z" };
        manualJudgments.push(saved); return json(saved, 201);
      }
      if (url.pathname === "/api/experiments/experiment/selections") {
        let body = ""; for await (const chunk of request) body += chunk;
        const saved = JSON.parse(body);
        if (saved.trialId === "other") workflowSelection = saved; else selection = saved;
        experiment.selections.push({ ...saved, id: "selection", selectedBy: "Owner", createdAt: "2026-01-01" });
        return json(saved, 201);
      }
      if (url.pathname === "/api/experiments/experiment") return json(experiment);
      if (url.pathname === "/api/operation-runs/other" || url.pathname === "/api/operation-runs/undefined") invalidWorkflowOperationReads++;
      if (url.pathname.startsWith("/api/operation-runs/")) return json({ result: { documentIrArtifactId: `artifact-${url.pathname.split("/").at(-1)}` } });
      if (url.pathname.endsWith("/download-grants")) return json({ id: url.pathname.split("/")[3], token: "test-only" }, 201);
      if (url.pathname === "/api/downloads/artifact-workflow-other") {
        response.writeHead(200, { "content-type": "text/markdown" }); response.end("PIPELINE <script>never executed</script>"); return;
      }
      if (url.pathname.startsWith("/api/downloads/") && request.headers["x-download-token"] && createdManualProtocol) {
        response.writeHead(200, { "content-type": "text/plain" }); response.end("RESULT <script>safe fixture</script>"); return;
      }
      if (url.pathname.startsWith("/api/downloads/")) {
        const second = url.pathname.includes("second");
        return json({ schemaVersion: second ? "document-ir-v2" : "document-ir-v1",
          pages: [{ index: 1, readingOrder: ["r"] }], regions: [{ id: "r", elementId: "e" }],
          elements: [{ id: "e", kind: "Table", table: { columns: 2,
            rows: second ? [[{ kind: "Text", text: "Item" }, { kind: "Text", text: "Value" }], [{ kind: "Text", text: "SECOND" }, { kind: "Blank" }]]
              : [["Item", "Value"], ["FIRST", "1"]], rowRegionIds: ["r", "r"] } }],
        });
      }
      if (url.pathname.startsWith("/api/")) return json({ error: { message: "Not found" } }, 404);
      const path = url.pathname === "/compare" ? "experiment-review.html" : url.pathname.slice(1);
      if (!["experiment-review.html", "experiment-review.js", "document-ir-preview.js", "list-pages.js", "pdf-ingestion.js", "experiment-client.js", "appearance.js", "masthead.js", "locale.js", "platform.css", "design-d.css"].includes(path)) return json({}, 404);
      let content = await readFile(new URL(path, assets), "utf8");
      if (path.endsWith("html")) content = content.replace("</body>", `<script type="module">${harness}</script></body>`);
      response.writeHead(200, { "content-type": path.endsWith("html") ? "text/html; charset=utf-8" : path.endsWith("css") ? "text/css" : "text/javascript" });
      response.end(content);
    } catch (error) { json({ error: error.message }, 500); }
  });
  await new Promise(resolve => server.listen(0, "0.0.0.0", resolve));
  try {
    const browserProfile = browser.endsWith(".exe") ? (await execute("wslpath", ["-w", profile])).stdout.trim() : profile;
    const { stdout } = await execute(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      `--user-data-dir=${browserProfile}`, "--dump-dom", "--virtual-time-budget=15000",
      `http://127.0.0.1:${server.address().port}/compare`], { timeout: 60_000, maxBuffer: 2_000_000 });
    const result = stdout.match(/<pre id="browser-test-result">([^<]*)<\/pre>/);
    assert(result, "Browser did not finish the UI checks");
    assert.deepEqual(JSON.parse(result[1]), []);
    assert.equal(startedExperimentId, "browser-upload");
    assert.equal(new Set(startCommandKeys).size, 2);
    assert.equal(createdManifest?.inputSet.cases[0].inputArtifactId, "browser-input-artifact");
    assert.deepEqual(createdManifest.variants.map(item => item.providerRevisionId),
      ["surya-2-gguf-revision", "paddleocr-local-fast-revision"]);
    assert.equal(createdManualProtocol?.purpose, "OwnerReview");
    assert.equal(createdManualProtocol?.blinded, true);
    assert.equal(manualJudgments.length, 2);
    assert.equal(manualJudgments[1].supersedes, manualJudgments[0].id);
    assert.equal(selection?.trialId, "second");
    assert.equal(selection?.artifactId, "artifact-second");
    assert.equal(workflowSelection?.artifactId, "artifact-workflow-other");
    assert.equal(workflowSelection?.workflowOutputName, "finalText");
    assert.equal(invalidWorkflowOperationReads, 0);
    assert.equal(workflowWrites, 0, "Saving a selection must not apply it to a Workflow");
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
});

test("English preview preserves Arabic source text, merged cells, continued tables and image grants", async () => {
  const browser = process.env.REVIEW_BROWSER_EXECUTABLE;
  assert(browser, "Set REVIEW_BROWSER_EXECUTABLE to a Chrome/Chromium executable");
  const profile = await mkdtemp(join(process.env.REVIEW_BROWSER_PROFILE_ROOT ?? tmpdir(), "t127-ir-browser-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=", "base64");
  let grantCalls = 0, imageCalls = 0;
  const ir = { schemaVersion: "document-ir-v3", pages: [
    { index: 1, label: "أ", readingOrder: ["table1", "image", "caption"] }, { index: 2, readingOrder: ["table2"] },
  ], regions: [{ id: "table1", elementId: "table", pageIndex: 1 }, { id: "table2", elementId: "table", pageIndex: 2 },
    { id: "image", elementId: "figure", pageIndex: 1 }, { id: "caption", elementId: "caption", pageIndex: 1 }],
  elements: [
    { id: "table", kind: "Table", regionIds: ["table1", "table2"], table: { columns: 2, rowRegionIds: ["table1", "table1", "table2"], rows: [
      [{ kind: "Text", text: "عنوان مدمج", row: 0, column: 0, rowSpan: 2, columnSpan: 1 }, { kind: "Text", text: "42", row: 0, column: 1, rowSpan: 1, columnSpan: 1 }],
      [{ kind: "Blank", row: 1, column: 1, rowSpan: 1, columnSpan: 1 }],
      [{ kind: "Text", text: "ثان", row: 2, column: 0, rowSpan: 1, columnSpan: 2 }],
    ] } },
    { id: "figure", kind: "Image", image: { artifactId: "v3-image", width: 1, height: 1,
      contentDescriptor: { mediaType: "image/png", sizeBytes: png.length }, provenance: { pageIndex: 1, regionId: "image" } } },
    { id: "caption", kind: "Paragraph", textRuns: [{ text: "تعليق <script>غير منفذ</script>", direction: "RTL" }] },
  ], relations: [{ id: "caption-of", type: "CaptionOf", fromElementId: "caption", toElementId: "figure" }] };
  const harness = `import { renderDocumentIr } from '/document-ir-preview.js';
    import { applyLanguage } from '/locale.js';
    applyLanguage();
    const failures = [], preview = document.querySelector('main');
    const check = (condition, name) => { if (!condition) failures.push(name); };
    try {
      renderDocumentIr(preview, ${JSON.stringify(ir).replaceAll("<", "\\u003c")});
      const tables = preview.querySelectorAll('table');
      check(document.documentElement.lang === 'en' && document.documentElement.dir === 'ltr', 'English interface');
      check(preview.textContent.includes('عنوان مدمج'), 'Arabic source text retained');
      check(tables.length === 2, 'continued table');
      check(tables[0].rows[0].cells[0].rowSpan === 2, 'rowspan');
      check(tables[0].rows[1].cells.length === 1 && tables[0].rows[1].cells[0].textContent === '', 'covered slot vs Blank');
      check(tables[1].rows[0].cells[0].colSpan === 2, 'colspan');
      check(tables[0].dir === 'ltr' && tables[0].rows[0].cells[0].dir === 'auto', 'source columns and RTL text');
      check(preview.textContent.includes('table2') && preview.textContent.includes('continued table'), 'page/Region continuation');
      check(preview.textContent.includes('CaptionOf') && !preview.querySelector('script'), 'safe caption relationship');
      preview.querySelector('button').click();
      for (let i = 0; i < 200 && !preview.querySelector('img')?.complete; i++) await new Promise(r => setTimeout(r, 20));
      check(preview.querySelector('img')?.naturalWidth === 1, 'Artifact image loaded');
    } catch(error) { failures.push(error.message); }
    const result = document.createElement('pre'); result.id = 'v3-result'; result.textContent = JSON.stringify(failures); document.body.append(result);`;
  const server = createServer(async (request, response) => {
    if (["/document-ir-preview.js", "/locale.js", "/appearance.js"].includes(request.url)) { response.setHeader("content-type", "text/javascript"); response.end(await readFile(new URL(request.url.slice(1), assets))); return; }
    if (request.url === "/api/artifacts/v3-image/download-grants") {
      grantCalls++; response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ id: "v3-grant", token: "test-only" })); return;
    }
    if (request.url === "/api/downloads/v3-grant") {
      assert.equal(request.headers["x-download-token"], "test-only"); imageCalls++;
      response.setHeader("content-type", "image/png"); response.end(png); return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<!doctype html><html lang="ar" dir="rtl"><main></main><script>localStorage.setItem("matn.appearance.language", "en")</script><script type="module">${harness}</script></html>`);
  });
  await new Promise(resolve => server.listen(0, "0.0.0.0", resolve));
  try {
    const browserProfile = browser.endsWith(".exe") ? (await execute("wslpath", ["-w", profile])).stdout.trim() : profile;
    const { stdout } = await execute(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      `--user-data-dir=${browserProfile}`, "--dump-dom", "--virtual-time-budget=15000", `http://127.0.0.1:${server.address().port}/`], { timeout: 60_000, maxBuffer: 2_000_000 });
    const result = stdout.match(/<pre id="v3-result">([^<]*)<\/pre>/);
    assert(result, "Browser did not finish v3 preview checks"); assert.deepEqual(JSON.parse(result[1]), []);
    assert.equal(grantCalls, 1); assert.equal(imageCalls, 1);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(profile, { recursive: true, force: true }); }
});
