import { fetchListPages } from "./list-pages.js";
import { followOperationEvents } from "./operation-events.js";
import { createUpload, uploadArtifact } from "./pdf-ingestion.js";
import { ensureSession, makeDownloadControls, reviewRequest } from "./experiment-client.js";
import { readAppearance, saveAppearance } from "./appearance.js";

function showPanel() {
  const panels = [...document.querySelectorAll("[data-panel]")];
  const requestedPanel = location.hash.slice(1);
  const panel = panels.some(section => section.dataset.panel === requestedPanel) ? requestedPanel : "processing";
  for (const section of panels) section.hidden = section.dataset.panel !== panel;
  for (const link of document.querySelectorAll(".rail-item")) {
    if (link.getAttribute("href") === ("/workspace#" + panel)) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
showPanel();
window.addEventListener("hashchange", showPanel);

const themeButton = document.querySelector("#theme-button");
const fontButton = document.querySelector("#font-button");

function applyAppearance(button, cssClass, selected) {
  document.body.classList.toggle(cssClass, selected);
  button.setAttribute("aria-pressed", String(selected));
}

applyAppearance(themeButton, "dark-theme", readAppearance("theme", "light") === "dark");
themeButton.addEventListener("click", () => {
  const dark = !document.body.classList.contains("dark-theme");
  applyAppearance(themeButton, "dark-theme", dark);
  saveAppearance("theme", dark ? "dark" : "light");
});

const localFont = new FontFace("MatnThmanyah", 'local("thmanyahsans-Regular")');
localFont.load().then(face => {
  document.fonts.add(face);
  fontButton.disabled = false;
  fontButton.removeAttribute("title");
  applyAppearance(fontButton, "local-font", readAppearance("font", "system") === "thmanyah");
}).catch(() => {});
fontButton.addEventListener("click", () => {
  const selected = !document.body.classList.contains("local-font");
  applyAppearance(fontButton, "local-font", selected);
  saveAppearance("font", selected ? "thmanyah" : "system");
});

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
  document.querySelector("#capabilities").textContent = client.capabilities.join("، ");

  const response = await fetch("/api/platform/status", { cache: "no-store" });
  if (!response.ok) throw new Error("Platform status unavailable");
  const platform = await response.json();
  summary.textContent = platform.status === "ready" ? "المنصة جاهزة" : "المنصة غير جاهزة";
  summary.dataset.state = platform.status;
  renderService("api", platform.services.api);
  renderService("database", platform.services.database);
  renderService("cache", platform.services.cache);
  document.querySelector("#migration").textContent = platform.databaseMigration ?? "—";
} catch {
  summary.textContent = "تعذر قراءة حالة المنصة";
  summary.dataset.state = "not_ready";
}

const inspectionForm = document.querySelector("#pdf-inspection-form");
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
  ocr_fast_known_important_number_and_prose_loss: "تنبيه: المحرك السريع قد يفقد أرقامًا أو كلمات مهمة؛ راجعها من المصدر.",
  ocr_review_important_numbers_and_meaning: "راجع الأرقام المهمة والمعنى قبل الاعتماد على الناتج.",
  ocr_block_geometry_approximate: "مواضع النص تقريبية على مستوى الكتلة.",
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
      ? `السبب التشغيلي: ${operationRun.statusReason.message} (${operationRun.statusReason.code})`
      : undefined,
    operationRun.progress
      ? `آخر تقدم آمن: ${operationRun.progress.phase}${operationRun.progress.completed === undefined ? "" : ` — ${operationRun.progress.completed}/${operationRun.progress.total ?? "؟"} ${operationRun.progress.unit ?? ""}`}`
      : undefined,
  ].filter(Boolean).join("\n");
  if (operationRun.status === "AwaitingApproval" && currentDisclosurePlan) {
    const plan = currentDisclosurePlan;
    operationDetails.textContent = [
      `الغرض: ${plan.purpose}`,
      `المزوّد: ${plan.providerRevision}`,
      `الوجهة: ${plan.destination}`,
      `المنطقة: ${plan.region}`,
      `الحمولة: ${plan.payload.mediaType}, ${plan.payload.sizeBytes} بايت`,
      `SHA-256: ${plan.payload.sha256}`,
      `Metadata: ${plan.metadata.modelId}, API ${plan.metadata.apiVersion}, ${plan.metadata.contentType}; إضافية: ${plan.metadata.additionalFields.length ? plan.metadata.additionalFields.join("، ") : "لا توجد"}`,
      `حد التكلفة المتوقع: ${plan.estimatedMaximumCost.amount} ${plan.estimatedMaximumCost.currency} حتى ${"maximumPages" in plan.estimatedMaximumCost ? `${plan.estimatedMaximumCost.maximumPages} صفحة` : `${plan.estimatedMaximumCost.maximumAudioBytes} بايت صوت؛ تقدير وليس سقف فوترة مضمونًا`}`,
      `مراجعة التكلفة: ${plan.estimatedMaximumCost.costModelRevision}`,
      `Nonce: ${plan.nonce}`,
    ].join("\n");
  } else if (operationRun.status === "Succeeded") {
    if (operationRun.result?.sourceTranscript) {
      const text = operationRun.result.sourceTranscript;
      const source = { manual: "ترجمة نصية من المصدر", automatic: "نص آلي متاح من المصدر", provided: "ملف نصي من الرابط" };
      operationStatus.textContent = "تم جلب النص من الرابط";
      operationDetails.textContent = [
        source[text.kind], text.language && `اللغة: ${text.language}`,
        text.preview, text.truncated && "نزّل الملف لقراءة النص كاملًا.",
      ].filter(Boolean).join("\n\n");
    } else if (operationRun.result?.schemaVersion === "transcribe-v1") {
      const res = operationRun.result;
      const segs = res.segments?.map((s) => `[${s.start.toFixed(2)}s - ${s.end.toFixed(2)}s] ${s.text}`).join("\n") || "لا توجد مقاطع";
      const usage = operationRun.actualResourceUsage
        ? `\nاستهلاك الموارد: الزمن=${operationRun.actualResourceUsage.wallMilliseconds}ms, CPU=${operationRun.actualResourceUsage.cpuMilliseconds}ms, Memory=${(operationRun.actualResourceUsage.peakMemoryBytes / 1024 / 1024).toFixed(1)}MB, Temporary storage=${(operationRun.actualResourceUsage.temporaryStorageBytes / 1024 / 1024).toFixed(1)}MB`
        : "";
      operationDetails.textContent = `التفريغ الحرفي (Strict):\n${res.transcript}\n\nعرض التقييم المقنن (Scoring View):\n${res.normalizedScoringView}\n\nاللغة: ${res.language}${res.languageProbability ? ` (${(res.languageProbability * 100).toFixed(1)}%)` : ""}\nالنمط: ${res.profile} (${res.model})${res.cloud ? `\nالقناة: ${res.cloud.channel}\nالتكلفة الفعلية: ${res.cloud.actualCostUsd === null ? "غير متاحة" : `$${res.cloud.actualCostUsd}`}\nتكلفة ساعة صوت من هذا التشغيل: ${res.cloud.actualUsdPerAudioHour === null ? "غير متاحة" : `$${res.cloud.actualUsdPerAudioHour.toFixed(4)}`}\nتوقيت المقاطع: غير متاح؛ لم يُخمن` : ""}\nالمدة: ${res.durationSeconds}s\n\nالمقاطع:\n${segs}\n\nالتحذيرات: ${operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join("، ") : "لا توجد"}\nArtifacts: transcript=${operationRun.outputManifest?.outputs?.transcript?.[0] ?? "—"}, scoringView=${operationRun.outputManifest?.outputs?.scoringView?.[0] ?? "—"}${usage}${operationalContext ? `\n${operationalContext}` : ""}`;
    } else if (operationRun.result?.pageCount) {
      operationDetails.textContent = `الصفحات: ${operationRun.result.pageCount}\nالمشفّر: ${operationRun.result.encrypted ? "نعم" : "لا"}\nالتحذيرات: ${operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join("، ") : "لا توجد"}\nArtifact النتيجة: ${operationRun.outputManifest?.outputs?.inspection?.[0] ?? "—"}${operationalContext ? `\n${operationalContext}` : ""}`;
    } else {
      operationDetails.textContent = `النتيجة: ${JSON.stringify(operationRun.result, null, 2)}\nالتحذيرات: ${operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join("، ") : "لا توجد"}${operationalContext ? `\n${operationalContext}` : ""}`;
    }
  } else if (operationRun.status === "Failed") {
    operationDetails.textContent = `الخطأ الآمن: ${operationRun.error.code}\n${operationRun.error.message}\nالتحذيرات: ${operationRun.warnings.length ? operationRun.warnings.map(warning => ocrWarnings[warning] ?? warning).join("، ") : "لا توجد"}${operationalContext ? `\n${operationalContext}` : ""}`;
  } else if (operationRun.status === "Cancelled") {
    operationDetails.textContent = operationalContext || "أُلغي التشغيل بأمان.";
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
  if (!mediaType) throw new Error("اختر ملفًا بصيغة WAV أو MP3 أو MP4.");
  return mediaType;
}

