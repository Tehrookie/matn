import { language, ui } from "./locale.js";
import { collectListPages, fetchListPages } from "./list-pages.js";
/** @file Experiment three-result review UI */
import { renderDocumentIr } from "/document-ir-preview.js";
import { createPdfUpload } from "./pdf-ingestion.js";
import "./masthead.js";
import { ensureSession, reviewRequest, comparisonLabel, comparisonManifest, makeDownloadControls } from "./experiment-client.js";

const statusMessage = document.querySelector("#status-message");
const loadBtn = document.querySelector("#load-btn");
const experimentIdInput = document.querySelector("#experiment-id");
const resultsContainer = document.querySelector("#results-container");
const paretoSection = document.querySelector("#pareto-section");
const selectionSection = document.querySelector("#selection-section");
const reviewStepsSection = document.querySelector("#review-steps-section");
const approvalStep = document.querySelector("#step-approval");
const approvalList = document.querySelector("#approval-list");
const resultsStep = document.querySelector("#step-results");
const selectionStep = document.querySelector("#step-selection");
const continuationStep = document.querySelector("#step-continuation");
const workflowRunIdInput = document.querySelector("#workflow-run-id");
const loadWorkflowBtn = document.querySelector("#load-workflow-btn");
const gateState = document.querySelector("#gate-state");
const gateApplyForm = document.querySelector("#gate-apply-form");
const gateSelection = document.querySelector("#gate-selection");
const gateApplyBtn = document.querySelector("#gate-apply-btn");
const blindingToggle = document.querySelector("#blinding-toggle");
const randomizeToggle = document.querySelector("#randomize-toggle");
const selectionForm = document.querySelector("#selection-form");
const selectTrialDropdown = document.querySelector("#select-trial");
const selectedResultSummary = document.querySelector("#selected-result-summary");
const caseSelect = document.querySelector("#case-select");
const variantPage = document.querySelector("#variant-page");
const promotionSection = document.querySelector("#promotion-section");
const promotionSelection = document.querySelector("#promotion-selection");
const promotionForm = document.querySelector("#promotion-form");
const promotionApplyForm = document.querySelector("#promotion-apply-form");
const securityState = document.querySelector("#security-state");
const progressItems = [...document.querySelectorAll("#review-progress li")];
let currentProposal = null;
let promotionCatalog = null;
let approvalRevision = 0;
let currentWorkflowRun = null;
let currentGateStepId = null;
let gateStepIds = [];

const manualElement = id => document.getElementById(`manual-${id}`);
let manualAudit = null;
let manualPresentation = null;
let manualLoadRevision = 0;
let manualRequestPending = false;

let currentExperiment = null;
let randomizedVariants = []; // stable randomized order computed on load or toggle
let renderRevision = 0;
let chosenTrialId = null;
const BLINDED_LABELS = Object.freeze([ui("نتيجة أ"), ui("نتيجة ب"), ui("نتيجة ج")]);

// Helper to create clean metric/resource rows without DOM duplication
function renderMetricRow(parent, name, valueText, options = {}) {
  const row = document.createElement("div");
  row.className = "metric-row";
  const nameSpan = document.createElement("span");
  nameSpan.className = "metric-name";
  nameSpan.textContent = name;
  const valSpan = document.createElement("span");
  let classes = "metric-value";
  if (options.isBest) classes += " best";
  if (options.isMissing) classes += " missing";
  valSpan.className = classes;
  valSpan.textContent = valueText;
  if (options.title) valSpan.title = options.title;
  if (options.color) valSpan.style.color = options.color;
  row.appendChild(nameSpan);
  row.appendChild(valSpan);
  parent.appendChild(row);
  return row;
}

// --- Blinding and randomization toggles (independent of each other and appearance) ---
blindingToggle.addEventListener("change", () => {
  renderCurrentExperiment();
  if (currentWorkflowRun) void renderGateState();
});
randomizeToggle.addEventListener("change", () => {
  if (currentExperiment && randomizeToggle.checked) {
    randomizedVariants = shuffle(currentExperiment.manifest.variants);
  }
  renderCurrentExperiment();
});
caseSelect.addEventListener("change", renderCurrentExperiment);
variantPage.addEventListener("change", renderCurrentExperiment);
selectTrialDropdown.addEventListener("change", () => {
  chosenTrialId = selectTrialDropdown.value || null;
  renderCurrentExperiment();
});

function updateSelectedTrialDisplay() {
  const trial = currentExperiment?.trials.find((item) => item.id === chosenTrialId);
  const variant = currentExperiment?.manifest.variants.find((item) => item.variantId === trial?.variantId);
  const outputSelect = document.querySelector("#select-output");
  const previousOutput = outputSelect.value;
  outputSelect.replaceChildren(...(trial?.executionOutcome?.outputArtifacts ?? []).map(output => {
    const option = document.createElement("option");
    option.value = output.port;
    option.textContent = `${output.port} — ${output.artifactId}`;
    return option;
  }));
  if ([...outputSelect.options].some(option => option.value === previousOutput)) outputSelect.value = previousOutput;
  const label = trial && (blindingToggle.checked
    ? getBlindedLabel(trial.variantId, currentExperiment.manifest.variants)
    : comparisonLabel(currentExperiment.manifest, variant?.name) ?? trial.variantId);
  selectedResultSummary.textContent = label
    ? ui("النتيجة المختارة: {0} — التكرار {1}. أكمل الغرض والسبب ثم احفظ الاختيار.", label, trial.repetitionIndex)
    : ui("اختر نتيجة مؤهلة من البطاقات أو القائمة، ثم وثّق القرار.");
  resultsContainer.querySelectorAll(".result-card").forEach((card) => {
    card.classList.toggle("selected", Boolean(trial) && card.dataset.variantId === trial.variantId);
  });
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// --- Session ---
async function refreshSecurityState() {
  securityState.replaceChildren();
  const strong = document.createElement("strong");
  strong.textContent = ui("جارٍ قراءة حالة التفويض…");
  const detail = document.createElement("small");
  detail.textContent = ui("تعذر قراءة منح Easy Mode");
  securityState.append(strong, detail);
  try {
    const grants = await fetchListPages("/api/easy-mode-grants", "grants");
    const active = grants.filter((grant) => !grant.revokedAt
      && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()));
    strong.textContent = active.length ? "Strict / Easy Mode" : "Strict Mode";
    const scopes = active.slice(0, 2).map((grant) =>
      `${grant.providerRevision} · PDF · ${grant.destination ? ui("وجهة {0}", grant.destination) : ui("منطقة {0}", grant.region)}`);
    detail.textContent = active.length
      ? ui("{0} منحة سارية: {1}{2}. بقية الإفصاحات تخضع لـ Strict Mode.", active.length, scopes.join(ui("؛ ")), active.length > 2 ? ui("؛ و{0} أخرى", active.length - 2) : "")
      : ui("لا توجد منح Easy Mode سارية.");
  } catch { strong.textContent = ui("تعذر قراءة حالة التفويض"); }
}

