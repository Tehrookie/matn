import { ui } from "./locale.js";
import { fetchListPages } from "./list-pages.js";
import { followOperationEvents } from "./operation-events.js";
import { createUpload, uploadArtifact } from "./pdf-ingestion.js";
import { ensureSession, makeDownloadControls, reviewRequest } from "./experiment-client.js";
import "./masthead.js";

function showPanel() {
  const panels = [...document.querySelectorAll("[data-panel]")];
  const connections = location.hash === "#connections";
  const requestedPanel = connections ? "rag" : location.hash.slice(1);
  const panel = panels.some(section => section.dataset.panel === requestedPanel) ? requestedPanel : "processing";
  for (const section of panels) section.hidden = section.dataset.panel !== panel;
  for (const section of document.querySelectorAll("[data-rag-view]")) {
    section.hidden = section.dataset.ragView !== (connections ? "connections" : "search");
  }
}
showPanel();
window.addEventListener("hashchange", showPanel);

const toolIndex = document.querySelector("#tool-index");
function selectTool(id) {
  for (const tool of document.querySelectorAll("[data-tool]")) tool.hidden = tool.dataset.tool !== id;
  for (const button of toolIndex.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.value === id));
  }
}
toolIndex.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (button) selectTool(button.value);
});
selectTool("pdf");

const pdfForm = document.querySelector("#pdf-form");
const pdfSubmit = document.querySelector("#pdf-submit");
const pdfStatus = document.querySelector("#pdf-status");
const pdfConfig = document.querySelector("#pdf-config");
function showPdfOptions() {
  const cloud = pdfForm.elements.mode.value === "cloud";
  const inspect = pdfForm.elements.task.value === "inspect";
  for (const [id, hide] of [["pdf-local", cloud], ["pdf-cloud", !cloud], ["pdf-engines", cloud || inspect]]) {
    const fieldset = document.getElementById(id);
    fieldset.hidden = fieldset.disabled = hide;
  }
  pdfSubmit.textContent = cloud ? ui("ابدأ معالجة Azure") : inspect ? ui("ابدأ الفحص المحلي") : ui("ابدأ قراءة المستند");
  pdfStatus.textContent = "";
}
pdfForm.elements.mode.addEventListener("change", showPdfOptions);
pdfForm.elements.task.addEventListener("change", showPdfOptions);
showPdfOptions();

const summary = document.querySelector("#summary");

function renderService(id, status) {
  const element = document.querySelector(`#${id}`);
  element.textContent = status;
  element.dataset.state = status === "available" ? "ready" : "not_ready";
}

try {
  const sessionResponse = await fetch("/api/owner/sessions", {
    method: "POST",
    cache: "no-store",
    headers: { "idempotency-key": crypto.randomUUID() },
  });
  if (!sessionResponse.ok) throw new Error("Owner session unavailable");

  const capabilitiesResponse = await fetch("/api/client/capabilities", { cache: "no-store" });
  if (!capabilitiesResponse.ok) throw new Error("Client capabilities unavailable");
  const client = await capabilitiesResponse.json();
  document.querySelector("#capabilities").textContent = client.capabilities.join(ui("، "));

  const response = await fetch("/api/platform/status", { cache: "no-store" });
  if (!response.ok) throw new Error("Platform status unavailable");
  const platform = await response.json();
  summary.textContent = platform.status === "ready" ? ui("المنصة جاهزة") : ui("المنصة غير جاهزة");
  summary.dataset.state = platform.status;
  renderService("api", platform.services.api);
  renderService("database", platform.services.database);
  renderService("cache", platform.services.cache);
  document.querySelector("#migration").textContent = platform.databaseMigration ?? "—";
} catch {
  summary.textContent = ui("تعذر قراءة حالة المنصة");
  summary.dataset.state = "not_ready";
}

const operationStatus = document.querySelector("#operation-status");
const operationDetails = document.querySelector("#operation-details");
const operationCollection = document.querySelector("#operation-collection");
const operationDownloads = document.querySelector("#operation-downloads");
const cancellationForm = document.querySelector("#operation-cancellation");
const approvalForm = document.querySelector("#disclosure-approval");
let currentOperationRunId;
let currentDisclosurePlan;
let currentOperationVersion;

const ocrWarnings = {
  ocr_fast_known_important_number_and_prose_loss: ui("تنبيه: المحرك السريع قد يفقد أرقامًا أو كلمات مهمة؛ راجعها من المصدر."),
  ocr_review_important_numbers_and_meaning: ui("راجع الأرقام المهمة والمعنى قبل الاعتماد على الناتج."),
  ocr_block_geometry_approximate: ui("مواضع النص تقريبية على مستوى الكتلة."),
};

