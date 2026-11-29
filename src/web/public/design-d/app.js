import { comparisonManifest, ensureSession, makeDownloadControls, reviewRequest } from "/experiment-client.js";
import { renderDocumentIr } from "/document-ir-preview.js";
import { fetchListPages } from "/list-pages.js";
import { createPdfUpload } from "/pdf-ingestion.js";
import { readAppearance, saveAppearance } from "/appearance.js";
import { escapeHtml, renderSynthesis } from "./variant-d.js";

const state = {
  experiment: null,
  selected: null,
  caseId: "",
  blind: true,
  randomOrder: true,
  darkTheme: readAppearance("theme", "light") === "dark",
  thmanyahFont: false,
  fontAvailable: false,
  mode: "",
  message: "",
  busy: false,
  reason: "",
  notes: "",
  artifact: "",
};
const trialStatuses = {
  Pending: "بانتظار التشغيل", Running: "جارٍ التنفيذ", Succeeded: "مكتمل", Failed: "فشل",
  Skipped: "تخطّيت", Cancelled: "أُلغي", Held: "موقوف", AwaitingApproval: "بانتظار الموافقة",
};
const experimentStatuses = {
  Planned: "جاهزة للبدء", Running: "جارٍ التشغيل", AwaitingApproval: "بانتظار الموافقة على الإرسال",
  Completed: "انتهى التشغيل", Failed: "تعذر إكمال التشغيل", Cancelled: "أُلغيت التجربة", Held: "التشغيل موقوف مؤقتًا",
};
const app = document.querySelector("#app");
const fileInput = document.querySelector("#experiment-file");
const previews = new Map();
let providers = [];
let order = [];
let timer;
let observation = 0;
let pendingUpload;
let startKey;
let selectionCommand;

function shell(content, active = "التجارب", topbarControls = "") {
  const nav = [
    ["الرئيسية", "/", "⌂"], ["المعالجة", "/workspace#processing", "↻"],
    ["التجارب", state.experiment ? `/?experiment=${encodeURIComponent(state.experiment.id)}` : "/", "◫"], ["الـArtifacts", "/workspace#artifacts", "◇"], ["الإعدادات", "/workspace#settings", "⚙"],
  ];
  return `
    <div class="app-shell">
      <aside class="rail" aria-label="التنقل الرئيسي">
        <a class="brand" href="/" aria-label="متن">م</a>
        ${nav.map(([item, href, icon]) => `<a class="rail-item ${item === active ? "active" : ""}" href="${href}" title="${item}"><span aria-hidden="true">${icon}</span><small>${item}</small></a>`).join("")}
      </aside>
      <div class="workspace">
        <header class="topbar">
          <div>${state.experiment ? '<span class="eyebrow">تجربة مقارنة</span>' : ""}<strong>${escapeHtml(state.experiment?.name ?? "متن")}</strong></div>
          <div class="top-actions">${state.mode ? `<span class="mode" role="status"><i></i> ${state.mode}</span>` : ""}${topbarControls}</div>
        </header>
        ${content}
      </div>
    </div>`;
}

function renderDisclosureBanner() {
  const waiting = providers.find(provider => provider.state === "AwaitingApproval" && provider.trial.operationRunId);
  if (!waiting) return "";
  return `<section class="disclosure-banner"><div class="disclosure-icon" aria-hidden="true">↗</div><div><strong>مرشح خارجي ينتظر موافقة الإرسال</strong></div><button class="primary" data-action="approve" data-provider="${escapeHtml(waiting.id)}">راجع خطة الإفصاح</button></section>`;
}