function updateProgress() {
  const exp = currentExperiment;
  const gateApplied = currentWorkflowRun?.stepInstances.some((instance) =>
    instance.stepId === currentGateStepId && instance.experimentId === exp?.id && instance.selectionId);
  let stage = 0;
  if (exp?.trials.some((trial) => trial.status === "AwaitingApproval")) stage = 1;
  else if (exp && !exp.trials.some((trial) => trial.status === "Succeeded")) stage = 2;
  else if (exp && !exp.selections.length) stage = 3;
  else if (exp) stage = gateApplied ? 5 : 4;
  progressItems.forEach((item, index) => {
    item.classList.toggle("done", index < stage);
    item.classList.toggle("current", index === stage);
    item.querySelector(".step-dot").textContent = index < stage ? "✓" : String(index + 1);
    if (index === stage) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
}

function resetReview() {
  document.querySelector(".review").classList.remove("has-experiment");
  document.querySelector("#comparison-title").textContent = ui("مقارنة المستندات");
  document.querySelector("#review-progress").hidden = true;
  document.querySelector("#comparison-description").textContent = ui("قارن قراءتين للمستند نفسه. ارفع ملف PDF، وراجع النص المستخرج من كل محرك قبل اعتماد النتيجة.");
  selectionForm.reset();
  manualElement("review-section").open = false;
  closeManualReview();
  manualElement("id").value = "";
  manualElement("status").textContent = "";
  currentExperiment = null;
  currentWorkflowRun = null;
  currentProposal = null;
  promotionCatalog = null;
  chosenTrialId = null;
  ++renderRevision;
  ++approvalRevision;
  for (const element of [caseSelect, variantPage, resultsContainer, gateState, document.getElementById("manual-sample")]) element.replaceChildren();
  for (const element of [approvalStep, resultsStep, selectionStep, continuationStep,
    paretoSection, selectionSection, reviewStepsSection, promotionSection, promotionApplyForm, gateApplyForm]) {
    element.hidden = true;
  }
  document.querySelector("#comparison-controls").hidden = true;
  startBtn.hidden = true;
  startBtn.disabled = false;
  updateProgress();
}

async function completeEmbeddedList(view, path, key) {
  if (view.nextCursor) {
    let first = true;
    view[key] = await collectListPages(path, key, async url => {
      if (first) { first = false; return view; }
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("list_unavailable");
      return response.json();
    });
    view.nextCursor = null;
  }
  return view;
}

async function completeExperiment(view) {
  return completeEmbeddedList(view, `/api/experiments/${encodeURIComponent(view.id)}`, "selections");
}

const createForm = document.querySelector("#create-experiment-form");
const createStatus = document.querySelector("#create-status");
const fileInput = document.querySelector("#experiment-file");
const createBtn = createForm.querySelector('button[type="submit"]');
const createPanel = document.querySelector("#create-experiment-panel");
const loadPanel = document.querySelector("#load-experiment-panel");
const openCreate = document.querySelector("#open-create");
const openExisting = document.querySelector("#open-existing");

function showSetup(panel) {
  createPanel.hidden = panel !== createPanel;
  loadPanel.hidden = panel !== loadPanel;
  openCreate.setAttribute("aria-expanded", String(!createPanel.hidden));
  openExisting.setAttribute("aria-expanded", String(!loadPanel.hidden));
}

openCreate.addEventListener("click", () => {
  showSetup(createPanel);
  fileInput.focus();
});
openExisting.addEventListener("click", () => {
  showSetup(loadPanel);
  experimentIdInput.focus();
});
const startBtn = document.querySelector("#start-experiment");
const recentLink = document.querySelector("#recent-experiment");
const recentKey = "matn.recentExperiment";
const startKeys = new Map();
const experimentStatuses = {
  Planned: ui("جاهزة للبدء"),
  Running: ui("جارٍ التشغيل"),
  AwaitingApproval: ui("بانتظار الموافقة على الإرسال"),
  Completed: ui("انتهى التشغيل"),
  Failed: ui("تعذر إكمال التشغيل"),
  Cancelled: ui("أُلغيت التجربة"),
  Held: ui("التشغيل موقوف مؤقتًا"),
};
let pendingCreate;
let requestRevision = 0;
let pollTimer;
let pollRevision = 0;

function stopMonitoring() {
  ++pollRevision;
  clearTimeout(pollTimer);
}

function showRecentExperiment(id = null) {
  try {
    if (id) localStorage.setItem(recentKey, id);
    const recent = id ?? localStorage.getItem(recentKey);
    recentLink.hidden = !recent || recent === currentExperiment?.id;
    if (recent) recentLink.href = `/compare?experiment=${encodeURIComponent(recent)}`;
  } catch {
    recentLink.hidden = true;
  }
}

async function readExperiment(id) {
  const path = `experiments/${encodeURIComponent(id)}`;
  try {
    return await completeExperiment(await reviewRequest(path));
  } catch (error) {
    if (error.status !== 401) throw error;
    await ensureSession();
    return completeExperiment(await reviewRequest(path));
  }
}

function reportExperiment(exp) {
  statusMessage.className = ["Failed", "Cancelled"].includes(exp.status) ? "error" : "";
  statusMessage.textContent = `${exp.name} · ${experimentStatuses[exp.status] ?? exp.status}`;
  startBtn.hidden = !["Planned", "AwaitingApproval", "Held"].includes(exp.status);
  startBtn.textContent = exp.status === "Planned" ? ui("ابدأ تشغيل التجربة") : ui("متابعة تشغيل التجربة");
}

function monitorExperiment(id, includePlanned = false) {
  stopMonitoring();
  const revision = pollRevision;
  const schedule = (delay) => { pollTimer = setTimeout(refresh, delay); };

  async function refresh() {
    if (revision !== pollRevision) return;
    try {
      const exp = await readExperiment(id);
      if (revision !== pollRevision) return;
      const before = currentExperiment;
      const changes = before.status !== exp.status || before.trials.some((trial, index) =>
        trial.status !== exp.trials[index]?.status || trial.operationRunId !== exp.trials[index]?.operationRunId);
      if (changes) {
        currentExperiment = exp;
        renderCurrentExperiment();
        populateManualSample();
        void renderApprovalStep();
        reportExperiment(exp);
      }
      if (exp.status === "Running" || (includePlanned && startBtn.disabled && exp.status === "Planned")) schedule(3000);
    } catch (error) {
      if (revision !== pollRevision) return;
      if ([401, 403, 404].includes(error.status)) {
        statusMessage.textContent = ui("تعذر الوصول إلى حالة التجربة. أعد فتحها للمحاولة مجددًا.");
        return;
      }
      statusMessage.textContent = ui("تعذر تحديث حالة التجربة. جارٍ إعادة المحاولة…");
      schedule(8000);
    }
  }

  schedule(1000);
}

function showExperiment(exp) {
  stopMonitoring();
  resetReview();
  currentExperiment = exp;
  document.querySelector(".review").classList.add("has-experiment");
  document.querySelector("#comparison-title").textContent = exp.name;
  document.querySelector("#comparison-description").textContent = ui("اقرأ مخرجات المحركات جنبًا إلى جنب، ثم وثّق اختيارك.");
  document.querySelector("#review-progress").hidden = false;
  const url = new URL(location.href);
  url.searchParams.set("experiment", exp.id);
  history.replaceState(null, "", url);
  experimentIdInput.value = exp.id;
  showSetup(null);
  showRecentExperiment(exp.id);
  randomizedVariants = shuffle(exp.manifest.variants);
  caseSelect.replaceChildren(...exp.manifest.inputSet.cases.map((inputCase) => {
    const option = document.createElement("option");
    option.value = inputCase.caseId;
    option.textContent = inputCase.name;
    return option;
  }));
  variantPage.replaceChildren(...Array.from({ length: Math.ceil(exp.manifest.variants.length / 3) }, (_, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = ui("النتائج {0}–{1}", index * 3 + 1, Math.min(index * 3 + 3, exp.manifest.variants.length));
    return option;
  }));
  caseSelect.parentElement.hidden = caseSelect.options.length < 2;
  variantPage.parentElement.hidden = variantPage.options.length < 2;
  document.querySelector("#comparison-controls").hidden = false;
  renderCurrentExperiment();
  populateManualSample();
  void renderApprovalStep();
  void refreshSecurityState();
  reportExperiment(exp);
  if (exp.status === "Running") monitorExperiment(exp.id);
}

async function startExperiment(exp) {
  const revision = requestRevision;
  const key = startKeys.get(exp.id) ?? crypto.randomUUID();
  startKeys.set(exp.id, key);
  if (startBtn.disabled) return;
  startBtn.disabled = true;
  statusMessage.className = "";
  statusMessage.textContent = ui("جارٍ إرسال طلب تشغيل التجربة…");
  try {
    await ensureSession();
    if (revision !== requestRevision) return;
    monitorExperiment(exp.id, true);
    const started = await reviewRequest(`experiments/${encodeURIComponent(exp.id)}/start`, {
      method: "POST",
      headers: { "idempotency-key": key },
    });
    startKeys.delete(exp.id);
    if (revision !== requestRevision) return;
    const view = await completeExperiment(started);
    if (revision !== requestRevision) return;
    stopMonitoring();
    currentExperiment = view;
    renderCurrentExperiment();
    populateManualSample();
    void renderApprovalStep();
    reportExperiment(currentExperiment);
  } catch (error) {
    if (error.status >= 400 && error.status < 500) startKeys.delete(exp.id);
    if (revision !== requestRevision) return;
    // The start request can outlive the HTTP connection. Check the persisted state before offering a retry.
    const latest = await readExperiment(exp.id).catch(() => null);
    if (revision !== requestRevision) return;
    if (latest && latest.status !== exp.status) {
      showExperiment(latest);
      if (latest.status !== "Running") startKeys.delete(exp.id);
    } else {
      statusMessage.className = "error";
      statusMessage.textContent = error.code === "experiment_busy"
        ? ui("المنصة تنفذ عملًا آخر. حُفظت التجربة، ويمكنك بدء تشغيلها بعد انتهائه.")
        : ui("تعذر تأكيد بدء التشغيل. حُفظت التجربة. {0}", error.message);
    }
  } finally {
    if (revision === requestRevision) startBtn.disabled = false;
  }
}

startBtn.addEventListener("click", () => {
  if (currentExperiment) void startExperiment(currentExperiment);
});

createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = fileInput.files[0];
  if (!file || createBtn.disabled) return;
  createBtn.disabled = loadBtn.disabled = true;
  try {
    if (pendingCreate?.file !== file) pendingCreate = { ...createPdfUpload(file), experimentKey: crypto.randomUUID() };
    createStatus.textContent = ui("جارٍ قراءة المحركات المتاحة…");
    await ensureSession();
    pendingCreate.manifest ??= await comparisonManifest(file, pendingCreate, () => {
      createStatus.textContent = ui("جارٍ رفع الملف والتحقق منه…");
    });
    createStatus.textContent = ui("جارٍ حفظ التجربة…");
    const exp = await reviewRequest("experiments", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": pendingCreate.experimentKey },
      body: JSON.stringify(pendingCreate.manifest),
    });
    pendingCreate = undefined;
    fileInput.value = "";
    createStatus.textContent = "";
    ++requestRevision;
    showExperiment(exp);
    void startExperiment(exp);
  } catch (error) {
    createStatus.textContent = ui("تعذر إعداد المقارنة. {0}", error.message);
  } finally {
    createBtn.disabled = loadBtn.disabled = false;
  }
});