function renderOperation(operationRun) {
  operationStatus.textContent = `${operationRun.status} — ${operationRun.phase}`;
  operationStatus.dataset.state = operationRun.status === "Succeeded" ? "ready"
    : operationRun.status === "Failed" ? "not_ready" : "";
  operationDetails.hidden = false;
  const indexable = collectionArtifact(operationRun);
  if (operationCollection.dataset.artifactId !== indexable) {
    operationCollection.replaceChildren(...(indexable ? [makeCollectionControls(indexable)] : []));
    operationCollection.dataset.artifactId = indexable ?? "";
  }
  operationCollection.hidden = !indexable;
  operationDownloads.replaceChildren();
  operationDownloads.hidden = true;
  if (operationRun.status === "Succeeded" && ["media-fetch-v1", "transcribe-v1"].includes(operationRun.result?.schemaVersion)) {
    const outputs = Object.entries(operationRun.outputManifest?.outputs ?? {})
      .flatMap(([port, ids]) => ids.map(artifactId => ({
        port: port === "media" && operationRun.result?.sourceTranscript ? "transcript" : port, artifactId,
      })));
    if (outputs.length) {
      operationDownloads.append(makeDownloadControls(outputs));
      operationDownloads.hidden = false;
    }
  }
  currentOperationRunId = operationRun.id;
  currentOperationVersion = operationRun.resourceVersion;
  currentDisclosurePlan = operationRun.disclosurePlan;
  cancellationForm.hidden = !operationRun.allowedActions.includes("RequestOperationCancellation");
  approvalForm.hidden = !operationRun.allowedActions.includes("ApproveDisclosurePlan") || !currentDisclosurePlan;
  const operationalContext = [
    operationRun.statusReason
      ? ui("السبب التشغيلي: {0} ({1})", operationRun.statusReason.message, operationRun.statusReason.code)
      : undefined,
    operationRun.progress
      ? ui("آخر تقدم آمن: {0}{1}", operationRun.progress.phase, operationRun.progress.completed === undefined ? "" : ` — ${operationRun.progress.completed}/${operationRun.progress.total ?? ui("؟")} ${operationRun.progress.unit ?? ""}`)
      : undefined,
  ].filter(Boolean).join("\n");
  if (operationRun.status === "AwaitingApproval" && currentDisclosurePlan) {
    const plan = currentDisclosurePlan;
    operationDetails.textContent = [
      ui("الغرض: {0}", plan.purpose),
      ui("المزوّد: {0}", plan.providerRevision),
      ui("الوجهة: {0}", plan.destination),
      ui("المنطقة: {0}", plan.region),
      ui("الحمولة: {0}, {1} بايت", plan.payload.mediaType, plan.payload.sizeBytes),
      `SHA-256: ${plan.payload.sha256}`,
      ui("Metadata: {0}, API {1}, {2}; إضافية: {3}", plan.metadata.modelId, plan.metadata.apiVersion, plan.metadata.contentType, plan.metadata.additionalFields.length ? plan.metadata.additionalFields.join(ui("، ")) : ui("لا توجد")),
      ui("حد التكلفة المتوقع: {0} {1} حتى {2}", plan.estimatedMaximumCost.amount, plan.estimatedMaximumCost.currency, "maximumPages" in plan.estimatedMaximumCost ? ui("{0} صفحة", plan.estimatedMaximumCost.maximumPages) : ui("{0} بايت صوت؛ تقدير وليس سقف فوترة مضمونًا", plan.estimatedMaximumCost.maximumAudioBytes)),
      ui("مراجعة التكلفة: {0}", plan.estimatedMaximumCost.costModelRevision),
      `Nonce: ${plan.nonce}`,
    ].join("\n");
  } else if (operationRun.status === "Succeeded") {
    if (operationRun.result?.sourceTranscript) {
      const text = operationRun.result.sourceTranscript;
      const source = { manual: ui("ترجمة نصية من المصدر"), automatic: ui("نص آلي متاح من المصدر"), provided: ui("ملف نصي من الرابط") };
      operationStatus.textContent = ui("تم جلب النص من الرابط");
      operationDetails.textContent = [
        source[text.kind], text.language && ui("اللغة: {0}", text.language),
        text.preview, text.truncated && ui("نزّل الملف لقراءة النص كاملًا."),
      ].filter(Boolean).join("\n\n");
    } else if (operationRun.result?.schemaVersion === "transcribe-v1") {
      const res = operationRun.result;
      const segs = res.segments?.map((s) => `[${s.start.toFixed(2)}s - ${s.end.toFixed(2)}s] ${s.text}`).join("\n") || ui("لا توجد مقاطع");
      const usage = operationRun.actualResourceUsage
        ? ui("\nاستهلاك الموارد: الزمن={0}ms, CPU={1}ms, Memory={2}MB, Temporary storage={3}MB", operationRun.actualResourceUsage.wallMilliseconds, operationRun.actualResourceUsage.cpuMilliseconds, (operationRun.actualResourceUsage.peakMemoryBytes / 1024 / 1024).toFixed(1), (operationRun.actualResourceUsage.temporaryStorageBytes / 1024 / 1024).toFixed(1))
        : "";
      operationDetails.textContent = ui("التفريغ الحرفي (Strict):\n{0}\n\nعرض التقييم المقنن (Scoring View):\n{1}\n\nاللغة: {2}{3}\nالنمط: {4} ({5}){6}\nالمدة: {7}s\n\nالمقاطع:\n{8}\n\nالتحذيرات: {9}\nArtifacts: transcript={10}, scoringView={11}{12}{13}", res.transcript, res.normalizedScoringView, res.language, res.languageProbability ? ` (${(res.languageProbability * 100).toFixed(1)}%)` : "", res.profile, res.model, res.cloud ? ui("\nالقناة: {0}\nالتكلفة الفعلية: {1}\nتكلفة ساعة صوت من هذا التشغيل: {2}\nتوقيت المقاطع: غير متاح؛ لم يُخمن", res.cloud.channel, res.cloud.actualCostUsd === null ? ui("غير متاحة") : `$${res.cloud.actualCostUsd}`, res.cloud.actualUsdPerAudioHour === null ? ui("غير متاحة") : `$${res.cloud.actualUsdPerAudioHour.toFixed(4)}`) : "", res.durationSeconds, segs, operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join(ui("، ")) : ui("لا توجد"), operationRun.outputManifest?.outputs?.transcript?.[0] ?? "—", operationRun.outputManifest?.outputs?.scoringView?.[0] ?? "—", usage, operationalContext ? `\n${operationalContext}` : "");
    } else if (operationRun.result?.pageCount) {
      operationDetails.textContent = ui("الصفحات: {0}\nالمشفّر: {1}\nالتحذيرات: {2}\nArtifact النتيجة: {3}{4}", operationRun.result.pageCount, operationRun.result.encrypted ? ui("نعم") : ui("لا"), operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join(ui("، ")) : ui("لا توجد"), operationRun.outputManifest?.outputs?.inspection?.[0] ?? "—", operationalContext ? `\n${operationalContext}` : "");
    } else {
      operationDetails.textContent = ui("النتيجة: {0}\nالتحذيرات: {1}{2}", JSON.stringify(operationRun.result, null, 2), operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join(ui("، ")) : ui("لا توجد"), operationalContext ? `\n${operationalContext}` : "");
    }
  } else if (operationRun.status === "Failed") {
    operationDetails.textContent = ui("الخطأ الآمن: {0}\n{1}\nالتحذيرات: {2}{3}", operationRun.error.code, operationRun.error.message, operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join(ui("، ")) : ui("لا توجد"), operationalContext ? `\n${operationalContext}` : "");
  } else if (operationRun.status === "Cancelled") {
    operationDetails.textContent = operationalContext || ui("أُلغي التشغيل بأمان.");
  } else {
    operationDetails.textContent = `Provider: ${operationRun.selectionDecision.provider}\nCatalog: ${operationRun.catalogSnapshot.revision}${operationalContext ? `\n${operationalContext}` : ""}`;
  }
}

