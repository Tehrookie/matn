import { ui } from "../locale.js";
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function evaluationControls(state) {
  return `<section class="evaluation-controls" aria-label="${ui("خيارات التقييم")}">
    <h2>${ui("خيارات التقييم")}</h2>${state.caseOptions}
    <div class="evaluation-toggles">
      <button class="evaluation-toggle" data-action="toggle-blind" aria-pressed="${state.blind}"><i></i>${ui("إخفاء هوية المحركات")}</button>
      <button class="evaluation-toggle" data-action="toggle-random" aria-pressed="${state.randomOrder}"><i></i>${ui("ترتيب عشوائي")}</button>
    </div></section>`;
}

function manuscript() {
  return `<div class="manuscript" aria-hidden="true">
    <div class="orbit"></div><div class="leaf verso"><i></i></div>
    <div class="leaf recto"><div class="folio-mark">مَـتن</div><i></i></div>
  </div>`;
}

export function renderSynthesis({ providers, state, renderDisclosureBanner }) {
  const exp = state.experiment;
  const review = exp ? `/experiment-review?experiment=${encodeURIComponent(exp.id)}` : "/experiment-review";
  const progress = [ui("إعداد التجربة"), ui("موافقة الإرسال"), ui("مقارنة المحركات"), ui("توثيق الاختيار"), ui("متابعة سير العمل")];
  return `<main class="page comparison" id="main-content" tabindex="-1">
    <section class="${exp ? "page-heading" : "cover"}">
      <div class="cover-copy">
        <h1>${escapeHtml(exp?.name ?? ui("مقارنة المستندات"))}</h1>
        <p>${exp ? ui("اقرأ مخرجات المحركات جنبًا إلى جنب، ثم وثّق اختيارك.") : ui("قارن قراءتين للمستند نفسه. ارفع ملف PDF، وراجع النص المستخرج من كل محرك قبل اعتماد النتيجة.")}</p>
        <div class="heading-actions">
          <button class="primary" data-action="${state.canStart ? "start" : "upload"}" ${state.busy ? "disabled" : ""}>${state.canStart ? ui("ابدأ تشغيل التجربة") : exp ? ui("مقارنة جديدة") : ui("اختر ملف PDF")}</button>
          <button data-action="${exp ? "manifest" : "load"}">${exp ? ui("تفاصيل التجربة") : ui("فتح تجربة محفوظة")}</button>
        </div>
        ${!exp ? `<small class="file-spec">${ui("PDF · حتى ٢٠ صفحة · معالجة محلية")}</small>` : ""}
        ${state.recent && !exp ? `<a class="recent" href="/?experiment=${encodeURIComponent(state.recent)}">${ui("استئناف آخر تجربة")}</a>` : ""}
      </div>${exp ? "" : manuscript()}
    </section>
    ${state.message ? `<p class="run-status" role="status">${escapeHtml(state.message)}</p>` : ""}
    ${exp ? `<ol class="progress" aria-label="${ui("مراحل التجربة")}">${progress.map((label, index) =>
      `<li class="${index < state.stage && (index !== 1 || state.approved) ? "done" : ""}" ${index === state.stage ? 'aria-current="step"' : ""}>${label}</li>`).join("")}</ol>` : ""}
    ${evaluationControls(state)}
    ${renderDisclosureBanner()}
    ${providers.length ? `<section class="synthesis-grid" aria-label="${ui("مقارنة المحركات")}">${providers.map(provider => renderSynthesisCard(provider, state)).join("")}</section>${renderSynthesisDecision(providers, state)}` : ""}
    <section class="directory" aria-label="${ui("مسارات العمل")}">
      <h2>${exp ? ui("متابعة التجربة") : ui("مسارات العمل")}</h2>
      <div><a href="${review}">${ui("المراجعة التفصيلية")}</a><p>${ui("مقاييس الجودة، التحكيم اليدوي وتوثيق القرار.")}</p></div>
      ${!exp ? `<div><a href="/workspace#processing">${ui("معالجة ملف")}</a><p>${ui("فحص المستندات وقراءة صفحاتها وتفريغ الصوت.")}</p></div><div><a href="/workspace#rag">${ui("البحث في المجموعة")}</a><p>${ui("استرجاع مقاطع من الملفات مع مصادرها.")}</p></div>` : ""}
    </section>
    ${state.mode ? `<p class="security-note">${ui("وضع تفويض الإرسال")} <bdi>${escapeHtml(state.mode)}</bdi></p>` : ""}
    <dialog id="experiment-details" aria-label="${ui("تفاصيل التجربة")}"><div id="details-content"></div><form method="dialog"><button>${ui("إغلاق")}</button></form></dialog>
  </main>`;
}