async function loadExperiment(id) {
  if (!id || loadBtn.disabled) return;
  const revision = ++requestRevision;
  stopMonitoring();
  loadBtn.disabled = createBtn.disabled = true;
  statusMessage.textContent = ui("جارٍ فتح التجربة…");
  statusMessage.className = "";
  resetReview();
  try {
    await ensureSession();
    showExperiment(await readExperiment(id));
  } catch (error) {
    statusMessage.textContent = ui("تعذر فتح التجربة. {0}", error.message);
    statusMessage.className = "error";
    startBtn.disabled = false;
    showSetup(loadPanel);
  } finally {
    if (revision === requestRevision) loadBtn.disabled = createBtn.disabled = false;
  }
}

document.querySelector("#load-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void loadExperiment(experimentIdInput.value.trim());
});

showRecentExperiment();
const linkedExperiment = new URL(location.href).searchParams.get("experiment");
if (linkedExperiment) {
  experimentIdInput.value = linkedExperiment;
  void loadExperiment(linkedExperiment);
} else {
  void ensureSession().then(refreshSecurityState).catch(() => {
    securityState.querySelector("strong").textContent = ui("تعذر فتح جلسة المنصة");
  });
}

// --- Step 1: Disclosure Approval ---
// An external Variant is never started before a matching approval. This step shows the
// pending Disclosure Plans of this comparison and approves them; it never influences
// the quality judgement made in step 3.
async function renderApprovalStep() {
  const revision = ++approvalRevision;
  const exp = currentExperiment;
  approvalStep.hidden = !exp.trials.some((trial) => trial.status === "AwaitingApproval");
  approvalList.replaceChildren();

  const pendingTrials = exp.trials.filter(
    (trial) => trial.status === "AwaitingApproval" && trial.operationRunId,
  );
  if (exp.status !== "AwaitingApproval" && pendingTrials.length === 0) {
    const note = document.createElement("div");
    note.className = "warning-item";
    note.textContent = ui("لا توجد Variant خارجية تنتظر موافقة على Disclosure في هذه المقارنة.");
    approvalList.appendChild(note);
    return;
  }

  for (const trial of pendingTrials) {
    const item = document.createElement("div");
    item.className = "approval-item";
    const details = document.createElement("div");
    const heading = document.createElement("div");
    heading.textContent = ui("موافقة الإرسال للنتيجة {0}", getBlindedLabel(trial.variantId, exp.manifest.variants));
    details.appendChild(heading);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = ui("الموافقة على Disclosure");
    button.disabled = true;
    details.appendChild(button);
    item.appendChild(details);
    approvalList.appendChild(item);

    try {
      const response = await fetch(`/api/operation-runs/${encodeURIComponent(trial.operationRunId)}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const operation = await response.json();
      if (revision !== approvalRevision) return;
      if (operation.status !== "AwaitingApproval" || !operation.disclosurePlan) {
        item.classList.add("approved");
        button.textContent = ui("تمت الموافقة ({0})", operation.status);
        continue;
      }
      const plan = operation.disclosurePlan;
      const cost = plan.estimatedMaximumCost;
      for (const [name, value] of [
        [ui("الوجهة"), plan.destination],
        [ui("المنطقة"), plan.region],
        [ui("النموذج"), plan.metadata?.modelId],
        [ui("إصدار API"), plan.metadata?.apiVersion],
        [ui("أقصى سعر تقديري"), cost ? ui("{0} {1} حتى {2} صفحة", cost.amount, cost.currency, cost.maximumPages) : null],
        [ui("مراجعة نموذج التكلفة"), cost?.costModelRevision],
        ["nonce", plan.nonce],
      ]) {
        if (value === undefined || value === null) continue;
        renderMetricRow(details, name, String(value));
      }
      button.disabled = false;
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          await ensureSession();
          const approval = await fetch(`/api/operation-runs/${encodeURIComponent(operation.id)}/disclosure-approval`, {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
            body: JSON.stringify({ confirmed: true, nonce: plan.nonce, expectedVersion: operation.resourceVersion }),
          });
          if (!approval.ok) {
            const error = await approval.json().catch(() => ({}));
            throw new Error(error?.error?.message ?? `HTTP ${approval.status}`);
          }
          item.classList.add("approved");
          button.textContent = ui("تمت الموافقة");
          statusMessage.textContent = ui("تمت الموافقة على Disclosure الخاص بـ Operation Run {0}.", operation.id);
          statusMessage.className = "success";
          const refreshed = await fetch(`/api/experiments/${encodeURIComponent(exp.id)}`, { cache: "no-store" });
          if (refreshed.ok && currentExperiment?.id === exp.id) {
            currentExperiment = await completeExperiment(await refreshed.json());
            renderCurrentExperiment();
            void renderApprovalStep();
          }
        } catch (error) {
          button.disabled = false;
          statusMessage.textContent = ui("تعذر الموافقة: {0}", error.message);
          statusMessage.className = "error";
        }
      });
    } catch (error) {
      if (revision !== approvalRevision) return;
      const failure = document.createElement("div");
      failure.className = "warning-item";
      failure.textContent = ui("تعذر قراءة خطة الإفصاح: {0}", error.message);
      details.appendChild(failure);
    }
  }
}

function getDisplayedTrial(trials) {
  const succeeded = trials.filter((trial) => trial.status === "Succeeded");
  const withOutput = succeeded.filter((trial) => trial.executionOutcome?.outputArtifacts?.length > 0);
  return succeeded.find((trial) => trial.id === chosenTrialId)
    ?? withOutput.find((trial) => trial.eligibilityOutcome?.status === "Eligible")
    ?? withOutput[0] ?? succeeded[0];
}

// --- Render ---
function renderCurrentExperiment() {
  if (!currentExperiment) return;
  const revision = ++renderRevision;
  const exp = currentExperiment;
  const isBlinded = blindingToggle.checked;
  const manifest = isBlinded ? {
    ...exp.manifest,
    variants: exp.manifest.variants.map((_, index) => ({ name: ui("المحرك {0}", index + 1) })),
  } : exp.manifest;
  document.querySelector("#experiment-manifest").textContent = JSON.stringify({ manifestFingerprint: exp.manifestFingerprint, ...manifest }, null, 2);
  const isRandomized = randomizeToggle.checked;
  const variants = exp.manifest.variants;
  updateProgress();

  // Build display order (up to 3 for side-by-side) with stable randomization
  const orderedVariants = isRandomized ? randomizedVariants : variants;
  const displayOrder = orderedVariants.slice(Number(variantPage.value || 0) * 3, (Number(variantPage.value || 0) + 1) * 3);
  const selectedCaseId = caseSelect.value;

  // Find best values per metric for highlighting
  const metricDefs = exp.manifest.evaluationContract.metrics.map(metric => ({ ...metric, name: comparisonLabel(exp.manifest, metric.name) }));
  const bestByMetric = {};
  for (const def of metricDefs) {
    let bestVal = null;
    let bestVariantId = null;
    for (const variant of displayOrder) {
      const trial = getDisplayedTrial(exp.trials.filter((t) => t.variantId === variant.variantId && t.caseId === selectedCaseId));
      const val = trial?.evaluationOutcome?.metrics[def.metricId];
      if (val == null || trial.eligibilityOutcome?.status !== "Eligible") continue;
      const isBetter = bestVal == null
        || (def.direction === "lower_is_better" ? val < bestVal : val > bestVal);
      if (isBetter) { bestVal = val; bestVariantId = variant.variantId; }
    }
    bestByMetric[def.metricId] = bestVariantId;
  }

  // Render three cards
  resultsContainer.innerHTML = "";
  resultsContainer.hidden = false;
  reviewStepsSection.hidden = false;
  resultsStep.hidden = false;
  selectionStep.hidden = false;
  continuationStep.hidden = false;

  for (let i = 0; i < displayOrder.length; i++) {
    const variant = displayOrder[i];
    const variantTrials = exp.trials.filter((t) => t.variantId === variant.variantId && t.caseId === selectedCaseId);
    const succeededTrial = getDisplayedTrial(variantTrials);
    const ineligibleTrials = variantTrials.filter((t) =>
      ["Succeeded", "Failed", "Cancelled", "Skipped"].includes(t.status)
      && (t.eligibilityOutcome?.status !== "Eligible" || t.status !== "Succeeded"));
    const isIneligible = succeededTrial?.eligibilityOutcome?.status !== "Eligible";
    const awaitingApproval = variantTrials.some((trial) => trial.status === "AwaitingApproval");
    const held = variantTrials.some(trial => trial.status === "Held");
    const isRunning = !awaitingApproval && exp.status !== "Planned" && variantTrials.some((trial) => ["Pending", "Running"].includes(trial.status));

    const card = document.createElement("article");
    card.className = `result-card synthesis-card${awaitingApproval || held || isRunning ? " waiting" : isIneligible ? " ineligible" : ""}`;
    card.dataset.variantId = variant.variantId;
    card.classList.toggle("selected", Boolean(succeededTrial) && succeededTrial.id === chosenTrialId);

    // Header
    const header = document.createElement("header");
    header.className = "card-header";
    const label = document.createElement("span");
    label.className = "variant-label";
    label.textContent = isBlinded ? getBlindedLabel(variant.variantId, variants) : comparisonLabel(exp.manifest, variant.name);
    header.appendChild(label);

    if (!isBlinded && variant.role) {
      const role = document.createElement("span");
      role.className = `variant-role ${variant.role.toLowerCase()}`;
      role.textContent = variant.role;
      header.appendChild(role);
    }
    card.appendChild(header);

    // Eligibility
    const eligSection = document.createElement("div");
    eligSection.className = "card-section";
    const eligBadge = document.createElement("span");
    eligBadge.className = `eligibility-badge ${awaitingApproval || held || isRunning ? "waiting" : isIneligible ? "ineligible" : "eligible"}`;
    eligBadge.textContent = awaitingApproval ? ui("بانتظار موافقة Disclosure")
      : held ? ui("Workflow موقوفة بانتظار قرار Owner") : isRunning ? ui("جارٍ التنفيذ") : exp.status === "Planned" ? ui("لم يبدأ") : isIneligible ? ui("غير مؤهل") : ui("مؤهل");
    header.appendChild(eligBadge);
    if (isIneligible && !awaitingApproval && !held && !isRunning && ineligibleTrials.length > 0) {
      const firstFailed = succeededTrial?.eligibilityOutcome?.failedGates
        ?? ineligibleTrials[0]?.eligibilityOutcome?.failedGates;
      if (firstFailed?.length > 0) {
        const failReason = document.createElement("div");
        failReason.className = "warning-item";
        failReason.textContent = firstFailed.map((g) => g.reason).join(ui("؛ "));
        eligSection.appendChild(failReason);
      }
    }
    const observedTrial = succeededTrial ?? variantTrials.find(trial => trial.executionOutcome?.partial || trial.waitingReason);
    if (observedTrial?.workflowRunId) renderMetricRow(eligSection, "Workflow Run", observedTrial.workflowRunId);
    if (observedTrial?.waitingReason) renderMetricRow(eligSection, ui("سبب الانتظار"), observedTrial.waitingReason.message);
    if (observedTrial?.executionOutcome?.partial) renderMetricRow(eligSection, ui("تنفيذ جزئي"), ui("حُفظت مخرجات معتمدة؛ المسار لم يكتمل والنتيجة غير مؤهلة للاختيار."));
    if (eligSection.childElementCount) card.appendChild(eligSection);

    let chooseButton = null;
    if (!isIneligible && succeededTrial?.executionOutcome?.outputArtifacts?.length > 0) {
      const choose = document.createElement("button");
      chooseButton = choose;
      choose.type = "button";
      choose.className = "choose";
      choose.textContent = ui("اختر هذه النتيجة");
      choose.setAttribute("aria-label", ui("اختر {0} لتوثيق Result Selection", label.textContent));
      choose.addEventListener("click", () => {
        chosenTrialId = succeededTrial.id;
        selectTrialDropdown.value = chosenTrialId;
        updateSelectedTrialDisplay();
        document.querySelector("#select-reason").focus();
      });
    }
    // Preview the selected Trial's authorized Document IR in reading order.
    const contentSection = document.createElement("div");
    contentSection.className = "card-section";
    const contentTitle = document.createElement("h3");
    contentTitle.textContent = ui("المحتوى الناتج");
    contentSection.appendChild(contentTitle);
    const matchedCase = exp.manifest.inputSet.cases.find((c) => c.caseId === selectedCaseId);
    if (matchedCase) {
      renderMetricRow(contentSection, ui("الحالة المدخلة"), matchedCase.name);
    }
    if (succeededTrial?.executionOutcome?.outputArtifacts?.length > 0) {
      renderMetricRow(contentSection, ui("التكرار"), String(succeededTrial.repetitionIndex));
      for (const art of succeededTrial.executionOutcome.outputArtifacts) {
        renderMetricRow(contentSection, art.port, art.artifactId.slice(0, 12) + "…", {
          title: art.artifactId,
        });
      }
      const preview = document.createElement("div");
      preview.className = "output-preview invoice-snapshot";
      preview.textContent = ui("جارٍ تحميل محتوى النتيجة…");
      preview.setAttribute("role", "status");
      contentSection.appendChild(preview);
      loadOutputPreview(succeededTrial.operationRunId, preview, revision, succeededTrial, variant);
      contentSection.append(makeDownloadControls(succeededTrial.executionOutcome.outputArtifacts));
    } else {
      const noContent = document.createElement("div");
      noContent.className = "warning-item";
      noContent.textContent = variantTrials.some((trial) => trial.status === "AwaitingApproval")
        ? ui("بانتظار موافقة Disclosure؛ لم تُنتج نتيجة بعد.")
        : ui("لا توجد مخرجات معتمدة لهذه النتيجة.");
      contentSection.appendChild(noContent);
    }
    card.appendChild(contentSection);

    const details = document.createElement("details");
    details.className = "result-details";
    const summary = document.createElement("summary");
    summary.textContent = ui("المقاييس والتحذيرات");
    details.appendChild(summary);
    card.appendChild(details);

    // Metrics for the same input case shown in each card.
    {
      const metricsSection = document.createElement("div");
      metricsSection.className = "card-section";
      const metricsTitle = document.createElement("h3");
      metricsTitle.textContent = ui("المقاييس");
      metricsSection.appendChild(metricsTitle);
      for (const def of metricDefs) {
        const val = succeededTrial?.evaluationOutcome?.metrics[def.metricId];
        if (val == null) {
          renderMetricRow(metricsSection, def.name, ui("مفقود"), { isMissing: true });
        } else {
          const isBest = bestByMetric[def.metricId] === variant.variantId;
          renderMetricRow(metricsSection, def.name, formatMetric(def, val), { isBest });
        }
      }
      details.appendChild(metricsSection);
    }

    // Resources
    const resourceSection = document.createElement("div");
    resourceSection.className = "card-section";
    const resTitle = document.createElement("h3");
    resTitle.textContent = ui("الموارد");
    resourceSection.appendChild(resTitle);
    if (succeededTrial?.executionOutcome) {
      const ex = succeededTrial.executionOutcome;
      renderMetricRow(resourceSection, ui("الوقت (ms)"), ex.durationMilliseconds != null ? ex.durationMilliseconds.toLocaleString(language) : "—");
      renderMetricRow(resourceSection, "CPU (ms)", ex.cpuMilliseconds != null ? ex.cpuMilliseconds.toLocaleString(language) : "—");
      renderMetricRow(resourceSection, ui("ذروة الذاكرة (bytes)"), ex.peakMemoryBytes != null ? ex.peakMemoryBytes.toLocaleString(language) : "—");
    } else {
      const noRes = document.createElement("div");
      noRes.className = "warning-item";
      noRes.textContent = ui("لا توجد بيانات موارد");
      resourceSection.appendChild(noRes);
    }
    details.appendChild(resourceSection);

    // Cost is shown only when the evaluation contract recorded a cost metric.
    const costSection = document.createElement("div");
    costSection.className = "card-section";
    const costTitle = document.createElement("h3");
    costTitle.textContent = ui("التكلفة");
    costSection.appendChild(costTitle);
    const costMetrics = metricDefs.filter((metric) => /cost|price|تكلفة/i.test(`${metric.metricId} ${metric.name}`));
    if (costMetrics.length === 0) renderMetricRow(costSection, ui("التكلفة المقاسة"), ui("غير مسجلة"), { isMissing: true });
    for (const metric of costMetrics) {
      const value = succeededTrial?.evaluationOutcome?.metrics[metric.metricId];
      renderMetricRow(costSection, metric.name, value == null ? ui("مفقود") : `${value} ${metric.unit}`, { isMissing: value == null });
    }
    details.appendChild(costSection);

    // Warnings
    const warnSection = document.createElement("div");
    warnSection.className = "card-section";
    const warnTitle = document.createElement("h3");
    warnTitle.textContent = ui("التحذيرات");
    warnSection.appendChild(warnTitle);
    const failedTrials = variantTrials.filter((t) => t.status === "Failed");
    if (failedTrials.length > 0) {
      const w = document.createElement("div");
      w.className = "warning-item";
      w.textContent = ui("{0} محاولة فاشلة", failedTrials.length);
      warnSection.appendChild(w);
    }
    if (awaitingApproval || held || isRunning) {
      const w = document.createElement("div");
      w.className = "warning-item";
      w.textContent = awaitingApproval ? ui("المخرجات الخارجية محجوبة حتى موافقة Disclosure.")
        : ui("النتيجة لم تكتمل بعد.");
      warnSection.appendChild(w);
    }
    if (ineligibleTrials.length > 0 && !isIneligible) {
      const w = document.createElement("div");
      w.className = "warning-item";
      w.textContent = ui("{0} محاولة غير مؤهلة", ineligibleTrials.length);
      warnSection.appendChild(w);
    }
    if (failedTrials.length === 0 && ineligibleTrials.length === 0 && !awaitingApproval && !isRunning) {
      renderMetricRow(warnSection, ui("حالة التشغيل"), ui("لا توجد تحذيرات"), { color: "var(--accent)" });
    }
    details.appendChild(warnSection);

    if (chooseButton) card.appendChild(chooseButton);

    resultsContainer.appendChild(card);
  }

  renderParetoSection(exp, isBlinded);
  renderSelectionForm(exp, isBlinded, displayOrder, selectedCaseId);
}

async function loadOutputPreview(operationRunId, preview, revision, trial, variant) {
  try {
    if (trial?.workflowRunId) {
      const output = trial.executionOutcome?.outputArtifacts?.find(item => item.port === variant.workflow.evaluationOutput);
      if (!output) throw new Error("missing_workflow_output");
      const grantResponse = await fetch(`/api/artifacts/${encodeURIComponent(output.artifactId)}/download-grants`, {
        method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ representation: "original", maximumBytes: 2_000_000 }),
      });
      if (!grantResponse.ok) throw new Error("grant_unavailable");
      const grant = await grantResponse.json();
      const response = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, {
        headers: { "x-download-token": grant.token }, cache: "no-store",
      });
      if (!response.ok) throw new Error("document_unavailable");
      const body = await response.text();
      if (revision !== renderRevision) return;
      if ((response.headers.get("content-type") ?? "").includes("json")) renderDocumentIr(preview, JSON.parse(body));
      else preview.textContent = body;
      return;
    }
    if (!operationRunId) throw new Error("missing_operation_run");
    const response = await fetch(`/api/operation-runs/${encodeURIComponent(operationRunId)}`, { cache: "no-store" });
    if (!response.ok) throw new Error("operation_unavailable");
    const operation = await response.json();
    const result = operation.result;
    const documentIrArtifactId = result?.documentIrArtifactId ?? operation.outputManifest?.outputs?.documentIr?.[0];
    let documentIr = null;
    let content = "";
    if (documentIrArtifactId) {
      const grantResponse = await fetch(`/api/artifacts/${encodeURIComponent(documentIrArtifactId)}/download-grants`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ representation: "original", maximumBytes: 2_000_000 }),
      });
      if (!grantResponse.ok) throw new Error("grant_unavailable");
      const grant = await grantResponse.json();
      const documentResponse = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, {
        headers: { "x-download-token": grant.token }, cache: "no-store",
      });
      if (!documentResponse.ok) throw new Error("document_unavailable");
      documentIr = await documentResponse.json();
    } else if (["document-ir-v1", "document-ir-v2", "document-ir-v3"].includes(result?.schemaVersion)) {
      documentIr = result;
    } else {
      content = result?.transcript ?? result?.extractedText ?? result?.text ?? "";
    }
    if (revision !== renderRevision) return;
    if (documentIr) renderDocumentIr(preview, documentIr);
    else preview.textContent = content || ui("لا يتضمن سجل التشغيل معاينة نصية؛ راجع Artifact الناتج.");
  } catch {
    if (revision === renderRevision) preview.textContent = ui("تعذر تحميل Document IR المعتمدة؛ راجع Artifact الناتج.");
  }
}

function formatMetric(def, val) {
  if (def.unit === "ms" || def.metricId.includes("illi")) return `${val.toLocaleString(language)} ms`;
  if (def.unit === "bytes") return `${(val / 1024 / 1024).toFixed(1)} MB`;
  if (def.unit === "ratio" || val < 1) return (val * 100).toFixed(2) + "%";
  return val.toLocaleString(language);
}

function renderParetoSection(exp, isBlinded) {
  const pareto = exp.paretoFront;
  const objectives = exp.manifest.selectionPolicy.rankedObjectives ?? [];
  const metricDefs = exp.manifest.evaluationContract.metrics.map(metric => ({ ...metric, name: comparisonLabel(exp.manifest, metric.name) }));

  paretoSection.hidden = false;

  // Ranked objectives display
  const objContainer = document.querySelector("#ranked-objectives");
  objContainer.innerHTML = "";
  if (objectives.length > 0) {
    const title = document.createElement("h3");
    title.textContent = ui("الأهداف المرتبة (بدون score كلية خفية)");
    objContainer.appendChild(title);
    const list = document.createElement("ol");
    list.className = "objectives-list";
    for (let i = 0; i < objectives.length; i++) {
      const obj = objectives[i];
      const def = metricDefs.find((d) => d.metricId === obj.metricId);
      const li = document.createElement("li");
      const priority = document.createElement("span");
      priority.className = "priority";
      priority.textContent = `#${i + 1}`;
      const name = document.createElement("span");
      name.textContent = def?.name ?? obj.metricId;
      const dir = document.createElement("span");
      dir.className = "direction";
      dir.textContent = obj.direction === "minimize" ? ui("↓ أقل أفضل") : ui("↑ أعلى أفضل");
      li.appendChild(priority);
      li.appendChild(name);
      li.appendChild(dir);
      list.appendChild(li);
    }
    objContainer.appendChild(list);
  }

  // Missing data notice
  const missingNotice = document.querySelector("#missing-data-notice");
  missingNotice.innerHTML = "";
  const hasMissing = pareto.some((p) => Object.values(p.metrics).some((v) => v == null));
  if (hasMissing) {
    missingNotice.innerHTML = `<div class="warning-item">${ui("⚠ بعض القيم مفقودة — المقارنة قد تكون غير مكتملة")}</div>`;
  }

  // Pareto table
  const thead = document.querySelector("#pareto-thead");
  const tbody = document.querySelector("#pareto-tbody");
  thead.innerHTML = "";
  tbody.innerHTML = "";

  const headerRow = document.createElement("tr");
  const thVariant = document.createElement("th");
  thVariant.textContent = ui("المرشح");
  headerRow.appendChild(thVariant);
  for (const obj of objectives) {
    const th = document.createElement("th");
    const def = metricDefs.find((d) => d.metricId === obj.metricId);
    th.textContent = def?.name ?? obj.metricId;
    headerRow.appendChild(th);
  }
  const thDom = document.createElement("th");
  thDom.textContent = ui("مُسيطر عليه؟");
  headerRow.appendChild(thDom);
  thead.appendChild(headerRow);

  for (const item of pareto) {
    const row = document.createElement("tr");
    const variantName = isBlinded
      ? getBlindedLabel(item.variantId, exp.manifest.variants)
      : comparisonLabel(exp.manifest, exp.manifest.variants.find(v => v.variantId === item.variantId)?.name) ?? item.variantId;

    const tdName = document.createElement("td");
    tdName.textContent = variantName;
    row.appendChild(tdName);

    for (const obj of objectives) {
      const td = document.createElement("td");
      const val = item.metrics[obj.metricId];
      if (val == null) {
        td.textContent = ui("مفقود");
        td.className = "metric-value missing";
      } else {
        const def = metricDefs.find((d) => d.metricId === obj.metricId);
        td.textContent = def ? formatMetric(def, val) : String(val);
      }
      row.appendChild(td);
    }

    const tdDominated = document.createElement("td");
    tdDominated.className = item.dominated ? "dominated" : "non-dominated";
    tdDominated.textContent = item.dominated ? ui("نعم") : ui("لا — على الجبهة");
    row.appendChild(tdDominated);
    tbody.appendChild(row);
  }
}

function getBlindedLabel(variantId, variants) {
  const idx = variants.findIndex((v) => v.variantId === variantId);
  return BLINDED_LABELS[idx] ?? ui("نتيجة {0}", idx + 1);
}

function renderSelectionForm(exp, isBlinded, displayOrder, selectedCaseId) {
  selectionSection.hidden = false;

  // Populate dropdown with only eligible trials
  selectTrialDropdown.innerHTML = `<option value="">${ui("— اختر Trial مؤهلة —")}</option>`;
  const eligibleTrials = exp.trials.filter((t) =>
    t.status === "Succeeded"
    && t.caseId === selectedCaseId
    && displayOrder.some((variant) => variant.variantId === t.variantId)
    && t.eligibilityOutcome?.status === "Eligible"
    && t.executionOutcome?.outputArtifacts?.length > 0);
  if (!eligibleTrials.some((trial) => trial.id === chosenTrialId)) chosenTrialId = null;

  for (const trial of eligibleTrials) {
    const variant = exp.manifest.variants.find((v) => v.variantId === trial.variantId);
    const label = isBlinded
      ? getBlindedLabel(trial.variantId, exp.manifest.variants)
      : comparisonLabel(currentExperiment.manifest, variant?.name) ?? trial.variantId;
    const caseInfo = exp.manifest.inputSet.cases.find((c) => c.caseId === trial.caseId);
    const option = document.createElement("option");
    option.value = trial.id;
    option.textContent = ui("{0} — {1} — التكرار {2}", label, caseInfo?.name ?? trial.caseId, trial.repetitionIndex);
    selectTrialDropdown.appendChild(option);
    if (trial.id === chosenTrialId) selectTrialDropdown.value = option.value;
  }
  updateSelectedTrialDisplay();

  // Disable form if no eligible trials
  const submitBtn = document.querySelector("#select-btn");
  submitBtn.disabled = eligibleTrials.length === 0;

  // Render existing selections
  const existingDiv = document.querySelector("#existing-selections");
  existingDiv.innerHTML = "";
  if (exp.selections.length > 0) {
    const h3 = document.createElement("h3");
    h3.textContent = ui("الاختيارات المسجلة ({0})", exp.selections.length);
    h3.style.marginTop = "1rem";
    existingDiv.appendChild(h3);
    for (const sel of exp.selections) {
      const div = document.createElement("div");
      div.className = "selection-record";
      const fields = [
        [ui("المرشح"), isBlinded ? getBlindedLabel(sel.variantId, exp.manifest.variants) : sel.variantId],
        ["Artifact", sel.artifactId],
        ...(sel.workflowOutput ? [["Workflow Output", `${sel.workflowOutput.workflowRunId} / ${sel.workflowOutput.outputName}`]] : []),
        [ui("الغرض"), sel.targetPurpose], [ui("السبب"), sel.reason],
        ...(sel.notes ? [[ui("ملاحظات"), sel.notes]] : []),
        [ui("الفاعل"), sel.selectedBy], [ui("التاريخ"), sel.createdAt],
      ];
      for (const [name, value] of fields) renderMetricRow(div, name, value);
      existingDiv.appendChild(div);
    }
  }
  const challengerSelections = exp.selections.filter((selection) =>
    exp.manifest.variants.some((variant) => variant.variantId === selection.variantId && variant.kind !== "Workflow" && variant.role === "Challenger"));
  promotionSection.hidden = challengerSelections.length === 0 || isBlinded;
  promotionSelection.replaceChildren(...challengerSelections.map((selection) => {
    const option = document.createElement("option");
    option.value = selection.id;
    option.textContent = `${selection.variantId} — ${selection.targetPurpose} — ${selection.createdAt}`;
    return option;
  }));
}

function renderPromotionGates(proposal) {
  const container = document.querySelector("#promotion-gates");
  container.replaceChildren();
  const heading = document.createElement("h3");
  heading.textContent = `Promotion Proposal ${proposal.id}: ${proposal.eligible ? ui("كل البوابات ناجحة") : ui("بوابات فاشلة")}`;
  container.appendChild(heading);
  for (const gate of proposal.gates) {
    const row = document.createElement("div");
    row.className = "selection-record";
    row.style.borderColor = gate.passed ? "var(--accent)" : "var(--warn)";
    row.textContent = `${gate.passed ? ui("نجاح") : ui("فشل")} — ${gate.gate}: ${gate.actual ?? ui("مفقود")} / ${gate.required}. ${gate.evidence}`;
    container.appendChild(row);
  }
  promotionApplyForm.hidden = false;
  const scope = document.querySelector("#promotion-scope").value;
  document.querySelector("#promotion-expected-revision").value = String(scope === "Owner"
    ? promotionCatalog?.defaults.owner?.revision ?? 0
    : promotionCatalog?.defaults.platform.revision ?? 0);
  document.querySelector("#promotion-override").required = !proposal.eligible;
}

promotionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await ensureSession();
    const policy = JSON.parse(document.querySelector("#promotion-policy").value);
    const response = await fetch("/api/promotion-proposals", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ selectionId: promotionSelection.value, policy }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error?.message ?? `HTTP ${response.status}`);
    currentProposal = result;
    const catalogResponse = await fetch(`/api/provider-catalog?capability=${encodeURIComponent(result.capability)}`, { cache: "no-store" });
    if (!catalogResponse.ok) throw new Error(ui("تعذر تحميل المراجعة الحالية للافتراضي"));
    promotionCatalog = await catalogResponse.json();
    renderPromotionGates(result);
    statusMessage.textContent = ui("تم حفظ Promotion Proposal. لم يتغير أي افتراضي.");
    statusMessage.className = "success";
  } catch (error) {
    statusMessage.textContent = ui("تعذر إنشاء الاقتراح: {0}", error.message);
    statusMessage.className = "error";
  }
});