async function getOperation(operationRunId) {
  const response = await fetch(`/api/operation-runs/${operationRunId}`, { cache: "no-store" });
  if (!response.ok) throw new Error("Operation Run unavailable");
  return response.json();
}

async function followOperation(operationRunId) {
  let latest;
  await followOperationEvents({
    operationRunId,
    readOperation: getOperation,
    readEvents: (id, cursor) => fetch(`/api/operation-runs/${id}/events`, {
      cache: "no-store",
      headers: { accept: "text/event-stream", "last-event-id": String(cursor) },
    }),
    onOperation: operation => { latest = operation; renderOperation(operation); },
  });
  return latest;
}

const artifactUploads = new WeakMap();
const pendingProcessing = new Map();
const mediaTypes = new Map([
  ["wav", "audio/wav"], ["mp3", "audio/mpeg"], ["mp4", "video/mp4"],
]);

function mediaUploadType(file) {
  const mediaType = mediaTypes.get(file.name.split(".").at(-1).toLowerCase());
  if (!mediaType) throw new Error(ui("اختر ملفًا بصيغة WAV أو MP3 أو MP4."));
  return mediaType;
}

async function processingInput(form, getMediaType) {
  const file = form.elements.sourceFile.files[0];
  const existing = form.elements.artifactId.value.trim();
  if (Boolean(file) === Boolean(existing)) throw new Error(ui("اختر ملفًا أو أدخل معرّف ملف موجود."));
  if (existing) return existing;
  const mediaType = getMediaType(file);
  let attempt = artifactUploads.get(form);
  if (attempt?.file !== file) {
    attempt = createUpload(file, mediaType);
    artifactUploads.set(form, attempt);
  }
  operationStatus.textContent = ui("جارٍ رفع الملف…");
  attempt.artifactId ??= await uploadArtifact(attempt);
  return attempt.artifactId;
}

async function processingCommand(path, payload) {
  const body = JSON.stringify(payload);
  const request = `${path}:${body}`;
  const key = pendingProcessing.get(request) ?? crypto.randomUUID();
  pendingProcessing.set(request, key);
  try {
    const result = await reviewRequest(path, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body,
    });
    pendingProcessing.delete(request);
    return result;
  } catch (error) {
    if (error.status >= 400 && error.status < 500) pendingProcessing.delete(request);
    throw error;
  }
}

function collectionArtifact(run) {
  if (run.status !== "Succeeded") return;
  const outputs = run.outputManifest?.outputs;
  if (run.result?.sourceTranscript) return outputs?.media?.[0];
  if (run.result?.schemaVersion === "transcribe-v1" && run.result.transcript?.trim()) return outputs?.transcript?.[0];
  return outputs?.documentIr?.[0];
}

function makeCollectionControls(artifactId) {
  const details = document.querySelector("#collection-add-template").content.firstElementChild.cloneNode(true);
  const form = details.querySelector("form");
  const fields = form.querySelector("fieldset");
  const { collectionId, collectionName } = form.elements;
  const status = details.querySelector('[role="status"]');
  const newCollection = "new";
  let loading = false;

  function showCollectionName() {
    const creating = collectionId.value === newCollection;
    collectionName.parentElement.hidden = !creating;
    collectionName.disabled = !creating;
    collectionName.required = creating;
  }
  collectionId.addEventListener("change", showCollectionName);

  details.addEventListener("toggle", async () => {
    if (!details.open || !form.hidden || loading) return;
    loading = true;
    status.textContent = ui("جارٍ تحميل مجموعات البحث…");
    try {
      await ensureSession();
      const { collections } = await reviewRequest("collections");
      collectionId.replaceChildren(new Option(ui("اختر مجموعة"), ""));
      for (const collection of collections) collectionId.add(new Option(collection.name, collection.id));
      collectionId.add(new Option(ui("أنشئ مجموعة جديدة"), newCollection));
      if (!collections.length) collectionId.value = newCollection;
      showCollectionName();
      form.hidden = false;
      status.textContent = "";
    } catch {
      status.textContent = ui("تعذر عرض المجموعات. أغلق الخيار وافتحه للمحاولة مرة أخرى.");
    } finally {
      loading = false;
    }
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled || !collectionId.value) return;
    const name = collectionName.value.trim();
    if (collectionId.value === newCollection && !name) {
      status.textContent = ui("اكتب اسم المجموعة الجديدة.");
      return;
    }
    fields.disabled = true;
    status.textContent = ui("جارٍ إضافة النتيجة وفهرستها…");
    try {
      await ensureSession();
      if (collectionId.value === newCollection) {
        const created = await processingCommand("collections", { name });
        collectionId.add(new Option(created.name, created.id), collectionId.lastElementChild);
        collectionId.value = created.id;
        showCollectionName();
      }
      const path = `collections/${encodeURIComponent(collectionId.value)}`;
      const collection = await reviewRequest(path);
      if (!collection.memberships.some(membership => membership.documentRevisionId === artifactId)) {
        await processingCommand(path + "/memberships", {
          documentRevisionId: artifactId, expectedRevision: collection.currentRevision,
        });
      }
      status.textContent = ui("النتيجة موجودة في مجموعة «{0}».", collection.name);
    } catch (error) {
      const messages = {
        document_already_in_collection: ui("النتيجة موجودة في هذه المجموعة."),
        empty_plain_text: ui("النتيجة ما فيها نص للفهرسة."),
        version_conflict: ui("تغيّرت المجموعة أثناء الإضافة. اضغط «أضف النتيجة» مرة ثانية."),
      };
      status.textContent = Object.hasOwn(messages, error.code) ? messages[error.code] : ui("تعذرت الإضافة إلى قاعدة البحث. حاول مرة ثانية.");
    } finally {
      fields.disabled = false;
    }
  });
  return details;
}

