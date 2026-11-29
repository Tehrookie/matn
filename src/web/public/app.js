import { fetchListPages } from "./list-pages.js";
import { followOperationEvents } from "./operation-events.js";

function showPanel() {
  const panel = location.hash.slice(1);
  const panels = document.querySelectorAll("[data-panel]");
  const known = [...panels].some(section => section.dataset.panel === panel);
  for (const section of panels) section.hidden = section.dataset.panel !== (known ? panel : "processing");
  for (const link of document.querySelectorAll(".rail-item")) {
    if (link.getAttribute("href") === (known ? "/workspace#" + panel : "/")) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
showPanel();
window.addEventListener("hashchange", showPanel);

const themeButton = document.querySelector("#theme-button");
themeButton.addEventListener("click", () => {
  const dark = document.body.classList.toggle("dark-theme");
  themeButton.setAttribute("aria-pressed", String(dark));
});
const fontButton = document.querySelector("#font-button");
const localFont = new FontFace("MatnThmanyah", 'local("thmanyahsans-Regular")');
localFont.load().then(face => {
  document.fonts.add(face);
  fontButton.disabled = false;
  fontButton.removeAttribute("title");
}).catch(() => {});
fontButton.addEventListener("click", () => {
  const selected = document.body.classList.toggle("local-font");
  fontButton.setAttribute("aria-pressed", String(selected));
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
    if (operationRun.result?.schemaVersion === "transcribe-v1") {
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
  await followOperationEvents({
    operationRunId,
    readOperation: getOperation,
    readEvents: (id, cursor) => fetch(`/api/operation-runs/${id}/events`, {
      cache: "no-store",
      headers: { accept: "text/event-stream", "last-event-id": String(cursor) },
    }),
    onOperation: renderOperation,
  });
}

inspectionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = inspectionForm.querySelector("button");
  button.disabled = true;
  operationDetails.hidden = true;
  operationStatus.textContent = "جارٍ إنشاء Operation Run…";
  try {
    const response = await fetch("/api/operation-runs", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({
        capability: "InspectPdf",
        artifactId: inspectionForm.elements.artifactId.value.trim(),
      }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? "Operation Run unavailable");
    renderOperation(body);
    await followOperation(body.id);
  } catch (error) {
    operationStatus.textContent = error instanceof Error ? error.message : "تعذر تشغيل الفحص";
    operationStatus.dataset.state = "not_ready";
  } finally {
    button.disabled = false;
  }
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
azureForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = azureForm.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/api/operation-runs", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ capability: "ExtractDigitalPdf",
        artifactId: azureForm.elements.artifactId.value.trim(),
        runOverride: { providerRevisionId: azureForm.elements.model.value } }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? "تعذر إنشاء خطة الإفصاح");
    renderOperation(body);
    await followOperation(body.id);
  } catch (error) {
    operationStatus.textContent = error instanceof Error ? error.message : "تعذر إنشاء خطة الإفصاح";
    operationStatus.dataset.state = "not_ready";
  } finally { button.disabled = false; }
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
if (transcribeForm) {
  const cloudOptions = document.querySelector("#transcribe-cloud-options");
  const localOptions = document.querySelector("#transcribe-local-options");
  const modelSelect = transcribeForm.elements.model;
  const modelNote = document.querySelector("#transcribe-model-note");
  let models;
  let defaultModelId;
  let modelLoad;
  const showModelNote = () => {
    const model = models?.find(model => model.id === (modelSelect.value || defaultModelId));
    modelNote.textContent = model ? `${model.tag} — ${model.note}` : "تعذر تحميل النماذج؛ أعد اختيار الوضع السحابي للمحاولة.";
  };
  transcribeForm.elements.mode.addEventListener("change", async () => {
    const cloud = transcribeForm.elements.mode.value === "cloud";
    localOptions.hidden = cloud; localOptions.disabled = cloud;
    cloudOptions.hidden = !cloud; cloudOptions.disabled = !cloud;
    if (!cloud) return;
    if (!models) {
      if (!modelLoad) modelLoad = fetch("/api/transcription-models").then(async response => {
        if (!response.ok) throw new Error("model_catalog_unavailable");
        const catalog = await response.json();
        models = catalog.models;
        defaultModelId = catalog.defaultModelId;
        for (const model of models) {
          const option = document.createElement("option"); option.value = model.id;
          option.textContent = `${model.name} — ${model.tag}`; modelSelect.append(option);
        }
      }).catch(() => {}).finally(() => { modelLoad = undefined; });
      await modelLoad;
    }
    showModelNote();
  });
  modelSelect.addEventListener("change", showModelNote);
  transcribeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = transcribeForm.querySelector("button");
    button.disabled = true;
    operationDetails.hidden = true;
    operationStatus.textContent = "جارٍ إنشاء تفريغ صوتي…";
    try {
      const cloud = transcribeForm.elements.mode.value === "cloud";
      if (cloud && !models) throw new Error("تعذر تحميل خيارات النماذج السحابية");
      const payload = {
        capability: "Transcribe",
        artifactId: transcribeForm.elements.artifactId.value.trim(),
        ...(cloud ? { transcription: { mode: "cloud", ...(modelSelect.value ? { modelId: modelSelect.value } : {}) } } : { transcription: { mode: "local" } }),
      };
      const response = await fetch("/api/operation-runs", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error?.message ?? "Operation Run unavailable");
      renderOperation(body);
      await followOperation(body.id);
    } catch (error) {
      operationStatus.textContent = error instanceof Error ? error.message : "تعذر تشغيل التفريغ الصوتي";
      operationStatus.dataset.state = "not_ready";
    } finally {
      button.disabled = false;
    }
  });
}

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

let uploadAttempt;
async function uploadPdf(file) {
  if (file.size > 100 * 1024 * 1024 || !file.size) throw new Error("اختر ملفًا بحجم يصل إلى 100 MiB.");
  if (uploadAttempt?.file !== file) {
    uploadAttempt = { file, create: crypto.randomUUID(), upload: crypto.randomUUID(), finalize: crypto.randomUUID() };
  }
  const attempt = uploadAttempt;
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const session = await ocrCommand("ingestion-sessions", "POST", JSON.stringify({
    originalName: file.name, declaredMediaType: "application/pdf", expectedSizeBytes: file.size,
    expectedSha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
  }), attempt.create);
  const path = `ingestion-requests/${session.id}`;
  await ocrCommand(path + "/content", "PUT", bytes, attempt.upload, "application/pdf");
  const accepted = await ocrCommand(path + "/finalize", "POST", undefined, attempt.finalize);
  if (accepted.status !== "Accepted" || !accepted.artifactId) throw new Error("تعذر قبول ملف PDF.");
  return accepted.artifactId;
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
    if (file) {
      message.textContent = "جارٍ رفع الملف…";
      artifactId = await uploadPdf(file);
      localOcrForm.elements.artifactId.value = artifactId;
      fileInput.value = "";
      uploadAttempt = undefined;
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