document.querySelector("#promotion-scope").addEventListener("change", () => {
  if (currentProposal) renderPromotionGates(currentProposal);
});

promotionApplyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentProposal) return;
  try {
    await ensureSession();
    const scope = document.querySelector("#promotion-scope").value;
    const expectedRevision = Number(document.querySelector("#promotion-expected-revision").value);
    const reason = document.querySelector("#promotion-reason").value.trim();
    const overrideReason = document.querySelector("#promotion-override").value.trim();
    const confirmed = document.querySelector("#promotion-confirmed").checked;
    const response = await fetch(`/api/promotion-proposals/${encodeURIComponent(currentProposal.id)}/apply`, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ scope, expectedRevision, reason, confirmed,
        ...(overrideReason ? { overrideReason } : {}) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error?.message ?? `HTTP ${response.status}`);
    statusMessage.textContent = ui("تم تغيير {0} Default إلى المراجعة {1}، وحفظ Catalog Snapshot جديدة.", scope, result.revision);
    statusMessage.className = "success";
    const catalogResponse = await fetch(`/api/provider-catalog?capability=${encodeURIComponent(currentProposal.capability)}`, { cache: "no-store" });
    if (catalogResponse.ok) promotionCatalog = await catalogResponse.json();
    renderPromotionGates(currentProposal);
    document.querySelector("#promotion-confirmed").checked = false;
  } catch (error) {
    statusMessage.textContent = ui("تعذر تغيير الافتراضي: {0}", error.message);
    statusMessage.className = "error";
  }
});