async function runProcessing(payload) {
  const run = await processingCommand("operation-runs", payload);
  renderOperation(run);
  return ["Succeeded", "Failed", "Cancelled"].includes(run.status)
    ? run : followOperation(run.id);
}

function outputFor(operation, name) {
  const artifactId = operation?.outputManifest?.outputs?.[name]?.[0];
  if (operation?.status !== "Succeeded" || !artifactId) {
    throw new Error(operation?.error?.message ?? ui("لم تنتج هذه الخطوة ملفًا صالحًا للمتابعة."));
  }
  return artifactId;
}

function bindProcessingSubmit(form, run) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    operationDetails.hidden = true;
    operationCollection.hidden = true;
    operationDownloads.hidden = true;
    operationStatus.textContent = ui("جارٍ تجهيز المعالجة…");
    try {
      await ensureSession();
      await run();
    } catch (error) {
      operationStatus.textContent = error.message;
      operationStatus.dataset.state = "not_ready";
    } finally {
      button.disabled = false;
    }
  });
}

const pdfMediaType = () => "application/pdf";

const transcribeForm = document.querySelector("#transcribe-form");
const easyModeForm = document.querySelector("#easy-mode-form");
const easyModeStatus = document.querySelector("#easy-mode-status");
const easyModeList = document.querySelector("#easy-mode-list");

async function refreshEasyModeGrants() {
  const grants = await fetchListPages("/api/easy-mode-grants", "grants");
  easyModeList.replaceChildren();
  for (const grant of grants) {
    const item = document.createElement("li");
    const scope = grant.destination ? ui("الوجهة: {0}", grant.destination) : ui("المنطقة: {0}", grant.region);
    const expired = grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now();
    const state = grant.revokedAt ? ui("ملغاة") : expired ? ui("منتهية") : ui("سارية");
    item.append(document.createTextNode(`${grant.providerRevision} — PDF — ${scope} — ${state}`));
    if (grant.expiresAt) item.append(document.createTextNode(ui(" — تنتهي: {0}", grant.expiresAt)));
    if (!grant.revokedAt) {
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.textContent = ui("ألغِ المنحة");
      revoke.addEventListener("click", async () => {
        revoke.disabled = true;
        try {
          const result = await fetch(`/api/easy-mode-grants/${grant.id}/revocation`, {
            method: "POST", headers: { "idempotency-key": crypto.randomUUID() },
          });
          if (!result.ok) throw new Error(ui("تعذر إلغاء المنحة"));
          await refreshEasyModeGrants();
        } catch (error) {
          easyModeStatus.textContent = error instanceof Error ? error.message : ui("تعذر إلغاء المنحة");
          revoke.disabled = false;
        }
      });
      item.append(" ", revoke);
    }
    easyModeList.append(item);
  }
}

easyModeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!easyModeForm.elements.confirmed.checked) return;
  const button = easyModeForm.querySelector("button");
  button.disabled = true;
  try {
    const scope = easyModeForm.elements.scope.value;
    const expiry = easyModeForm.elements.expiresAt.value;
    const response = await fetch("/api/easy-mode-grants", { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ confirmed: true,
        providerRevisionId: easyModeForm.elements.providerRevisionId.value,
        capability: "ExtractDigitalPdf", dataCategory: "application/pdf",
        [scope]: easyModeForm.elements.value.value.trim(),
        expiresAt: expiry ? new Date(expiry).toISOString() : null }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? ui("تعذر إنشاء المنحة"));
    easyModeStatus.textContent = ui("أُنشئت المنحة");
    easyModeForm.elements.confirmed.checked = false;
    await refreshEasyModeGrants();
  } catch (error) {
    easyModeStatus.textContent = error instanceof Error ? error.message : ui("تعذر إنشاء المنحة");
  } finally { button.disabled = false; }
});
refreshEasyModeGrants().catch((error) => {
  easyModeStatus.textContent = error instanceof Error ? error.message : ui("تعذر عرض المنح");
});
approvalForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentDisclosurePlan || !currentOperationRunId || !approvalForm.elements.confirmed.checked) return;
  const button = approvalForm.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch(`/api/operation-runs/${currentOperationRunId}/disclosure-approval`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ confirmed: true, nonce: currentDisclosurePlan.nonce,
        expectedVersion: currentOperationVersion }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? ui("تعذرت الموافقة"));
    renderOperation(body);
  } catch (error) {
    operationStatus.textContent = error instanceof Error ? error.message : ui("تعذرت الموافقة");
    operationStatus.dataset.state = "not_ready";
  } finally { button.disabled = false; }
});
let transcriptionCatalog;