function runProviders() {
  const { experiment, caseId, blind, randomOrder } = state;
  if (!experiment) return [];
  const { variants, inputSet, evaluationContract } = experiment.manifest;
  const fileName = inputSet.cases.find(item => item.caseId === caseId)?.name;
  const ordered = randomOrder ? order : variants;
  return ordered.flatMap(variant => {
    const trials = experiment.trials.filter(trial => trial.variantId === variant.variantId && trial.caseId === caseId);
    const trial = trials.find(item => item.id === state.selected)
      ?? trials.find(item => item.status === "Succeeded" && item.eligibilityOutcome?.status === "Eligible")
      ?? trials.find(item => item.status === "Succeeded")
      ?? trials.find(item => item.status === "AwaitingApproval")
      ?? trials[0];
    if (!trial) return [];
    const output = trial.executionOutcome;
    const outputs = output?.outputArtifacts ?? [];
    const measured = evaluationContract.metrics.flatMap(metric => {
      const value = trial.evaluationOutcome?.metrics?.[metric.metricId];
      if (!Number.isFinite(value)) return [];
      const ratio = metric.unit === "ratio";
      return [[metric.name, ratio ? `${(value * 100).toFixed(2)}%` : `${value.toLocaleString("ar-SA")} ${metric.unit}`,
        ratio && value >= 0 && value <= 1 ? value * 100 : null]];
    });
    const resources = [
      output?.durationMilliseconds == null ? "" : `${output.durationMilliseconds.toLocaleString("ar-SA")} ms`,
      output?.cpuMilliseconds == null ? "" : `CPU ${output.cpuMilliseconds.toLocaleString("ar-SA")} ms`,
      output?.peakMemoryBytes == null ? "" : `${(output.peakMemoryBytes / 1024 ** 2).toFixed(1)} MiB`,
    ].filter(Boolean);

    return [{
      id: trial.id, trial, variant, outputs, fileName,
      displayName: blind ? `المحرك ${variants.indexOf(variant) + 1}` : variant.name,
      profile: blind ? "الهوية مخفية أثناء التقييم" : variant.role,
      state: trial.status,
      status: trialStatuses[trial.status] ?? trial.status,
      eligible: trial.status === "Succeeded" && trial.eligibilityOutcome?.status === "Eligible" && outputs.length > 0,
      quality: measured.filter(([name]) => !/cost|price|تكلفة|كلفة/i.test(name)),
      resource: resources.join(" · "),
      cost: measured.find(([name]) => /cost|price|تكلفة|كلفة/i.test(name))?.[1],
      warning: trial.waitingReason?.message ?? output?.errorMessage ?? trial.eligibilityOutcome?.failedGates?.[0]?.reason,
    }];
  });
}

async function readPreview(provider) {
  const { trial, variant, outputs } = provider;
  let artifact = outputs.find(output => output.port === "documentIr" || output.port === variant.workflow?.evaluationOutput);
  let result;
  if (trial.operationRunId && !artifact) {
    const run = await reviewRequest(`operation-runs/${encodeURIComponent(trial.operationRunId)}`);
    result = run.result;
    const id = result?.documentIrArtifactId ?? run.outputManifest?.outputs?.documentIr?.[0];
    if (id) artifact = { artifactId: id };
  }
  if (!artifact) {
    return [result?.schemaVersion?.startsWith("document-ir-") ? result : null,
      result?.transcript ?? result?.extractedText ?? result?.text ?? "لا تتوفر معاينة لهذه النتيجة."];
  }
  const grant = await command(`artifacts/${encodeURIComponent(artifact.artifactId)}/download-grants`,
    { representation: "original", maximumBytes: 2_000_000 });
  const response = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, {
    headers: { "x-download-token": grant.token }, cache: "no-store",
  });
  if (!response.ok) throw new Error("تعذر تحميل المخرج.");
  return response.headers.get("content-type")?.includes("json")
    ? [await response.json(), ""] : [null, await response.text()];
}

function mountCards() {
  const cards = app.querySelectorAll(".synthesis-card");
  providers.forEach((provider, index) => {
    const card = cards[index];
    const content = card.querySelector(".invoice-content");
    if (provider.outputs.length) {
      card.querySelector(".result-downloads").append(makeDownloadControls(provider.outputs));
    }
    if (provider.state !== "Succeeded") {
      content.textContent = provider.status;
      return;
    }
    content.textContent = "جارٍ تحميل المحتوى…";
    if (!previews.has(provider.id)) previews.set(provider.id, readPreview(provider));
    previews.get(provider.id).then(([ir, text]) => {
      if (!content.isConnected) return;
      if (ir) renderDocumentIr(content, ir);
      else content.textContent = text;
    }).catch(() => {
      previews.delete(provider.id);
      content.textContent = "تعذر عرض المحتوى. يمكنك تنزيل المخرج.";
    });
  });
}