// --- Submit selection ---
selectionForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const trial = currentExperiment?.trials.find((item) => item.id === selectTrialDropdown.value);
  const artifacts = trial?.executionOutcome?.outputArtifacts ?? [];
  const artifact = artifacts.find(item => item.port === document.querySelector("#select-output").value);
  if (trial?.status !== "Succeeded" || trial.eligibilityOutcome?.status !== "Eligible" || !artifact) {
    statusMessage.textContent = ui("يجب اختيار Trial مؤهلة");
    statusMessage.className = "error";
    return;
  }
  const { id: trialId, variantId, caseId } = trial;
  const artifactId = artifact.artifactId;
  const purpose = document.querySelector("#select-purpose").value.trim();
  const reason = document.querySelector("#select-reason").value.trim();
  const notes = document.querySelector("#select-notes").value.trim();

  if (!reason) {
    statusMessage.textContent = ui("السبب مطلوب");
    statusMessage.className = "error";
    return;
  }
  if (!purpose) {
    statusMessage.textContent = ui("الغرض مطلوب");
    statusMessage.className = "error";
    return;
  }

  const submitBtn = document.querySelector("#select-btn");
  submitBtn.disabled = true;

  try {
    await ensureSession();
    const res = await fetch(`/api/experiments/${encodeURIComponent(currentExperiment.id)}/selections`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "idempotency-key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        trialId,
        variantId,
        caseId,
        artifactId,
        ...(trial.workflowRunId ? { workflowOutputName: artifact.port } : {}),
        targetPurpose: purpose,
        reason,
        ...(notes ? { notes } : {}),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `HTTP ${res.status}`);
    }
    statusMessage.textContent = ui("تم حفظ Result Selection. متابعة Workflow تتطلب تطبيقًا صريحًا في الخطوة الخامسة.");
    statusMessage.className = "success";
    // Reload experiment to see updated selections
    const reloadRes = await fetch(`/api/experiments/${encodeURIComponent(currentExperiment.id)}`, { cache: "no-store" });
    if (reloadRes.ok) {
      currentExperiment = await completeExperiment(await reloadRes.json());
      renderCurrentExperiment();
      void renderApprovalStep();
    }
  } catch (err) {
    statusMessage.textContent = ui("خطأ في الحفظ: {0}", err.message);
    statusMessage.className = "error";
  } finally {
    submitBtn.disabled = selectTrialDropdown.options.length <= 1;
  }
});