async function processingInput(form, getMediaType) {
  const file = form.elements.sourceFile.files[0];
  const existing = form.elements.artifactId.value.trim();
  if (Boolean(file) === Boolean(existing)) throw new Error("اختر ملفًا أو أدخل معرّف ملف موجود.");
  if (existing) return existing;
  const mediaType = getMediaType(file);
  let attempt = artifactUploads.get(form);
  if (attempt?.file !== file) {
    attempt = createUpload(file, mediaType);
    artifactUploads.set(form, attempt);
  }
  operationStatus.textContent = "جارٍ رفع الملف…";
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
    status.textContent = "جارٍ تحميل مجموعات البحث…";
    try {
      await ensureSession();
      const { collections } = await reviewRequest("collections");
      collectionId.replaceChildren(new Option("اختر مجموعة", ""));
      for (const collection of collections) collectionId.add(new Option(collection.name, collection.id));
      collectionId.add(new Option("أنشئ مجموعة جديدة", newCollection));
      if (!collections.length) collectionId.value = newCollection;
      showCollectionName();
      form.hidden = false;
      status.textContent = "";
    } catch {
      status.textContent = "تعذر عرض المجموعات. أغلق الخيار وافتحه للمحاولة مرة أخرى.";
    } finally {
      loading = false;
    }
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled || !collectionId.value) return;
    const name = collectionName.value.trim();
    if (collectionId.value === newCollection && !name) {
      status.textContent = "اكتب اسم المجموعة الجديدة.";
      return;
    }
    fields.disabled = true;
    status.textContent = "جارٍ إضافة النتيجة وفهرستها…";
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
      status.textContent = `النتيجة موجودة في مجموعة «${collection.name}».`;
    } catch (error) {
      const messages = {
        document_already_in_collection: "النتيجة موجودة في هذه المجموعة.",
        empty_plain_text: "النتيجة ما فيها نص للفهرسة.",
        version_conflict: "تغيّرت المجموعة أثناء الإضافة. اضغط «أضف النتيجة» مرة ثانية.",
      };
      status.textContent = Object.hasOwn(messages, error.code) ? messages[error.code] : "تعذرت الإضافة إلى قاعدة البحث. حاول مرة ثانية.";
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
    throw new Error(operation?.error?.message ?? "لم تنتج هذه الخطوة ملفًا صالحًا للمتابعة.");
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
    operationStatus.textContent = "جارٍ تجهيز المعالجة…";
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

bindProcessingSubmit(inspectionForm, async () => {
  const artifactId = await processingInput(inspectionForm, pdfMediaType);
  await runProcessing({ capability: "InspectPdf", artifactId });
});

const transcribeForm = document.querySelector("#transcribe-form");
const azureForm = document.querySelector("#azure-form");
const easyModeForm = document.querySelector("#easy-mode-form");
const easyModeStatus = document.querySelector("#easy-mode-status");
const easyModeList = document.querySelector("#easy-mode-list");

async function refreshEasyModeGrants() {
  const grants = await fetchListPages("/api/easy-mode-grants", "grants");
  easyModeList.replaceChildren();
  for (const grant of grants) {
    const item = document.createElement("li");
    const scope = grant.destination ? `الوجهة: ${grant.destination}` : `المنطقة: ${grant.region}`;
    const expired = grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now();
    const state = grant.revokedAt ? "ملغاة" : expired ? "منتهية" : "سارية";
    item.append(document.createTextNode(`${grant.providerRevision} — PDF — ${scope} — ${state}`));
    if (grant.expiresAt) item.append(document.createTextNode(` — تنتهي: ${grant.expiresAt}`));
    if (!grant.revokedAt) {
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.textContent = "ألغِ المنحة";
      revoke.addEventListener("click", async () => {
        revoke.disabled = true;
        try {
          const result = await fetch(`/api/easy-mode-grants/${grant.id}/revocation`, {
            method: "POST", headers: { "idempotency-key": crypto.randomUUID() },
          });
          if (!result.ok) throw new Error("تعذر إلغاء المنحة");
          await refreshEasyModeGrants();
        } catch (error) {
          easyModeStatus.textContent = error instanceof Error ? error.message : "تعذر إلغاء المنحة";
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
    if (!response.ok) throw new Error(body.error?.message ?? "تعذر إنشاء المنحة");
    easyModeStatus.textContent = "أُنشئت المنحة";
    easyModeForm.elements.confirmed.checked = false;
    await refreshEasyModeGrants();
  } catch (error) {
    easyModeStatus.textContent = error instanceof Error ? error.message : "تعذر إنشاء المنحة";
  } finally { button.disabled = false; }
});
refreshEasyModeGrants().catch((error) => {
  easyModeStatus.textContent = error instanceof Error ? error.message : "تعذر عرض المنح";
});
bindProcessingSubmit(azureForm, async () => {
  const artifactId = await processingInput(azureForm, pdfMediaType);
  await runProcessing({ capability: "ExtractDigitalPdf", artifactId,
    runOverride: { providerRevisionId: azureForm.elements.model.value } });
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
    if (!response.ok) throw new Error(body.error?.message ?? "تعذرت الموافقة");
    renderOperation(body);
  } catch (error) {
    operationStatus.textContent = error instanceof Error ? error.message : "تعذرت الموافقة";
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
    modelNote.textContent = model ? `${model.tag} — ${model.note}` : "";
  };
  async function loadOptions() {
    const loaded = await loadTranscriptionCatalog();
    if (catalog) return;
    catalog = loaded;
    for (const model of catalog.models) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = `${model.name} — ${model.tag}`;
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
      modelNote.textContent = "تعذر تحميل النماذج؛ أعد اختيار الوضع السحابي للمحاولة.";
    }
  });
  modelSelect.addEventListener("change", showModelNote);
  return async () => {
    const mode = form.elements.mode.value;
    if (mode === "local") return { mode: "local" };
    if (mode !== "cloud") throw new Error("اختر مكان التفريغ.");
    try {
      await loadOptions();
    } catch {
      throw new Error("تعذر تحميل خيارات النماذج السحابية");
    }
    const modelId = modelSelect.value;
    if (!modelId && explicitModel) throw new Error("اختر النموذج السحابي.");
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
  operationStatus.textContent = "جارٍ تهيئة الصوت للتفريغ…";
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
  if (!artifactId) throw new Error("جهّز الصوت من الرابط أولًا.");
  const transcription = await selectLinkTranscription();
  if (artifactId !== preparedLinkAudio) throw new Error("تغيّر الرابط؛ جهّز الصوت مرة ثانية.");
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
    throw new Error("أدخل رابط HTTP أو HTTPS عامًا دون بيانات تسجيل الدخول.");
  }
  const action = linkForm.elements.action.value;
  if (action === "pdf") {
    operationStatus.textContent = "جارٍ جلب ملف PDF…";
    const response = await processingCommand("ingestion-fetches", {
      sourceUrl: url.href, originalName: "linked-document.pdf", declaredMediaType: "application/pdf",
    });
    const request = response.ingestionRequest ?? response;
    if (request.status !== "Accepted" || !request.artifactId) {
      const reason = request.rejectionCode ?? response.error?.code;
      throw new Error(reason ? `تعذر قبول ملف PDF (${reason}).` : "تعذر قبول ملف PDF من الرابط.");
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
        throw new Error("أدخل وقت البداية والنهاية مثل 15:00 و25:00، وتأكد أن النهاية بعد البداية.");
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
  operationStatus.textContent = preferTranscript ? "جارٍ البحث عن نص متاح من المصدر…" : "جارٍ جلب الوسائط من الرابط…";
  const fetched = await runProcessing({
    capability: "MediaFetch", artifactId: linkUpload.artifactId, ...(preferTranscript ? { forceExecution: true } : {}),
  });
  const hostname = url.hostname.toLowerCase();
  const youtube = hostname === "youtu.be" || hostname === "youtube.com" || hostname.endsWith(".youtube.com");
  if (youtube && fetched.error?.code === "media_auth_required") {
    throw new Error("طلب يوتيوب تسجيل الدخول من جهة الخادم قبل السماح بجلب هذا المقطع.");
  }
  if (audioRange && fetched.error?.code === "media_validation_failed") {
    throw new Error("تعذر قص الجزء المحدد. تأكد أن وقت النهاية ضمن مدة المقطع.");
  }
  if (preferTranscript && !fetched.result?.sourceTranscript) {
    const artifactId = outputFor(fetched, "media");
    if (fetched.result.mediaType !== "audio/wav") throw new Error("تعذر تجهيز الصوت للتفريغ.");
    if (inputVersion !== linkInputVersion) return;
    preparedLinkAudio = artifactId;
    linkTranscriptionStatus.textContent = fetched.result.transcriptStatus === "unavailable"
      ? "تعذر جلب النص من المصدر. الصوت جاهز، اختر نموذج التفريغ."
      : "ما توفر نص من المصدر. الصوت جاهز، اختر نموذج التفريغ.";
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
    if (!response.ok) throw new Error(body.error?.message ?? "تعذر طلب الإلغاء");
    renderOperation(body);
  } catch (error) {
    operationStatus.textContent = error instanceof Error ? error.message : "تعذر طلب الإلغاء";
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
    } catch { operationStatus.textContent = "تعذر قراءة حالة العملية"; }
  };
  void observe();
}

const backupForm = document.querySelector("#backup-form");
const backupStatus = document.querySelector("#backup-status");
const backupDetails = document.querySelector("#backup-details");
const backupList = document.querySelector("#backup-list");

function renderBackup(record) {
  backupStatus.textContent = `${record.status} — نتيجة التحقق: ${record.verificationStatus ?? "قيد التنفيذ"}`;
  backupStatus.dataset.state = record.status === "Completed" && record.verificationStatus === "Passed" ? "ready"
    : record.status === "Failed" ? "not_ready" : "";
  backupDetails.hidden = false;
  const lines = [
    `معرّف النسخة: ${record.id}`,
    `الحالة: ${record.status}`,
    `إصدار Schema: ${record.databaseSchemaVersion ?? "—"}`,
    `إصدار التطبيق: ${record.applicationVersion ?? "—"}`,
    `الحجم الإجمالي: ${record.totalSizeBytes !== null ? `${record.totalSizeBytes} بايت (${(record.totalSizeBytes / 1024).toFixed(1)} KB)` : "—"}`,
    `عدد الحمولات الحية: ${record.payloadsCount ?? "—"}`,
    `نتيجة التحقق: ${record.verificationStatus ?? "—"}`,
  ];
  if (record.verificationDetails) {
    const v = record.verificationDetails;
    lines.push(
      `فحوصات التحقق: Snapshot=${v.checks.databaseSnapshot ? "سليم" : "غير سليم"}, Payloads=${v.checks.payloadFiles ? "سليم" : "غير سليم"}, Secrets=${v.checks.secretsStore ? "سليم" : "غير سليم"}, Manifest=${v.checks.manifestIntegrity ? "سليم" : "غير سليم"}, Exclusions=${v.checks.exclusions ? "مستبعد بنجاح" : "تضمين ممنوع"}, NoSecretLeaks=${v.checks.noSecretLeaks ? "محمي دون تسريب" : "تسريب مكشوف"}`,
    );
    if (v.missingFiles.length) lines.push(`ملفات مفقودة: ${v.missingFiles.join("، ")}`);
    if (v.corruptedFiles.length) lines.push(`ملفات تالفة: ${v.corruptedFiles.join("، ")}`);
    if (v.reasons.length) lines.push(`أسباب الفحص: ${v.reasons.join("، ")}`);
  }
  if (record.errorCode || record.errorMessage) {
    lines.push(`الخطأ المنقح: [${record.errorCode}] ${record.errorMessage}`);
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
      li.textContent = "لا توجد نسخ احتياطية مسجلة بعد.";
      backupList.appendChild(li);
      return;
    }
    for (const b of backups) {
      const li = document.createElement("li");
      const link = document.createElement("a");
      link.href = "#";
      const sizeText = b.totalSizeBytes !== null ? `${(b.totalSizeBytes / 1024).toFixed(1)} KB` : "—";
      link.textContent = `${b.id} [${b.status}] — التحقق: ${b.verificationStatus ?? "—"} (${sizeText})`;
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
    backupStatus.textContent = "جارٍ إنشاء النسخة الاحتياطية والتحقق منها...";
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
        throw new Error(body.error?.message ?? `فشلت العملية (${response.status})`);
      }
      renderBackup(body.backup ?? body);
      await refreshBackupsList();
    } catch (error) {
      backupStatus.textContent = error instanceof Error ? error.message : "تعذر إنشاء النسخة الاحتياطية";
      backupStatus.dataset.state = "not_ready";
    } finally {
      button.disabled = false;
    }
  });
  void refreshBackupsList();
}