function renderSynthesisCard(provider, state) {
  const awaiting = provider.state === "AwaitingApproval";
  const selected = state.selected === provider.id;

  return `<article class="synthesis-card ${awaiting ? "locked" : ""} ${selected ? "selected" : ""}" data-trial="${escapeHtml(provider.id)}">
    <header><div>${provider.location ? `<span class="provider-place">${escapeHtml(provider.location)}</span>` : ""}<h2>${escapeHtml(provider.displayName)}</h2>${provider.profile ? `<small>${escapeHtml(provider.profile)}</small>` : ""}</div><span class="status ${provider.state === "Succeeded" ? "green" : "amber"}">${escapeHtml(provider.status)}</span></header>
    <div class="invoice-snapshot ${awaiting ? "obscured" : ""}">
      <div class="invoice-title"><span>${escapeHtml(provider.fileName)}</span><strong>${ui("المحتوى الناتج")}</strong></div>
      <div class="invoice-content"></div>
      ${awaiting ? `<div class="snapshot-lock"><strong>${ui("بانتظار موافقة الإرسال")}</strong><button type="button" data-action="approve" data-provider="${escapeHtml(provider.id)}">${ui("راجع خطة الإفصاح")}</button></div>` : ""}
    </div>
    <div class="synthesis-metrics">${provider.quality.map(([name, value, progress]) => `<div><span>${escapeHtml(name)}<b>${escapeHtml(value)}</b></span>${progress === null ? "" : `<i><em style="width:${progress}%"></em></i>`}</div>`).join("")}</div>
    <dl class="facts">${provider.resource ? `<div><dt>${ui("الموارد")}</dt><dd>${escapeHtml(provider.resource)}</dd></div>` : ""}${provider.cost ? `<div><dt>${ui("الكلفة")}</dt><dd>${escapeHtml(provider.cost)}</dd></div>` : ""}</dl>
    ${provider.warning ? `<p class="warning">△ ${escapeHtml(provider.warning)}</p>` : ""}
    <div class="result-downloads"></div>
    <button class="choose ${selected ? "chosen" : ""}" data-action="select" data-provider="${escapeHtml(provider.id)}" ${provider.eligible ? "" : "disabled"}>${selected ? ui("✓ النتيجة المختارة") : ui("اختر هذه النتيجة")}</button>
  </article>`;
}

function renderSynthesisDecision(providers, state) {
  const provider = providers.find((item) => item.id === state.selected);
  if (!provider) {
    return `<section class="decision-empty"><div><span class="kicker">${ui("الخطوة 4")}</span><strong>${ui("اختر نتيجة لفتح توثيق القرار")}</strong></div></section>`;
  }
  const reasons = [ui("أفضل دقة للنص وبنية الجدول"), ui("أفضل توازن بين الجودة والموارد"), ui("أفضل زمن تنفيذ"), ui("الالتزام بالمعالجة المحلية"), ui("سبب آخر — موضح في الملاحظات")];
  return `<form class="synthesis-decision" id="selection-form">
    <div class="decision-summary"><span class="kicker">${ui("النتيجة المختارة")}</span><h2>${escapeHtml(provider.displayName)}</h2>
      <label>${ui("المخرج")} <select name="artifact" required>${provider.outputs.map(output => `<option value="${escapeHtml(output.artifactId)}" ${state.artifact === output.artifactId ? "selected" : ""}>${escapeHtml(output.port)}</option>`).join("")}</select></label>
      <button class="link-button" type="button" data-action="clear-selection">${ui("غيّر الاختيار")}</button></div>
    <div class="decision-fields">
      <label>${ui("سبب الاختيار")} <span>${ui("مطلوب")}</span><select id="selection-reason" name="reason" required><option value="">${ui("اختر السبب")}</option>${reasons.map(reason => `<option ${state.reason === reason ? "selected" : ""}>${reason}</option>`).join("")}</select></label>
      <label>${ui("ملاحظات القرار")} <span>${ui("اختياري")}</span><textarea id="selection-notes" name="notes" rows="3">${escapeHtml(state.notes)}</textarea></label>
    </div>
    <div class="decision-action"><button class="primary" type="submit" ${state.busy ? "disabled" : ""}>${ui("احفظ الاختيار")}</button>${state.experiment.selections.length ? `<a class="success-chip" href="/experiment-review?experiment=${encodeURIComponent(state.experiment.id)}">${ui("متابعة Workflow")}</a>` : ""}</div>
  </form>`;
}