// --- Step 4: Workflow continuation through the Result Selection Gate ---
// The gate pins one selection identity. Applying another one appends a new gate
// generation and marks the previous consumer Stale, so the continuation always runs
// under a decision the Owner applied here.
loadWorkflowBtn.addEventListener("click", async () => {
  const workflowRunId = workflowRunIdInput.value.trim();
  if (!workflowRunId) return;
  loadWorkflowBtn.disabled = true;
  try {
    await ensureSession();
    const response = await fetch(`/api/workflow-runs/${encodeURIComponent(workflowRunId)}`, { cache: "no-store" });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error?.error?.message ?? `HTTP ${response.status}`);
    }
    currentWorkflowRun = await response.json();
    const definitionResponse = await fetch(
      `/api/workflow-definitions/${encodeURIComponent(currentWorkflowRun.workflowDefinitionId)}`,
      { cache: "no-store" },
    );
    if (!definitionResponse.ok) throw new Error(ui("تعذر قراءة تعريف Workflow"));
    const definition = await definitionResponse.json();
    gateStepIds = definition.definition.steps
      .filter((step) => step.kind === "ResultSelectionGate")
      .map((step) => step.id);
    currentGateStepId = gateStepIds[0] ?? null;
    // More than one gate must be chosen explicitly rather than silently taking the first.
    const gateStepSelect = document.querySelector("#gate-step-select");
    const gateStepLabel = document.querySelector("#gate-step-label");
    const multiple = gateStepIds.length > 1;
    gateStepSelect.hidden = !multiple;
    gateStepLabel.hidden = !multiple;
    gateStepSelect.replaceChildren(...gateStepIds.map((id) => {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = id;
      return option;
    }));
    gateStepSelect.value = currentGateStepId ?? "";
    await renderGateState();
  } catch (error) {
    statusMessage.textContent = ui("تعذر تحميل متابعة Workflow: {0}", error.message);
    statusMessage.className = "error";
  } finally {
    loadWorkflowBtn.disabled = false;
  }
});