function loadTranscriptionCatalog() {
  transcriptionCatalog ??= fetch("/api/transcription-models").then(async response => {
    if (!response.ok) throw new Error("model_catalog_unavailable");
    return response.json();
  }).catch(error => {
    transcriptionCatalog = undefined;
    throw error;
  });
  return transcriptionCatalog;
}

function bindTranscriptionOptions(form, prefix, { explicitModel = false } = {}) {
  const cloudOptions = document.querySelector(`#${prefix}-cloud-options`);
  const localOptions = document.querySelector(`#${prefix}-local-options`);
  const modelSelect = form.elements.model;
  const modelNote = document.querySelector(`#${prefix}-model-note`);
  let catalog;
  const showModelNote = () => {
    const modelId = modelSelect.value || (!explicitModel && catalog?.defaultModelId);
    const model = catalog?.models.find(item => item.id === modelId);
    modelNote.textContent = model ? `${ui(model.tag)} — ${ui(model.note)}` : "";
  };
  async function loadOptions() {
    const loaded = await loadTranscriptionCatalog();
    if (catalog) return;
    catalog = loaded;
    for (const model of catalog.models) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = `${model.name} — ${ui(model.tag)}`;
      modelSelect.append(option);
    }
  }
  form.elements.mode.addEventListener("change", async () => {
    const cloud = form.elements.mode.value === "cloud";
    if (localOptions) {
      localOptions.hidden = cloud;
      localOptions.disabled = cloud;
    }
    cloudOptions.hidden = !cloud;
    cloudOptions.disabled = !cloud;
    if (!cloud) return;
    try {
      await loadOptions();
      showModelNote();
    } catch {
      modelNote.textContent = ui("تعذر تحميل النماذج؛ أعد اختيار الوضع السحابي للمحاولة.");
    }
  });
  modelSelect.addEventListener("change", showModelNote);
  return async () => {
    const mode = form.elements.mode.value;
    if (mode === "local") return { mode: "local" };
    if (mode !== "cloud") throw new Error(ui("اختر مكان التفريغ."));
    try {
      await loadOptions();
    } catch {
      throw new Error(ui("تعذر تحميل خيارات النماذج السحابية"));
    }
    const modelId = modelSelect.value;
    if (!modelId && explicitModel) throw new Error(ui("اختر النموذج السحابي."));
    return { mode: "cloud", ...(modelId ? { modelId } : {}) };
  };
}

if (transcribeForm) {
  const selectTranscription = bindTranscriptionOptions(transcribeForm, "transcribe");
  bindProcessingSubmit(transcribeForm, async () => {
    const transcription = await selectTranscription();
    const uploaded = Boolean(transcribeForm.elements.sourceFile.files[0]);
    const inputId = await processingInput(transcribeForm, mediaUploadType);
    const artifactId = uploaded ? await normalizeForTranscription(inputId) : inputId;
    await runProcessing({ capability: "Transcribe", artifactId, transcription });
  });
}

async function normalizeForTranscription(artifactId) {
  operationStatus.textContent = ui("جارٍ تهيئة الصوت للتفريغ…");
  return outputFor(await runProcessing({ capability: "MediaNormalize", artifactId }), "audio");
}

const linkForm = document.querySelector("#link-processing-form");
const linkAudioRange = document.querySelector("#link-audio-range");
const linkTranscriptionForm = document.querySelector("#link-transcription-form");
const linkTranscriptionStatus = document.querySelector("#link-transcription-status");
const selectLinkTranscription = bindTranscriptionOptions(linkTranscriptionForm, "link-transcribe", { explicitModel: true });
let linkUpload;
let preparedLinkAudio;
let linkInputVersion = 0;

function resetLinkTranscription() {
  preparedLinkAudio = undefined;
  linkTranscriptionForm.hidden = true;
}

linkForm.addEventListener("input", () => {
  linkInputVersion += 1;
  resetLinkTranscription();
});

bindProcessingSubmit(linkTranscriptionForm, async () => {
  const artifactId = preparedLinkAudio;
  if (!artifactId) throw new Error(ui("جهّز الصوت من الرابط أولًا."));
  const transcription = await selectLinkTranscription();
  if (artifactId !== preparedLinkAudio) throw new Error(ui("تغيّر الرابط؛ جهّز الصوت مرة ثانية."));
  await runProcessing({ capability: "Transcribe", artifactId, transcription });
});

function showLinkAudioRange() {
  const transcribing = linkForm.elements.action.value === "transcribe";
  linkAudioRange.hidden = !transcribing;
  linkAudioRange.disabled = !transcribing;
}
linkForm.elements.action.addEventListener("change", showLinkAudioRange);
showLinkAudioRange();