function render() {
  if (app.querySelector("dialog[open]")) return;
  const { experiment } = state;
  providers = runProviders();
  if (!providers.some(provider => provider.id === state.selected && provider.eligible)) state.selected = null;
  state.stage = !experiment || experiment.status === "Planned" ? 0
    : providers.some(provider => provider.state === "AwaitingApproval") ? 1
    : !providers.some(provider => provider.eligible) ? 2 : experiment.selections.length ? 4 : 3;
  state.canStart = ["Planned", "AwaitingApproval", "Held"].includes(experiment?.status);
  const cases = experiment?.manifest.inputSet.cases ?? [];
  state.caseOptions = cases.length > 1 ? `<label>الحالة <select id="case-select">${cases.map(item =>
    `<option value="${escapeHtml(item.caseId)}"${item.caseId === state.caseId ? " selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}</select></label>` : "";
  document.documentElement.dataset.variant = "D";
  document.documentElement.dataset.theme = state.darkTheme ? "dark" : "light";
  document.documentElement.dataset.font = state.thmanyahFont ? "thmanyah" : "system";
  app.innerHTML = renderSynthesis({ providers, state, shell, renderDisclosureBanner });
  mountCards();
}

async function command(path, body, key = crypto.randomUUID()) {
  return reviewRequest(path, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

function experimentPath(id) {
  return `experiments/${encodeURIComponent(id)}`;
}

async function readExperiment(id) {
  try { return await reviewRequest(experimentPath(id)); }
  catch (error) {
    if (error.status !== 401) throw error;
    await ensureSession();
    return reviewRequest(experimentPath(id));
  }
}

function adoptExperiment(experiment) {
  if (state.experiment?.id !== experiment.id) {
    previews.clear();
    state.selected = null;
    state.approved = false;
    state.caseId = experiment.manifest.inputSet.cases[0]?.caseId;
    order = shuffle(experiment.manifest.variants);
  }
  state.experiment = experiment;
  state.message = experimentStatuses[experiment.status] ?? experiment.status;
  const url = new URL(location.href);
  url.searchParams.set("experiment", experiment.id);
  history.replaceState(null, "", url);
  try { localStorage.setItem("matn.recentExperiment", experiment.id); } catch {}
  render();
}

function shuffle(items) {
  const ordered = [...items];
  for (let i = ordered.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
  }
  return ordered;
}

function stopWatching() {
  ++observation;
  clearTimeout(timer);
}

function watch(id, starting = false) {
  stopWatching();
  const revision = observation;
  async function refresh() {
    try {
      const view = await readExperiment(id);
      if (revision !== observation) return;
      const previous = state.experiment;
      if (view.status !== previous.status || view.trials.some((trial, index) =>
        trial.status !== previous.trials[index]?.status || trial.operationRunId !== previous.trials[index]?.operationRunId)) {
        adoptExperiment(view);
      }
      if (view.status === "Running" || starting && state.busy && view.status === "Planned") timer = setTimeout(refresh, 3000);
    } catch (error) {
      if (revision !== observation) return;
      state.message = `تعذر تحديث حالة التجربة. ${error.message}`;
      render();
      if (![401, 403, 404].includes(error.status)) timer = setTimeout(refresh, 8000);
    }
  }
  timer = setTimeout(refresh, 1000);
}

async function startExperiment() {
  if (state.busy || !state.canStart) return;
  const id = state.experiment.id;
  if (startKey?.id !== id) startKey = { id, key: crypto.randomUUID() };
  state.busy = true;
  state.message = "جارٍ إرسال طلب التشغيل…";
  render();
  try {
    await ensureSession();
    watch(id, true);
    const view = await command(`${experimentPath(id)}/start`, undefined, startKey.key);
    stopWatching();
    startKey = null;
    adoptExperiment(view);
    if (view.status === "Running") watch(id);
  } catch (error) {
    stopWatching();
    if (error.status >= 400 && error.status < 500) startKey = null;
    const view = await readExperiment(id).catch(() => null);
    if (view && view.status !== "Planned") {
      adoptExperiment(view);
      if (view.status === "Running") watch(id);
    } else {
      state.message = error.code === "experiment_busy"
        ? "المنصة تنفّذ عملًا آخر. حُفظت التجربة ويمكنك إعادة تشغيلها." : `تعذر بدء التجربة. ${error.message}`;
    }
  } finally {
    state.busy = false;
    render();
  }
}

async function upload(file) {
  if (!file || state.busy) return;
  stopWatching();
  state.busy = true;
  state.message = "جارٍ قراءة المحركات المتاحة…";
  render();
  try {
    const source = JSON.stringify([file.name, file.size, file.lastModified, file.type]);
    if (pendingUpload?.source !== source) pendingUpload = { ...createPdfUpload(file), source, key: crypto.randomUUID() };
    await ensureSession();
    pendingUpload.manifest ??= await comparisonManifest(file, pendingUpload, () => {
      state.message = "جارٍ رفع الملف والتحقق منه…";
      render();
    });
    adoptExperiment(await command("experiments", pendingUpload.manifest, pendingUpload.key));
    pendingUpload = null;
    state.busy = false;
    await startExperiment();
  } catch (error) {
    state.message = `تعذر إعداد المقارنة. ${error.message}`;
    if (state.experiment?.status === "Running") watch(state.experiment.id);
  } finally {
    state.busy = false;
    render();
  }
}

function showDetails(content) {
  const dialog = app.querySelector("#experiment-details");
  dialog.querySelector("#details-content").replaceChildren(content);
  dialog.addEventListener("close", render, { once: true });
  dialog.showModal();
}

function showOpenExperiment() {
  const form = document.createElement("form");
  const label = document.createElement("label");
  label.textContent = "معرّف التجربة ";
  const id = document.createElement("input");
  id.required = true;
  id.autocomplete = "off";
  label.append(id);
  const button = document.createElement("button");
  button.type = "submit";
  button.className = "primary";
  button.textContent = "فتح التجربة";
  form.append(label, " ", button);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (id.value.trim()) location.assign(`/?experiment=${encodeURIComponent(id.value.trim())}`);
  });
  showDetails(form);
}

function showManifest() {
  const detail = document.createElement("pre");
  const { manifest, manifestFingerprint } = state.experiment;
  const display = state.blind ? {
    ...manifest,
    variants: manifest.variants.map((_, index) => ({ name: `المحرك ${index + 1}` })),
  } : manifest;
  detail.textContent = JSON.stringify({ manifestFingerprint, ...display }, null, 2);
  showDetails(detail);
}

async function showApproval(provider) {
  const experimentId = state.experiment.id;
  const content = document.createElement("div");
  content.textContent = "جارٍ قراءة خطة الإفصاح…";
  showDetails(content);
  try {
    await ensureSession();
    const path = `operation-runs/${encodeURIComponent(provider.trial.operationRunId)}`;
    const operation = await reviewRequest(path);
    const plan = operation.disclosurePlan;
    if (operation.status !== "AwaitingApproval" || !plan) throw new Error("لا يوجد طلب موافقة معلّق.");
    const details = document.createElement("pre");
    details.textContent = JSON.stringify(plan, null, 2);
    const approve = document.createElement("button");
    approve.type = "button";
    approve.className = "primary";
    approve.textContent = "أوافق على خطة الإفصاح";
    const key = crypto.randomUUID();
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    content.replaceChildren(details, approve, status);
    approve.addEventListener("click", async () => {
      approve.disabled = true;
      try {
        await command(`${path}/disclosure-approval`, { confirmed: true, nonce: plan.nonce, expectedVersion: operation.resourceVersion }, key);
        const experiment = await readExperiment(experimentId);
        if (state.experiment.id !== experimentId) return;
        state.approved = true;
        adoptExperiment(experiment);
        status.textContent = "تم تسجيل الموافقة.";
        if (experiment.status === "Running") watch(experiment.id);
      } catch (error) {
        status.textContent = error.message;
        approve.disabled = false;
      }
    });
  } catch (error) { content.textContent = error.message; }
}

async function saveSelection() {
  const provider = providers.find(candidate => candidate.id === state.selected && candidate.eligible);
  const artifact = provider?.outputs.find(output => output.artifactId === state.artifact);
  if (state.busy || !artifact || !state.reason) return;
  const { trial } = provider;
  const id = state.experiment.id;
  const path = `${experimentPath(id)}/selections`;
  const body = {
    trialId: trial.id, variantId: trial.variantId, caseId: trial.caseId, artifactId: artifact.artifactId,
    ...(trial.workflowRunId ? { workflowOutputName: artifact.port } : {}),
    targetPurpose: "document-comparison", reason: state.reason, ...(state.notes.trim() ? { notes: state.notes.trim() } : {}),
  };
  const payload = JSON.stringify(body);
  if (selectionCommand?.payload !== payload) selectionCommand = { payload, key: crypto.randomUUID() };
  state.busy = true;
  render();
  try {
    await ensureSession();
    const selection = await command(path, body, selectionCommand.key);
    if (!state.experiment.selections.some(item => item.id === selection.id)) state.experiment.selections.push(selection);
    state.message = "تم حفظ الاختيار.";
    selectionCommand = null;
  } catch (error) {
    if (error.status >= 400 && error.status < 500) selectionCommand = null;
    state.message = `تعذر حفظ الاختيار. ${error.message}`;
  } finally {
    state.busy = false;
    render();
  }
}

app.addEventListener("click", event => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const provider = providers.find(item => item.id === button.dataset.provider);
  switch (button.dataset.action) {
    case "upload": fileInput.click(); return;
    case "start": void startExperiment(); return;
    case "manifest": showManifest(); return;
    case "load": showOpenExperiment(); return;
    case "approve": if (provider?.trial.operationRunId) void showApproval(provider); return;
    case "select":
      if (provider?.eligible) {
        state.selected = provider.id;
        state.artifact = provider.outputs[0].artifactId;
        state.reason = state.notes = "";
      }
      break;
    case "clear-selection": state.selected = null; break;
    case "toggle-blind": state.blind = !state.blind; break;
    case "toggle-theme":
      state.darkTheme = !state.darkTheme;
      saveAppearance("theme", state.darkTheme ? "dark" : "light");
      break;
    case "toggle-font":
      state.thmanyahFont = !state.thmanyahFont;
      saveAppearance("font", state.thmanyahFont ? "thmanyah" : "system");
      break;
    case "toggle-random": state.randomOrder = !state.randomOrder; break;
  }
  render();
  if (button.dataset.action === "select") app.querySelector("#selection-reason")?.focus();
});