async function renderGateState() {
  gateState.replaceChildren();
  const run = currentWorkflowRun;
  if (!run) return;
  if (!currentGateStepId) {
    const note = document.createElement("div");
    note.className = "warning-item";
    note.textContent = ui("لا تحتوي هذه الـ Workflow Run على Result Selection Gate.");
    gateState.appendChild(note);
    gateApplyForm.hidden = true;
    return;
  }
  const gate = run.stepInstances.find((instance) => instance.stepId === currentGateStepId);
  updateProgress();
  const panel = document.createElement("div");
  panel.className = "gate-state";
  for (const [name, value] of [
    [ui("حالة الـ Workflow Run"), run.status],
    [ui("حالة البوابة"), gate?.status ?? ui("غير موجودة")],
    [ui("سبب الانتظار"), gate?.statusReason?.code ?? "—"],
    [ui("الجيل"), gate?.generation ?? "—"],
    [ui("الـ Experiment المفوَّض"), gate?.experimentId ?? "—"],
    [ui("Result Selection المثبّت"), gate?.selectionId ?? ui("لم يثبت أي اختيار بعد")],
    [ui("Artifact المطلق"), gate?.outputs?.selectedArtifact ?? "—"],
  ]) {
    renderMetricRow(panel, name, String(value));
  }
  gateState.appendChild(panel);

  const stale = run.stepInstances.filter(
    (instance) => instance.stepId !== currentGateStepId && instance.status === "Stale",
  );
  if (stale.length > 0) {
    const note = document.createElement("div");
    note.className = "warning-item";
    note.textContent = ui("مستهلكون سابقون للبوابة الآن Stale: {0}", stale.map((item) => item.stepId).join(ui("، ")));
    gateState.appendChild(note);
  }

  // A gate only accepts selections of the Experiment it was bound to, which the step
  // generation records when the gate opens. Falling back to the loaded Experiment would
  // offer decisions the gate cannot accept.
  const experimentId = gate?.experimentId ?? null;
  const selections = experimentId ? await loadSelectionsForGate(experimentId) : [];
  if (!experimentId) {
    const note = document.createElement("div");
    note.className = "warning-item";
    note.textContent = ui("لم تسجّل البوابة أي Experiment مفوَّض بعد، فلا يمكن تطبيق اختيار عليها.");
    gateState.appendChild(note);
  }
  gateSelection.replaceChildren(...selections.map((selection, index) => {
    const option = document.createElement("option");
    option.value = selection.id;
    option.textContent = `${blindingToggle.checked ? ui("اختيار {0}", index + 1) : selection.variantId} — ${selection.targetPurpose} — ${selection.createdAt}`;
    return option;
  }));
  gateApplyBtn.disabled = selections.length === 0;
  gateApplyForm.hidden = selections.length === 0;
}

// Choosing another gate must change which decision the panel is about: the gate, the
// Experiment it was delegated to, and the selections it accepts all differ per gate.
document.querySelector("#gate-step-select").addEventListener("change", async (event) => {
  currentGateStepId = event.target.value || null;
  gateSelection.replaceChildren();
  gateApplyForm.hidden = true;
  gateApplyBtn.disabled = true;
  try {
    await renderGateState();
  } catch (error) {
    statusMessage.textContent = ui("تعذر عرض حالة البوابة: {0}", error.message);
    statusMessage.className = "error";
  }
});

async function loadSelectionsForGate(experimentId) {
  if (!experimentId) return [];
  if (currentExperiment && currentExperiment.id === experimentId) return currentExperiment.selections;
  return fetchListPages(`/api/experiments/${encodeURIComponent(experimentId)}/selections`, "selections");
}

gateApplyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const selectionId = gateSelection.value;
  const reason = document.querySelector("#gate-reason").value.trim();
  if (!selectionId || !reason) return;
  gateApplyBtn.disabled = true;
  try {
    await ensureSession();
    const response = await fetch(
      `/api/workflow-runs/${encodeURIComponent(currentWorkflowRun.id)}/steps/${encodeURIComponent(currentGateStepId)}/selection`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ selectionId, reason }),
      },
    );
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error?.error?.message ?? `HTTP ${response.status}`);
    }
    const applied = await response.json();
    currentWorkflowRun = applied;
    await renderGateState();
    document.querySelector("#gate-reason").value = "";
    statusMessage.textContent =
      ui("طُبّق الاختيار {0} في جيل البوابة {1}.", applied.appliedSelection.selectionId, applied.appliedSelection.generation);
    statusMessage.className = "success";
  } catch (error) {
    statusMessage.textContent = ui("تعذر تطبيق الاختيار: {0}", error.message);
    statusMessage.className = "error";
  } finally {
    gateApplyBtn.disabled = gateSelection.options.length === 0;
  }
});