function linkTimeSeconds(value) {
  const arabicDigits = "٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹";
  const time = value.trim().replace(/[٠-٩۰-۹]/g, digit => String(arabicDigits.indexOf(digit) % 10));
  if (!/^\d+(?::[0-5]\d){1,2}$/.test(time)) return NaN;
  return time.split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

bindProcessingSubmit(linkForm, async () => {
  const inputVersion = linkInputVersion;
  resetLinkTranscription();
  const url = new URL(linkForm.elements.sourceUrl.value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(ui("أدخل رابط HTTP أو HTTPS عامًا دون بيانات تسجيل الدخول."));
  }
  const action = linkForm.elements.action.value;
  if (action === "pdf") {
    operationStatus.textContent = ui("جارٍ جلب ملف PDF…");
    const response = await processingCommand("ingestion-fetches", {
      sourceUrl: url.href, originalName: "linked-document.pdf", declaredMediaType: "application/pdf",
    });
    const request = response.ingestionRequest ?? response;
    if (request.status !== "Accepted" || !request.artifactId) {
      const reason = request.rejectionCode ?? response.error?.code;
      throw new Error(reason ? ui("تعذر قبول ملف PDF ({0}).", reason) : ui("تعذر قبول ملف PDF من الرابط."));
    }
    await runProcessing({ capability: "InspectPdf", artifactId: request.artifactId });
    return;
  }

  let audioRange;
  if (action === "transcribe") {
    const startTime = linkForm.elements.startTime.value.trim();
    const endTime = linkForm.elements.endTime.value.trim();
    if (startTime || endTime) {
      const startSeconds = linkTimeSeconds(startTime);
      const endSeconds = linkTimeSeconds(endTime);
      if (!Number.isSafeInteger(startSeconds) || !Number.isSafeInteger(endSeconds) || endSeconds <= startSeconds) {
        throw new Error(ui("أدخل وقت البداية والنهاية مثل 15:00 و25:00، وتأكد أن النهاية بعد البداية."));
      }
      audioRange = { startSeconds, endSeconds };
    }
  }
  const preferTranscript = action === "transcribe";
  const source = JSON.stringify({ url: url.href, audioRange, ...(preferTranscript ? { preferTranscript } : {}) });
  if (linkUpload?.source !== source) {
    const file = new File([source], "media-source.json", { type: "application/json" });
    linkUpload = { source, attempt: createUpload(file, "application/vnd.personal-platform.media-source-url+json") };
  }
  linkUpload.artifactId ??= await uploadArtifact(linkUpload.attempt);
  operationStatus.textContent = preferTranscript ? ui("جارٍ البحث عن نص متاح من المصدر…") : ui("جارٍ جلب الوسائط من الرابط…");
  const fetched = await runProcessing({
    capability: "MediaFetch", artifactId: linkUpload.artifactId, ...(preferTranscript ? { forceExecution: true } : {}),
  });
  const hostname = url.hostname.toLowerCase();
  const youtube = hostname === "youtu.be" || hostname === "youtube.com" || hostname.endsWith(".youtube.com");
  if (youtube && fetched.error?.code === "media_auth_required") {
    throw new Error(ui("طلب يوتيوب تسجيل الدخول من جهة الخادم قبل السماح بجلب هذا المقطع."));
  }
  if (audioRange && fetched.error?.code === "media_validation_failed") {
    throw new Error(ui("تعذر قص الجزء المحدد. تأكد أن وقت النهاية ضمن مدة المقطع."));
  }
  if (preferTranscript && !fetched.result?.sourceTranscript) {
    const artifactId = outputFor(fetched, "media");
    if (fetched.result.mediaType !== "audio/wav") throw new Error(ui("تعذر تجهيز الصوت للتفريغ."));
    if (inputVersion !== linkInputVersion) return;
    preparedLinkAudio = artifactId;
    linkTranscriptionStatus.textContent = fetched.result.transcriptStatus === "unavailable"
      ? ui("تعذر جلب النص من المصدر. الصوت جاهز، اختر نموذج التفريغ.")
      : ui("ما توفر نص من المصدر. الصوت جاهز، اختر نموذج التفريغ.");
    linkTranscriptionForm.hidden = false;
    linkTranscriptionForm.elements.mode.focus();
  }
});

cancellationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentOperationRunId) return;
  const button = cancellationForm.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch(`/api/operation-runs/${currentOperationRunId}/cancellation-requests`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ reason: cancellationForm.elements.reason.value.trim() }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? ui("تعذر طلب الإلغاء"));
    renderOperation(body);
  } catch (error) {
    operationStatus.textContent = error instanceof Error ? error.message : ui("تعذر طلب الإلغاء");
    operationStatus.dataset.state = "not_ready";
  } finally {
    button.disabled = false;
  }
});


// Telegram links open an official read model in the Owner's independent Web session.
const observedRunId = new URLSearchParams(window.location.search).get("operationRunId");
if (observedRunId && /^[0-9a-f-]{36}$/i.test(observedRunId)) {
  const observe = async () => {
    try {
      const run = await getOperation(observedRunId);
      renderOperation(run);
      if (!["Succeeded", "Failed", "Cancelled"].includes(run.status)) setTimeout(observe, 1500);
    } catch { operationStatus.textContent = ui("تعذر قراءة حالة العملية"); }
  };
  void observe();
}

const backupForm = document.querySelector("#backup-form");
const backupStatus = document.querySelector("#backup-status");
const backupDetails = document.querySelector("#backup-details");
const backupList = document.querySelector("#backup-list");