app.addEventListener("input", event => {
  if (event.target.form?.id === "selection-form" && ["reason", "notes", "artifact"].includes(event.target.name)) {
    state[event.target.name] = event.target.value;
  }
});
fileInput.addEventListener("change", () => {
  const file = fileInput.files[0];
  fileInput.value = "";
  void upload(file);
});
app.addEventListener("change", event => {
  if (event.target.id === "case-select") {
    state.caseId = event.target.value;
    render();
  }
});
app.addEventListener("submit", event => {
  if (event.target.id !== "selection-form") return;
  event.preventDefault();
  void saveSelection();
});

try { state.recent = localStorage.getItem("matn.recentExperiment"); } catch {}
render();
const font = new FontFace("ThmanyahLive", 'local("thmanyahsans-Regular")');
void font.load().then(face => {
  document.fonts.add(face);
  state.fontAvailable = true;
  state.thmanyahFont = readAppearance("font", "thmanyah") === "thmanyah";
  render();
}).catch(() => {});
void (async () => {
  const id = new URL(location.href).searchParams.get("experiment");
  if (id) {
    state.busy = true;
    state.message = "جارٍ فتح التجربة…";
    render();
  }
  try {
    await ensureSession();
    if (id) {
      adoptExperiment(await readExperiment(id));
      if (state.experiment.status === "Running") watch(id);
    }
    const grants = await fetchListPages("/api/easy-mode-grants", "grants");
    state.mode = grants.some(grant => !grant.revokedAt && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()))
      ? "Strict / Easy Mode" : "Strict Mode";
  } catch (error) {
    if (!state.experiment) state.message = `تعذر فتح التجربة أو قراءة حالة المنصة. ${error.message}`;
  } finally {
    if (id) state.busy = false;
    render();
  }
})();