// Manual review is a sidecar to the saved Experiment. It never creates Selection/Promotion.
function populateManualSample() {
  manualElement("sample").replaceChildren();
  for (const trial of currentExperiment?.trials ?? []) {
    if (trial.status !== "Succeeded") continue;
    for (const output of trial.executionOutcome?.outputArtifacts ?? []) {
      const option = document.createElement("option");
      option.value = JSON.stringify({ trialId: trial.id, artifactId: output.artifactId });
      option.textContent = ui("{0} · {1} · التكرار {2} · {3}", currentExperiment.manifest.inputSet.cases.find(c => c.caseId === trial.caseId)?.name ?? trial.caseId, blindingToggle.checked ? getBlindedLabel(trial.variantId, currentExperiment.manifest.variants) : comparisonLabel(currentExperiment.manifest, currentExperiment.manifest.variants.find(v => v.variantId === trial.variantId)?.name), trial.repetitionIndex, output.port);
      manualElement("sample").append(option);
    }
  }
}
async function manualApi(path, body) {
  await ensureSession();
  const response = await fetch(`/api${path}`, body === undefined ? {} : { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.message ?? `HTTP ${response.status}`);
  return value;
}
function manualError(error) { manualElement("status").textContent = error.message; }
manualElement("create").addEventListener("submit", async event => {
  event.preventDefault();
  if (manualRequestPending || !currentExperiment) return;
  manualRequestPending = true;
  try {
    const revision = manualElement("revision").value.trim();
    const review = await manualApi(`/experiments/${currentExperiment.id}/manual-reviews`, { protocol: {
      revision, purpose: "OwnerReview", rubric: { revision, criteria: [{ id: "fidelity", instruction: manualElement("instruction").value,
        anchors: [{ value: "insufficient", description: manualElement("low").value }, { value: "sufficient", description: manualElement("high").value }] }] },
      sample: [...manualElement("sample").selectedOptions].map(o => JSON.parse(o.value)), seed: manualElement("seed").value,
      blinded: blindingToggle.checked, randomized: randomizeToggle.checked } });
    manualElement("id").value = review.id;
    manualElement("approve").checked = false;
    await loadManualReview();
  } catch(error) { manualError(error); } finally { manualRequestPending = false; }
});
function closeManualReview() {
  ++manualLoadRevision;
  manualPresentation = null;
  manualAudit = null;
  manualElement("workspace").hidden = true;
  document.body.classList.remove("manual-review-active");
}
manualElement("close").addEventListener("click", closeManualReview);
manualElement("load").addEventListener("submit", event => { event.preventDefault(); void loadManualReview().catch(manualError); });
manualElement("item").addEventListener("change", () => { void loadManualItem().catch(manualError); });
function manualHead(itemId) {
  const superseded = new Set(manualAudit.judgments.map(j => j.supersedes));
  return manualAudit.judgments.find(j => j.itemId === itemId && !superseded.has(j.id));
}
async function loadManualReview() {
  document.body.classList.remove("manual-review-active");
  const revision = ++manualLoadRevision;
  manualPresentation = null;
  manualAudit = null;
  manualElement("workspace").hidden = true;
  const reviewId = manualElement("id").value.trim();
  const audit = await completeEmbeddedList(await manualApi(`/manual-reviews/${encodeURIComponent(reviewId)}`),
    `/api/manual-reviews/${encodeURIComponent(reviewId)}`, "judgments");
  if (revision !== manualLoadRevision) return;
  manualAudit = audit;
  manualElement("item").replaceChildren(...audit.items.map((item, index) => {
    const option = document.createElement("option"); option.value = item.id;
    option.textContent = ui("عنصر {0} · {1}{2}", index + 1, item.kind === "Pairwise" ? ui("تفضيل زوجي") : ui("قبول منفرد"), manualHead(item.id) ? ui(" · محفوظ") : "");
    return option;
  }));
  manualElement("status").textContent = ui("حُفظ {0} من {1}. {2}", audit.report.judgedItems, audit.report.plannedItems, audit.protocol.purpose === "IntegrationFixture" ? ui("بيانات اختبار معلنة؛ ليست أحكام Owner حقيقية.") : ui("أحكام Owner مستقلة عن اعتماد النماذج."));
  manualElement("report").hidden = audit.report.missingItems.length > 0;
  manualElement("report-content").textContent = JSON.stringify(audit.report, null, 2);
  document.body.classList.add("manual-review-active");
  manualElement("workspace").hidden = false;
  await loadManualItem();
}
async function loadManualItem() {
  const revision = ++manualLoadRevision;
  manualPresentation = null;
  manualElement("judgment").hidden = true;
  manualElement("results").replaceChildren();
  const presentation = await manualApi(`/manual-reviews/${manualAudit.id}/items/${manualElement("item").value}`);
  if (revision !== manualLoadRevision) return;
  manualElement("protocol-state").textContent = ui("{0} · تعمية {1} · عشوائية {2}", presentation.rubric.revision, presentation.blinded ? ui("مفعلة") : ui("معطلة"), presentation.randomized ? ui("مفعلة") : ui("معطلة"));
  manualElement("rubric").replaceChildren(...presentation.rubric.criteria.map(c => {
    const p = document.createElement("p"); p.textContent = `${c.instruction} — ${c.anchors.map(a => `${a.value}: ${a.description}`).join(" / ")}`; return p;
  }));
  const previous = manualHead(presentation.itemId);
  const decisions = presentation.kind === "Pairwise" ? [["A", ui("أفضل أ")], ["B", ui("أفضل ب")], ["Tie", ui("متعادل")], ["Undecided", ui("غير محسوم")]]
    : [["Accepted", ui("مقبولة منفردة")], ["Rejected", ui("غير مقبولة منفردة")], ["Undecided", ui("غير محسوم")]];
  manualElement("decision").replaceChildren(...[["", ui("اختر حكمًا")], ...decisions].map(([value, label]) => {
    const o = document.createElement("option"); o.value = value; o.textContent = label; return o;
  }));
  manualElement("decision").value = previous?.decision ?? "";
  manualElement("reason").value = previous?.reason ?? "";
  manualElement("ratings").replaceChildren();
  for (const result of presentation.results) {
    const card = document.createElement("article"); card.className = "result-card";
    const title = document.createElement("h3"); title.textContent = ui("نتيجة {0}{1}", result.label, result.variantId ? ` · ${result.variantId}` : "");
    const content = document.createElement("div"); content.className = "output-preview";
    const sourceButton = document.createElement("button"); sourceButton.type = "button"; sourceButton.textContent = ui("تنزيل المصدر للمقارنة");
    sourceButton.addEventListener("click", async () => {
      try {
        const grant = await manualApi(`/artifacts/${result.sourceArtifactId}/download-grants`, { representation: "original", maximumBytes: 20_000_000 });
        const response = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, { headers: { "x-download-token": grant.token }, cache: "no-store" });
        if (!response.ok) throw new Error(ui("تعذر تنزيل المصدر."));
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a"); link.href = url; link.download = "review-source"; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch(error) { manualError(error); }
    });
    card.append(title, sourceButton, content); manualElement("results").append(card);
    const grant = await manualApi(`/artifacts/${result.artifactId}/download-grants`, { representation: "original", maximumBytes: 2_000_000 });
    const response = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, { headers: { "x-download-token": grant.token }, cache: "no-store" });
    if (!response.ok) throw new Error(ui("تعذر تحميل نتيجة العينة؛ لم يُسجل حكم."));
    const body = await response.text();
    if (revision !== manualLoadRevision) return;
    let ir; try { ir = JSON.parse(body); } catch { /* Text outputs remain plain text. */ }
    if (ir?.schemaVersion?.startsWith("document-ir-")) renderDocumentIr(content, ir); else content.textContent = body;
    for (const criterion of presentation.rubric.criteria) {
      const label = document.createElement("label"); label.textContent = `${result.label} · ${criterion.instruction}`;
      const select = document.createElement("select"); select.dataset.result = result.label; select.dataset.criterion = criterion.id;
      for (const anchor of [{ value: "", description: ui("مفقود / لا أستطيع الحكم") }, ...criterion.anchors]) {
        const option = document.createElement("option"); option.value = anchor.value; option.textContent = anchor.description; select.append(option);
      }
      select.value = previous?.ratings[result.label]?.[criterion.id] ?? "";
      label.append(select); manualElement("ratings").append(label);
    }
  }
  manualPresentation = presentation;
  manualElement("judgment").hidden = false;
}
manualElement("judgment").addEventListener("submit", async event => {
  event.preventDefault();
  if (manualRequestPending || !manualPresentation) return;
  manualRequestPending = true;
  try {
    manualElement("status").textContent = ui("جارٍ حفظ الحكم…");
    const item = manualPresentation, ratings = Object.fromEntries(item.results.map(r => [r.label, {}]));
    for (const select of manualElement("ratings").querySelectorAll("select")) ratings[select.dataset.result][select.dataset.criterion] = select.value || null;
    await manualApi(`/manual-reviews/${item.reviewId}/judgments`, { judgment: { itemId: item.itemId,
      supersedes: manualHead(item.itemId)?.id ?? null, decision: manualElement("decision").value, ratings, reason: manualElement("reason").value } });
    await loadManualReview();
  } catch(error) { manualError(error); } finally { manualRequestPending = false; }
});