function renderBackup(record) {
  backupStatus.textContent = ui("{0} — نتيجة التحقق: {1}", record.status, record.verificationStatus ?? ui("قيد التنفيذ"));
  backupStatus.dataset.state = record.status === "Completed" && record.verificationStatus === "Passed" ? "ready"
    : record.status === "Failed" ? "not_ready" : "";
  backupDetails.hidden = false;
  const lines = [
    ui("معرّف النسخة: {0}", record.id),
    ui("الحالة: {0}", record.status),
    ui("إصدار Schema: {0}", record.databaseSchemaVersion ?? "—"),
    ui("إصدار التطبيق: {0}", record.applicationVersion ?? "—"),
    ui("الحجم الإجمالي: {0}", record.totalSizeBytes !== null ? ui("{0} بايت ({1} KB)", record.totalSizeBytes, (record.totalSizeBytes / 1024).toFixed(1)) : "—"),
    ui("عدد الحمولات الحية: {0}", record.payloadsCount ?? "—"),
    ui("نتيجة التحقق: {0}", record.verificationStatus ?? "—"),
  ];
  if (record.verificationDetails) {
    const v = record.verificationDetails;
    lines.push(
      ui("فحوصات التحقق: Snapshot={0}, Payloads={1}, Secrets={2}, Manifest={3}, Exclusions={4}, NoSecretLeaks={5}", v.checks.databaseSnapshot ? ui("سليم") : ui("غير سليم"), v.checks.payloadFiles ? ui("سليم") : ui("غير سليم"), v.checks.secretsStore ? ui("سليم") : ui("غير سليم"), v.checks.manifestIntegrity ? ui("سليم") : ui("غير سليم"), v.checks.exclusions ? ui("مستبعد بنجاح") : ui("تضمين ممنوع"), v.checks.noSecretLeaks ? ui("محمي دون تسريب") : ui("تسريب مكشوف")),
    );
    if (v.missingFiles.length) lines.push(ui("ملفات مفقودة: {0}", v.missingFiles.join(ui("، "))));
    if (v.corruptedFiles.length) lines.push(ui("ملفات تالفة: {0}", v.corruptedFiles.join(ui("، "))));
    if (v.reasons.length) lines.push(ui("أسباب الفحص: {0}", v.reasons.join(ui("، "))));
  }
  if (record.errorCode || record.errorMessage) {
    lines.push(ui("الخطأ المنقح: [{0}] {1}", record.errorCode, record.errorMessage));
  }
  backupDetails.textContent = lines.join("\n");
}

async function refreshBackupsList() {
  if (!backupList) return;
  try {
    const backups = await fetchListPages("/api/backups", "backups");
    backupList.innerHTML = "";
    if (backups.length === 0) {
      const li = document.createElement("li");
      li.textContent = ui("لا توجد نسخ احتياطية مسجلة بعد.");
      backupList.appendChild(li);
      return;
    }
    for (const b of backups) {
      const li = document.createElement("li");
      const link = document.createElement("a");
      link.href = "#";
      const sizeText = b.totalSizeBytes !== null ? `${(b.totalSizeBytes / 1024).toFixed(1)} KB` : "—";
      link.textContent = ui("{0} [{1}] — التحقق: {2} ({3})", b.id, b.status, b.verificationStatus ?? "—", sizeText);
      link.addEventListener("click", (e) => {
        e.preventDefault();
        renderBackup(b);
      });
      li.appendChild(link);
      backupList.appendChild(li);
    }
  } catch {
    // ignore fetch error on load
  }
}

if (backupForm) {
  backupForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = backupForm.querySelector("button");
    const recoveryKey = backupForm.elements.recoveryKey?.value.trim() || undefined;
    button.disabled = true;
    backupStatus.textContent = ui("جارٍ إنشاء النسخة الاحتياطية والتحقق منها...");
    backupStatus.dataset.state = "";
    backupDetails.hidden = true;
    try {
      const response = await fetch("/api/backups", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify(recoveryKey ? { recoveryKey } : {}),
      });
      const body = await response.json();
      if (!response.ok) {
        throw new Error(body.error?.message ?? ui("فشلت العملية ({0})", response.status));
      }
      renderBackup(body.backup ?? body);
      await refreshBackupsList();
    } catch (error) {
      backupStatus.textContent = error instanceof Error ? error.message : ui("تعذر إنشاء النسخة الاحتياطية");
      backupStatus.dataset.state = "not_ready";
    } finally {
      button.disabled = false;
    }
  });
  void refreshBackupsList();
}


for (const form of [pdfForm, transcribeForm]) {
  const { sourceFile, artifactId } = form.elements;
  sourceFile.addEventListener("change", () => {
    if (sourceFile.files.length) artifactId.value = "";
  });
  artifactId.addEventListener("input", () => {
    if (artifactId.value.trim()) sourceFile.value = "";
  });
}

pdfForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (pdfSubmit.disabled) return;
  const cloud = pdfForm.elements.mode.value === "cloud";
  const inspect = !cloud && pdfForm.elements.task.value === "inspect";
  const providerRevisionId = pdfForm.elements.model.value;
  const profiles = [...pdfForm.querySelectorAll('[name="profileRevisionId"]:checked')];
  if (!cloud && !inspect && !profiles.length) {
    pdfStatus.textContent = ui("اختر محرك قراءة واحدًا على الأقل.");
    return;
  }
  pdfConfig.disabled = pdfSubmit.disabled = true;
  pdfStatus.textContent = ui("جارٍ تجهيز المستند…");
  try {
    await ensureSession();
    const artifactId = await processingInput(pdfForm, pdfMediaType);
    pdfConfig.disabled = false;
    pdfStatus.textContent = "";
    if (cloud || inspect) {
      await runProcessing(cloud ? { capability: "ExtractDigitalPdf", artifactId, runOverride: { providerRevisionId } }
        : { capability: "InspectPdf", artifactId });
      return;
    }
    for (const profile of profiles) {
      const run = await processingCommand("operation-runs", { capability: "OcrScannedPdf", artifactId, profileRevisionId: profile.value });
      const item = document.createElement("li");
      const name = profile.parentElement.textContent.trim();
      item.textContent = `${name} · ${run.id} · ${run.status}`;
      document.querySelector("#ocr-runs").append(item);
      profile.checked = false;
      void followOperationEvents({
        operationRunId: run.id, readOperation: getOperation,
        readEvents: (id, cursor) => fetch(`/api/operation-runs/${id}/events`, {
          headers: { accept: "text/event-stream", "last-event-id": String(cursor) },
        }),
        onOperation: current => {
          item.textContent = `${name} · ${run.id} · ${current.status}`;
          if (profiles.length === 1) renderOperation(current);
          if (current.result) {
            const details = document.createElement("pre");
            details.textContent = JSON.stringify(current.result, null, 2);
            item.append(details);
          }
          const indexable = collectionArtifact(current);
          if (profiles.length > 1 && indexable) item.append(makeCollectionControls(indexable));
        },
      }).catch(() => { item.append(ui(" · تعذر تحديث الحالة")); });
    }
    pdfStatus.textContent = ui("أُرسلت طلبات التشغيل. راجع الأرقام والكلمات في النتائج.");
  } catch (error) {
    pdfStatus.textContent = error instanceof Error ? error.message : ui("تعذر بدء المعالجة.");
  } finally {
    pdfConfig.disabled = pdfSubmit.disabled = false;
  }
});