const localOcrForm = document.querySelector("#local-ocr-form");
for (const form of [localOcrForm, inspectionForm, azureForm, transcribeForm]) {
  const { sourceFile, artifactId } = form.elements;
  sourceFile.addEventListener("change", () => {
    if (sourceFile.files.length) artifactId.value = "";
  });
  artifactId.addEventListener("input", () => {
    if (artifactId.value.trim()) sourceFile.value = "";
  });
}

async function ocrCommand(path, method, payload, key, contentType = "application/json") {
  const response = await fetch("/api/" + path, {
    method,
    headers: { "content-type": contentType, "idempotency-key": key },
    body: payload,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `فشلت العملية (${response.status})`);
  return result;
}

const pendingOcr = new Map();
localOcrForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = localOcrForm.querySelector('button[type="submit"]');
  const fileInput = localOcrForm.querySelector('input[type="file"]');
  const file = fileInput.files[0];
  const profiles = [...localOcrForm.querySelectorAll('input[name="profileRevisionId"]:checked')];
  const message = document.querySelector("#local-ocr-warning");
  let artifactId = localOcrForm.elements.artifactId.value.trim();
  if (!profiles.length || Boolean(file) === Boolean(artifactId)) {
    message.textContent = "اختر محركًا واحدًا على الأقل، وحدد ملف PDF أو معرّف ملف موجود.";
    return;
  }
  submit.disabled = true;
  try {
    await ensureSession();
    if (file) {
      message.textContent = "جارٍ رفع الملف…";
      artifactId = await processingInput(localOcrForm, pdfMediaType);
      localOcrForm.elements.artifactId.value = artifactId;
      fileInput.value = "";
      artifactUploads.delete(localOcrForm);
    }
    for (const profile of profiles) {
      const profileRevisionId = profile.value;
      const payload = JSON.stringify({ capability: "OcrScannedPdf", artifactId, profileRevisionId });
      if (!pendingOcr.has(payload)) pendingOcr.set(payload, crypto.randomUUID());
      const run = await ocrCommand("operation-runs", "POST", payload, pendingOcr.get(payload));
      pendingOcr.delete(payload);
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
      }).catch(() => { item.append(" · تعذر تحديث الحالة"); });
    }
    message.textContent = "أُرسلت طلبات التشغيل. راجع الأرقام والكلمات في النتائج.";
  } catch (error) {
    message.textContent = error instanceof Error ? error.message : "تعذر بدء المعالجة.";
  } finally {
    submit.disabled = false;
  }
});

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
  displayStatus.textContent = `${record.disposition} — الإصدار ${record.resourceVersion}`;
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
    if (!response.ok) throw new Error("تعذرت قراءة بيانات العرض أو لا تملك صلاحيتها.");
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
      throw new Error(`${problem.error?.code ?? "تعذر الحفظ"} — أعد قراءة بيانات العرض قبل المحاولة.`);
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
  output.textContent = "جارٍ طلب التشخيص…";
  try {
    const response = await fetch(`/api/operation-runs/${encodeURIComponent(id)}/diagnostics`, { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    const view = await response.json();
    output.textContent = [
      `الحالة: ${view.status} — المرحلة: ${view.phase}`,
      `السبب: ${view.reason === "WaitingForCompatibleCapacity" ? "تنتظر سعة متوافقة" : view.reason}`,
      `تصنيف آخر خطأ: ${view.lastFailure}`,
      `آخر محاولة: ${view.lastAttempt ? `${view.lastAttempt.number} — ${view.lastAttempt.status}` : "لا دليل متاح"}`,
      `أمان الإعادة: ${view.retry.safety} — إعادة تلقائية مجدولة: ${view.retry.automaticRetryScheduled ? "نعم" : "لا"}`,
      `نقص الدليل: ${view.missingEvidence.join("، ") || "لا يوجد"}`,
    ].join("\n");
  } catch {
    output.textContent = "التشخيص غير متاح؛ يلزم تفويض مستقل وعملية تابعة لهوية العميل الحالية.";
  } finally { button.disabled = false; }
});
