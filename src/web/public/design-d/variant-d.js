export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

export function renderSynthesis({ providers, state, shell, renderDisclosureBanner }) {
  const steps = ["إعداد التجربة", "موافقة الإرسال", "مقارنة المحركات", "توثيق الاختيار", "متابعة Workflow"];
  const cards = providers.map((provider) => renderSynthesisCard(provider, state)).join("");
  const topbarControls = `<div class="topbar-appearance-controls" aria-label="إعدادات الخط والثيم">
    <button class="topbar-appearance-toggle ${state.thmanyahFont ? "on" : ""}" data-action="toggle-font" aria-pressed="${state.thmanyahFont}" ${state.fontAvailable ? "" : "disabled"}><span>خط ثمانية</span><small>${state.thmanyahFont ? "مفعّل" : "خط النظام"}</small></button>
    <button class="topbar-appearance-toggle ${state.darkTheme ? "on" : ""}" data-action="toggle-theme" aria-pressed="${state.darkTheme}"><span>الوضع الداكن</span><small>${state.darkTheme ? "مفعّل" : "فاتح"}</small></button>
  </div>`;

  return shell(`
    <main class="page synthesis">
      <section class="page-heading synthesis-heading">
        <div><h1>قارن النتائج، اقرأ المستند، ثم وثّق قرارك</h1></div>
        <div class="heading-actions">
          ${state.experiment ? '<button class="secondary" data-action="manifest">Manifest ثابتة</button>' : '<button class="secondary" data-action="load">فتح تجربة محفوظة</button>'}
          <button class="primary" title="${state.canStart ? "بدء التجربة المحفوظة" : "اختر ملف PDF"}" data-action="${state.canStart ? "start" : "upload"}" ${state.busy ? "disabled" : ""}>تشغيل المتاح</button>
        </div>
      </section>
      <ol class="synthesis-steps">${steps.map((label, index) => {
        const done = index < state.stage && (index !== 1 || state.approved);
        return `<li class="${done ? "done" : index === state.stage ? "current" : ""}" ${index === state.stage ? 'aria-current="step"' : ""}><i>${done ? "✓" : index + 1}</i><span>${label}</span></li>`;
      }).join("")}</ol>
      ${state.message ? `<p class="run-status" role="status">${escapeHtml(state.message)}</p>` : ""}
      ${state.recent && !state.experiment ? `<a class="link-button recent" href="/?experiment=${encodeURIComponent(state.recent)}">فتح آخر تجربة</a>` : ""}
      <section class="evaluation-controls">
        <div><span class="kicker">خيارات التقييم</span>${state.caseOptions}</div>
        <div class="evaluation-toggles">
          <button class="evaluation-toggle ${state.blind ? "on" : ""}" data-action="toggle-blind" aria-pressed="${state.blind}"><i></i><span>إخفاء هوية المحركات<small>${state.blind ? "مفعّل" : "معطّل"}</small></span></button>
          <button class="evaluation-toggle ${state.randomOrder ? "on" : ""}" data-action="toggle-random" aria-pressed="${state.randomOrder}"><i></i><span>عشوائية الترتيب<small>${state.randomOrder ? "مفعّلة" : "معطّلة"}</small></span></button>
        </div>
      </section>
      ${renderDisclosureBanner()}
      ${cards ? `<section class="synthesis-grid" aria-label="مقارنة المحركات">${cards}</section>` : ""}
      ${cards ? renderSynthesisDecision(providers, state) : ""}
      <dialog id="experiment-details"><div id="details-content"></div><form method="dialog"><button class="secondary">إغلاق</button></form></dialog>
    </main>`, "التجارب", topbarControls);
}