pdfSubmit.disabled = false;

// Display values are plain text: assign value/textContent only, never innerHTML.
const displayLoad = document.querySelector("#artifact-display-load");
const displayEdit = document.querySelector("#artifact-display-edit");
const displayStatus = document.querySelector("#artifact-display-status");
let displayRecord;
let displayArtifactId;
let pendingDisplayCommand;
function renderArtifactDisplay(record) {
  displayRecord = record;
  document.querySelector("#display-name").value = record.display.displayName;
  document.querySelector("#display-tags").value = record.display.tags.join("\n");
  document.querySelector("#display-notes").value = record.display.notes;
  document.querySelector("#display-classifications").value = record.display.classifications.join("\n");
  displayEdit.hidden = false;
  const editable = record.allowedActions.includes("UpdateArtifactDisplay");
  for (const field of displayEdit.querySelectorAll("input, textarea, button")) field.disabled = !editable;
  displayStatus.textContent = ui("{0} — الإصدار {1}", record.disposition, record.resourceVersion);
}
displayLoad.addEventListener("submit", async event => {
  event.preventDefault();
  displayEdit.hidden = true;
  displayRecord = undefined;
  pendingDisplayCommand = undefined;
  displayArtifactId = document.querySelector("#display-artifact-id").value.trim();
  const requestedArtifactId = displayArtifactId;
  try {
    const response = await fetch(`/api/artifacts/${encodeURIComponent(displayArtifactId)}/display`, { cache: "no-store" });
    if (!response.ok) throw new Error(ui("تعذرت قراءة بيانات العرض أو لا تملك صلاحيتها."));
    const record = await response.json();
    if (displayArtifactId === requestedArtifactId) renderArtifactDisplay(record);
  } catch (error) { if (displayArtifactId === requestedArtifactId) displayStatus.textContent = error.message; }
});
displayEdit.addEventListener("submit", async event => {
  event.preventDefault();
  if (!displayRecord) return;
  const labels = id => document.querySelector(id).value.split("\n").map(s => s.trim()).filter(Boolean);
  const body = JSON.stringify({ expectedVersion: displayRecord.resourceVersion, display: {
    displayName: document.querySelector("#display-name").value,
    tags: labels("#display-tags"), notes: document.querySelector("#display-notes").value,
    classifications: labels("#display-classifications"),
  } });
  if (pendingDisplayCommand?.body !== body) pendingDisplayCommand = { body, key: crypto.randomUUID() };
  const savedArtifactId = displayArtifactId;
  document.querySelector("#artifact-display-save").disabled = true;
  try {
    const response = await fetch(`/api/artifacts/${encodeURIComponent(displayArtifactId)}/display`, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": pendingDisplayCommand.key }, body,
    });
    if (!response.ok) {
      const problem = await response.json();
      throw new Error(ui("{0} — أعد قراءة بيانات العرض قبل المحاولة.", problem.error?.code ?? ui("تعذر الحفظ")));
    }
    const record = await response.json();
    if (displayArtifactId === savedArtifactId) {
      renderArtifactDisplay(record);
      pendingDisplayCommand = undefined;
    }
  } catch (error) { if (displayArtifactId === savedArtifactId) displayStatus.textContent = error.message; }
  finally { if (displayArtifactId === savedArtifactId && displayRecord) document.querySelector("#artifact-display-save").disabled = !displayRecord.allowedActions.includes("UpdateArtifactDisplay"); }
});


// Diagnostics are requested explicitly; polling and event rendering never fetch them.
document.querySelector("#operation-diagnostics-form").addEventListener("submit", async event => {
  event.preventDefault();
  const output = document.querySelector("#operation-diagnostics");
  const button = event.currentTarget.querySelector("button");
  const id = document.querySelector("#diagnostics-operation-id").value.trim();
  button.disabled = true;
  output.hidden = false;
  output.textContent = ui("جارٍ طلب التشخيص…");
  try {
    const response = await fetch(`/api/operation-runs/${encodeURIComponent(id)}/diagnostics`, { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    const view = await response.json();
    output.textContent = [
      ui("الحالة: {0} — المرحلة: {1}", view.status, view.phase),
      ui("السبب: {0}", view.reason === "WaitingForCompatibleCapacity" ? ui("تنتظر سعة متوافقة") : view.reason),
      ui("تصنيف آخر خطأ: {0}", view.lastFailure),
      ui("آخر محاولة: {0}", view.lastAttempt ? `${view.lastAttempt.number} — ${view.lastAttempt.status}` : ui("لا دليل متاح")),
      ui("أمان الإعادة: {0} — إعادة تلقائية مجدولة: {1}", view.retry.safety, view.retry.automaticRetryScheduled ? ui("نعم") : ui("لا")),
      ui("نقص الدليل: {0}", view.missingEvidence.join(ui("، ")) || ui("لا يوجد")),
    ].join("\n");
  } catch {
    output.textContent = ui("التشخيص غير متاح؛ يلزم تفويض مستقل وعملية تابعة لهوية العميل الحالية.");
  } finally { button.disabled = false; }
});