function renderSynthesisCard(provider, state) {
  const awaiting = provider.state === "AwaitingApproval";
  const selected = state.selected === provider.id;

  return `<article class="synthesis-card ${awaiting ? "locked" : ""} ${selected ? "selected" : ""}" data-trial="${escapeHtml(provider.id)}">
    <header><div>${provider.location ? `<span class="provider-place">${escapeHtml(provider.location)}</span>` : ""}<h2>${escapeHtml(provider.displayName)}</h2>${provider.profile ? `<small>${escapeHtml(provider.profile)}</small>` : ""}</div><span class="status ${provider.state === "Succeeded" ? "green" : "amber"}">${escapeHtml(provider.status)}</span></header>
    <div class="invoice-snapshot ${awaiting ? "obscured" : ""}">
      <div class="invoice-title"><span>${escapeHtml(provider.fileName)}</span><strong>المحتوى الناتج</strong></div>
      <div class="invoice-content"></div>
      ${awaiting ? `<div class="snapshot-lock"><strong>بانتظار موافقة الإرسال</strong><button type="button" data-action="approve" data-provider="${escapeHtml(provider.id)}">راجع خطة الإفصاح</button></div>` : ""}
    </div>
    <div class="synthesis-metrics">${provider.quality.map(([name, value, progress]) => `<div><span>${escapeHtml(name)}<b>${escapeHtml(value)}</b></span>${progress === null ? "" : `<i><em style="width:${progress}%"></em></i>`}</div>`).join("")}</div>
    <dl class="facts">${provider.resource ? `<div><dt>الموارد</dt><dd>${escapeHtml(provider.resource)}</dd></div>` : ""}${provider.cost ? `<div><dt>الكلفة</dt><dd>${escapeHtml(provider.cost)}</dd></div>` : ""}</dl>
    ${provider.warning ? `<p class="warning">△ ${escapeHtml(provider.warning)}</p>` : ""}
    <div class="result-downloads"></div>
    <button class="choose ${selected ? "chosen" : ""}" data-action="select" data-provider="${escapeHtml(provider.id)}" ${provider.eligible ? "" : "disabled"}>${selected ? "✓ النتيجة المختارة" : "اختر هذه النتيجة"}</button>
  </article>`;
}

function renderSynthesisDecision(providers, state) {
  const provider = providers.find((item) => item.id === state.selected);
  if (!provider) {
    return `<section class="decision-empty"><div><span class="kicker">الخطوة 4</span><strong>اختر نتيجة لفتح توثيق القرار</strong></div></section>`;
  }
  const reasons = ["أفضل دقة للنص وبنية الجدول", "أفضل توازن بين الجودة والموارد", "أفضل زمن تنفيذ", "الالتزام بالمعالجة المحلية", "سبب آخر — موضح في الملاحظات"];
  return `<form class="synthesis-decision" id="selection-form">
    <div class="decision-summary"><span class="kicker">النتيجة المختارة</span><h2>${escapeHtml(provider.displayName)}</h2>
      <label>المخرج <select name="artifact" required>${provider.outputs.map(output => `<option value="${escapeHtml(output.artifactId)}" ${state.artifact === output.artifactId ? "selected" : ""}>${escapeHtml(output.port)}</option>`).join("")}</select></label>
      <button class="link-button" type="button" data-action="clear-selection">غيّر الاختيار</button></div>
    <div class="decision-fields">
      <label>سبب الاختيار <span>مطلوب</span><select id="selection-reason" name="reason" required><option value="">اختر السبب</option>${reasons.map(reason => `<option ${state.reason === reason ? "selected" : ""}>${reason}</option>`).join("")}</select></label>
      <label>ملاحظات القرار <span>اختياري</span><textarea id="selection-notes" name="notes" rows="3">${escapeHtml(state.notes)}</textarea></label>
    </div>
    <div class="decision-action"><button class="primary" type="submit" ${state.busy ? "disabled" : ""}>احفظ الاختيار</button>${state.experiment.selections.length ? `<a class="success-chip" href="/experiment-review?experiment=${encodeURIComponent(state.experiment.id)}">متابعة Workflow</a>` : ""}</div>
  </form>`;
}
