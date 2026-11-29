/*
 * PROTOTYPE — throwaway UI, not production code.
 * Four variants of the experiment review flow, switchable via ?variant=,
 * on the new /prototypes/experiment_review_ui route.
 */

const variants = {
  A: { name: "لوحة القرار", render: renderCockpit },
  B: { name: "مكتب الأدلة", render: renderEvidenceDesk },
  C: { name: "المسار الموجّه", render: renderGuidedFlow },
  D: { name: "النسخة المركبة", render: renderSynthesis },
};

variants.D.render = () => renderSynthesis({ providers, state, shell, displayProvider, renderAuditStrip, renderDisclosureBanner });
const providers = [
  {
    id: "paddle",
    name: "PaddleOCR",
    profile: "Arabic Balanced · r17",
    location: "محلي",
    state: "completed",
    recommendation: "أفضل توازن",
    quality: [
      ["دقة النص العربي", "93.8%", 94],
      ["بنية الجدول", "91%", 91],
      ["تغطية الحالات", "12 / 12", 100],
    ],
    resource: "02:48 · 2.8 GB RAM · CPU 86%",
    cost: "0 ر.س",
    warning: "أخطأ في محاذاة خلية ضريبة واحدة.",
    sample: ["فاتورة ضريبية", "الإجمالي قبل الضريبة 1,240.00 ر.س", "ضريبة القيمة المضافة 186.00 ر.س"],
  },
  {
    id: "tesseract",
    name: "Tesseract",
    profile: "Arabic Fast · r09",
    location: "محلي",
    state: "completed",
    recommendation: "الأسرع",
    quality: [
      ["دقة النص العربي", "87.1%", 87],
      ["بنية الجدول", "74%", 74],
      ["تغطية الحالات", "12 / 12", 100],
    ],
    resource: "01:06 · 1.2 GB RAM · CPU 71%",
    cost: "0 ر.س",
    warning: "دمج عمودَي الكمية والسعر في صفّين.",
    sample: ["فاتورة ضريبيه", "الاجمالي قبل الضريبة 1,240.00 ر.س", "ضريبة القيمة المضافه 186.00 ر.س"],
  },
  {
    id: "azure",
    name: "Azure Document Intelligence",
    profile: "Layout Challenger · 2024-11-30",
    location: "خارجي · West Europe",
    state: "awaiting-approval",
    recommendation: "Challenger خارجي",
    quality: [
      ["دقة النص العربي", "—", 0],
      ["بنية الجدول", "—", 0],
      ["تغطية الحالات", "0 / 12", 0],
    ],
    resource: "متوقع 00:42 · إرسال 8.4 MB",
    cost: "متوقع 0.41 ر.س",
    warning: "يتطلب إفصاحًا خارجيًا لمرة واحدة في Strict Mode.",
    sample: ["النتيجة غير متاحة", "تنتظر موافقة المالك على خطة الإفصاح", "لن يبدأ الإرسال قبل الموافقة"],
  },
];

const state = {
  approved: false,
  selected: null,
  continued: false,
  focusedProvider: "paddle",
  pairLeft: "paddle",
  pairRight: "tesseract",
  blind: true,
  randomOrder: true,
  darkTheme: false,
  thmanyahFont: true,
};

function currentVariant() {
  const requested = new URLSearchParams(location.search).get("variant")?.toUpperCase();
  return variants[requested] ? requested : "D";
}

function displayProvider(provider) {
  if (provider.id !== "azure" || !state.approved) return provider;
  return {
    ...provider,
    state: "completed",
    quality: [
      ["دقة النص العربي", "95.2%", 95],
      ["بنية الجدول", "96%", 96],
      ["تغطية الحالات", "12 / 12", 100],
    ],
    resource: "00:39 · 8.4 MB أُرسل · CPU محلي 4%",
    warning: "الإرسال الخارجي مدقّق؛ النتيجة لا تغيّر الافتراضيات تلقائيًا.",
    sample: ["فاتورة ضريبية", "الإجمالي قبل الضريبة 1,240.00 ر.س", "ضريبة القيمة المضافة 186.00 ر.س"],
  };
}

function render() {
  const key = currentVariant();
  document.documentElement.dataset.variant = key;
  document.querySelector("#app").innerHTML = variants[key].render();
  document.documentElement.dataset.theme = state.darkTheme ? "dark" : "light";
  document.documentElement.dataset.font = state.thmanyahFont ? "thmanyah" : "system";
  document.body.insertAdjacentHTML("beforeend", renderSwitcher(key));
  bindInteractions();
}

function shell(content, active = "التجارب", topbarControls = "") {
  return `
    <div class="app-shell">
      <aside class="rail" aria-label="التنقل الرئيسي">
        <a class="brand" href="#" aria-label="مساحة العمل">م</a>
        ${["الرئيسية", "المعالجة", "التجارب", "الـArtifacts", "الإعدادات"]
          .map((item, index) => `<button class="rail-item ${item === active ? "active" : ""}" title="${item}"><span>${["⌂", "↻", "◫", "◇", "⚙"][index]}</span><small>${item}</small></button>`)
          .join("")}
      </aside>
      <div class="workspace">
        <header class="topbar">
          <div><span class="eyebrow">تجربة OCR · EXP-024</span><strong>فواتير عربية — مقارنة الإصدار 3</strong></div>
          <div class="top-actions"><span class="mode"><i></i> Strict Mode</span>${topbarControls}<button class="icon-button" aria-label="الإشعارات">◌</button><span class="avatar">ر</span></div>
        </header>
        ${content}
      </div>
    </div>`;
}

function renderCockpit() {
  const cards = providers.map((provider) => renderProviderCard(displayProvider(provider))).join("");
  return shell(`
    <main class="page cockpit">
      <section class="page-heading">
        <div><span class="kicker">بانتظار قرار المالك</span><h1>اختر النتيجة التي ستكمل سير العمل</h1><p>المقاييس مستقلة؛ لا توجد درجة كلية مخفية، والاختيار لا يغيّر Provider الافتراضي.</p></div>
        <div class="heading-actions"><button class="secondary" data-action="inspect-manifest">Manifest ثابتة</button><button class="primary" data-action="run-all">تشغيل المتاح</button></div>
      </section>
      ${state.approved ? renderAuditStrip() : renderDisclosureBanner("horizontal")}
      <section class="provider-grid" aria-label="نتائج Providers جنبًا إلى جنب">${cards}</section>
      ${renderDecisionFooter("cockpit")}
    </main>`);
}

function renderProviderCard(provider) {
  const awaiting = provider.state === "awaiting-approval";
  const selected = state.selected === provider.id;
  return `<article class="provider-card ${awaiting ? "locked" : ""} ${selected ? "selected" : ""}" data-provider="${provider.id}">
    <header><div><span class="provider-place">${provider.location}</span><h2>${provider.name}</h2><small>${provider.profile}</small></div><span class="status ${awaiting ? "amber" : "green"}">${awaiting ? "يحتاج موافقة" : "مكتمل"}</span></header>
    <div class="preview ${awaiting ? "obscured" : ""}">
      <span class="page-chip">صفحة 1 / 2</span>
      <h3>${provider.sample[0]}</h3><p>${provider.sample[1]}</p><p>${provider.sample[2]}</p>
      ${awaiting ? `<div class="preview-lock"><span>↗</span><strong>إرسال خارجي محجوب</strong><button data-action="approve">راجع ووافق</button></div>` : ""}
    </div>
    <div class="metrics">${provider.quality.map(([name, value, width]) => `<div class="metric"><span>${name}<b>${value}</b></span><i><em style="width:${width}%"></em></i></div>`).join("")}</div>
    <dl class="facts"><div><dt>الموارد</dt><dd>${provider.resource}</dd></div><div><dt>الكلفة</dt><dd>${provider.cost}</dd></div></dl>
    <p class="warning">△ ${provider.warning}</p>
    <button class="choose ${selected ? "chosen" : ""}" data-action="select" data-provider="${provider.id}" ${awaiting ? "disabled" : ""}>${selected ? "✓ النتيجة المختارة" : "اختر هذه النتيجة"}</button>
  </article>`;
}

function renderEvidenceDesk() {
  const focused = displayProvider(providers.find((item) => item.id === state.focusedProvider));
  const other = displayProvider(providers.find((item) => item.id !== focused.id && item.state === "completed"));
  const providerList = providers.map((item) => {
    const shown = displayProvider(item);
    return `<button class="provider-row ${shown.id === focused.id ? "active" : ""}" data-action="focus" data-provider="${shown.id}">
      <span class="provider-dot ${shown.state}"></span><span><strong>${shown.name}</strong><small>${shown.location}</small></span><b>${shown.quality[0][1]}</b>
    </button>`;
  }).join("");
  return shell(`
    <main class="desk">
      <aside class="experiment-list">
        <div class="list-title"><span class="kicker">مراجعة الأدلة</span><h1>المرشحون</h1><p>12 حالة · تكراران · تعمية مفعّلة</p></div>
        <div class="progress-line"><i style="width:${state.approved ? 100 : 67}%"></i></div>
        ${providerList}
        ${!state.approved ? `<button class="approval-tile" data-action="approve"><span>قفل الإفصاح</span><strong>Azure ينتظر موافقتك</strong><small>8.4 MB · West Europe · مرة واحدة</small></button>` : `<div class="approved-tile">✓ اكتملت خطة الإفصاح وسُجلت</div>`}
      </aside>
      <section class="evidence-canvas">
        <header class="canvas-toolbar"><div><span>الحالة INV-008 · صفحة 1</span><strong>${focused.name} أمام ${other.name}</strong></div><div class="segmented"><button class="active">الناتج</button><button>الاختلافات</button><button>الخام</button></div></header>
        <div class="document-compare">
          ${renderDocumentPane(focused, "المرشح الحالي")}
          ${renderDocumentPane(other, "مرجع المقارنة")}
        </div>
        <div class="pairwise-bar"><div><span>الحكم الزوجي</span><strong>أي نتيجة تحافظ على النص وبنية الجدول أفضل؟</strong></div><div><button data-action="select" data-provider="${focused.id}">${focused.name}</button><button class="tie">تعادل / غير واضح</button><button data-action="select" data-provider="${other.id}">${other.name}</button></div></div>
      </section>
      <aside class="inspector">
        <span class="kicker">سجل الدليل</span><h2>${focused.name}</h2><p class="muted">${focused.profile}</p>
        <div class="inspector-section"><h3>بوابات الأهلية</h3>${["Schema مطابق", "النسب محفوظة", "سلامة PDF", "تغطية دنيا"].map((x) => `<p class="check">✓ ${x}</p>`).join("")}</div>
        <div class="inspector-section"><h3>المقاييس</h3>${focused.quality.map(([name, value]) => `<div class="stat"><span>${name}</span><strong>${value}</strong></div>`).join("")}</div>
        <div class="inspector-section"><h3>الموارد والتحذير</h3><p>${focused.resource}</p><p class="warning">△ ${focused.warning}</p></div>
        <button class="choose ${state.selected === focused.id ? "chosen" : ""}" data-action="select" data-provider="${focused.id}" ${focused.state === "awaiting-approval" ? "disabled" : ""}>${state.selected === focused.id ? "✓ النتيجة المختارة" : "اعتمد هذه النتيجة"}</button>
        ${renderContinueCompact()}
      </aside>
    </main>`);
}

function renderDocumentPane(provider, label) {
  const awaiting = provider.state === "awaiting-approval";
  return `<article class="document-pane ${awaiting ? "locked" : ""}"><header><span>${label}</span><strong>${provider.name}</strong></header><div class="paper"><span class="invoice-mark">فاتورة</span><h3>${provider.sample[0]}</h3><p>شركة المدار للتوريدات</p><div class="paper-table"><b>البيان</b><b>الكمية</b><b>السعر</b><span>خدمة أرشفة</span><span>4</span><span>310.00</span><span>المجموع</span><span></span><span>1,240.00</span></div><p>${provider.sample[2]}</p>${awaiting ? `<div class="paper-lock"><strong>النتيجة محجوبة</strong><small>تحتاج خطة الإفصاح موافقة المالك</small></div>` : ""}</div></article>`;
}

function renderGuidedFlow() {
  const stage = state.continued ? 4 : state.selected ? 3 : state.approved ? 2 : 1;
  const steps = ["راجع الخطة", "وافق على الخارجي", "قارن الأدلة", "اختر النتيجة", "تابع Workflow"];
  return shell(`
    <main class="guided">
      <header class="guided-heading"><div><span class="kicker">قرار واحد في كل مرة</span><h1>مراجعة تجربة الفواتير العربية</h1><p>سير موجّه يبقي التفاصيل خلف كل خطوة ولا يسمح بتجاوز الموافقة الأمنية.</p></div><span class="completion">${stage}/4</span></header>
      <ol class="stepper">${steps.map((label, index) => `<li class="${index < stage ? "done" : index === stage ? "current" : ""}"><i>${index < stage ? "✓" : index + 1}</i><span>${label}</span></li>`).join("")}</ol>
      <section class="guided-stage">
        ${!state.approved ? renderGuidedApproval() : !state.selected ? renderGuidedComparison() : renderGuidedSelection()}
      </section>
      <aside class="guided-summary">
        <h2>ملخص ثابت</h2><dl><div><dt>Experiment Manifest</dt><dd>sha256: 7c4…9e2</dd></div><div><dt>البروتوكول</dt><dd>Balanced · 12GB WSL</dd></div><div><dt>الترتيب</dt><dd>${state.randomOrder ? "عشوائي" : "ثابت"}</dd></div><div><dt>هوية المرشحين</dt><dd>${state.blind ? "معمّاة" : "ظاهرة"}</dd></div></dl><button class="link-button" data-action="toggle-blind">${state.blind ? "إظهار" : "إخفاء"} هوية المرشحين</button></aside>
    </main>`);
}

function renderGuidedApproval() {
  return `<div class="approval-step"><div class="step-copy"><span class="kicker">Strict Mode · إجراء المالك</span><h2>هل تسمح بهذه الإرسالية إلى Azure؟</h2><p>هذه الموافقة مرتبطة بخطة إفصاح ذات بصمة، وتسمح بإعادات تقنية محدودة للحمولة نفسها فقط.</p><div class="disclosure-facts"><div><span>ما سيُرسل</span><strong>12 فاتورة · 8.4 MB</strong><small>النص والصور، بلا اسم ملف محلي</small></div><div><span>الوجهة والغرض</span><strong>West Europe · OCR/Layout</strong><small>Azure DI · 2024-11-30</small></div><div><span>الكلفة القصوى</span><strong>0.50 ر.س</strong><small>Nonce ينتهي خلال 09:42</small></div></div><label class="confirmation"><input id="approval-check" type="checkbox" /> فهمت أن البيانات ستغادر الجهاز لهذه التجربة فقط.</label><div class="button-row"><button class="primary" data-action="approve" data-require-check="true">وافق وشغّل Challenger</button><button class="secondary">استبعد الخارجي</button></div></div><div class="shield-visual"><div>↗</div><strong>External disclosure</strong><span>قرار أمني بشري لا يستطيع Agent أو Channel اعتماده.</span></div></div>`;
}

function renderGuidedComparison() {
  return `<div class="comparison-step"><header><div><span class="kicker">النتائج الثلاث مكتملة</span><h2>اختر وفق هدفك، لا وفق درجة واحدة</h2></div><div class="goal-chips"><button class="active">أفضل جودة</button><button>أقل موارد</button><button>محلي فقط</button></div></header><div class="ranked-list">${providers.map((item, index) => { const p = displayProvider(item); return `<article><span class="rank">${index + 1}</span><div class="rank-name"><strong>${state.blind ? `مرشح ${String.fromCharCode(65 + index)}` : p.name}</strong><small>${p.recommendation}</small></div><div class="rank-stat"><span>نص عربي</span><b>${p.quality[0][1]}</b></div><div class="rank-stat"><span>جداول</span><b>${p.quality[1][1]}</b></div><div class="rank-stat"><span>موارد</span><b>${p.id === "azure" ? "خارجي" : p.id === "paddle" ? "2.8 GB" : "1.2 GB"}</b></div><button data-action="select" data-provider="${p.id}">اختيار</button></article>`; }).join("")}</div><p class="decision-note">لا يُرقّي الاختيار Provider ولا يغير Owner Default. هو Result Selection لهذا الغرض فقط.</p></div>`;
}

function renderGuidedSelection() {
  const provider = displayProvider(providers.find((item) => item.id === state.selected));
  return `<div class="selection-step"><div class="success-mark">✓</div><span class="kicker">Result Selection محفوظة</span><h2>اخترت ${provider.name}</h2><p>ستمر النتيجة المعتمدة فقط إلى خطوة <strong>بناء فهرس RAG</strong>، مع الاحتفاظ بنتائج المرشحين الأخرى وأدلتها داخل Experiment.</p><div class="selection-receipt"><span>الاختيار</span><strong>${provider.profile}</strong><span>السبب المطلوب</span><select><option>أفضل دقة للنص والبنية</option><option>أفضل توازن جودة/موارد</option><option>سياسة محلي فقط</option></select><span>الأثر</span><strong>Workflow Run WR-882 · الخطوة 4</strong></div><div class="button-row"><button class="primary" data-action="continue">مرّر النتيجة وتابع</button><button class="secondary" data-action="clear-selection">غيّر الاختيار</button></div>${state.continued ? `<div class="toast-inline">✓ تم تمرير Artifact المعتمد إلى الخطوة التالية — من دون تغيير الافتراضيات.</div>` : ""}</div>`;
}

function renderDisclosureBanner() {
  return `<section class="disclosure-banner"><div class="disclosure-icon">↗</div><div><strong>مرشح خارجي ينتظر موافقة لمرة واحدة</strong><p>12 ملفًا · 8.4 MB · Azure West Europe · كلفة قصوى 0.50 ر.س</p></div><button class="primary" data-action="approve">راجع خطة الإفصاح</button><button class="link-button" data-action="exclude-azure">استبعد المرشح</button></section>`;
}

function renderAuditStrip() {
  return `<section class="audit-strip"><span>✓</span><div><strong>وافقت على خطة الإفصاح ذات البصمة 41b…a90</strong><small>استعمال واحد · Azure West Europe · سُجلت كل المحاولات</small></div><button class="link-button" data-action="reset">إعادة النموذج</button></section>`;
}

function renderDecisionFooter() {
  const selected = providers.find((item) => item.id === state.selected);
  return `<section class="decision-footer"><div><span class="kicker">قرار النتيجة</span><strong>${selected ? `${selected.name} مختار لهذه الخطوة` : "لم تختر نتيجة بعد"}</strong><small>${selected ? "الاختيار ثابت وقابل للتتبع، ولا يغير Default." : "اختر نتيجة مؤهلة كي تتابع Workflow."}</small></div><button class="primary" data-action="continue" ${selected ? "" : "disabled"}>مرّر إلى بناء فهرس RAG ←</button>${state.continued ? `<span class="success-chip">✓ تم التمرير</span>` : ""}</section>`;
}

function renderContinueCompact() {
  if (!state.selected) return `<p class="compact-hint">اختر نتيجة لفتح الخطوة التالية.</p>`;
  return `<button class="primary compact-continue" data-action="continue">تابع إلى RAG ←</button>${state.continued ? `<p class="check">✓ تم تمرير النتيجة المعتمدة</p>` : ""}`;
}

function renderSwitcher(current) {
  document.querySelector(".prototype-switcher")?.remove();
  return `<nav class="prototype-switcher" aria-label="تبديل نماذج Prototype"><button data-switch="prev" aria-label="النموذج السابق">→</button><span><small>PROTOTYPE</small><strong>${current} — ${variants[current].name}</strong></span><button data-switch="next" aria-label="النموذج التالي">←</button></nav>`;
}

function bindInteractions() {
  const routes = {
    "الرئيسية": "/", "المعالجة": "/workspace#processing",
    "التجارب": "/experiment-review", "الـArtifacts": "/workspace#artifacts",
    "الإعدادات": "/workspace#settings",
  };
  for (const button of document.querySelectorAll(".rail-item")) {
    button.addEventListener("click", () => location.assign(routes[button.title]));
  }
  document.querySelector(".synthesis-heading .primary")?.addEventListener("click", () => {
    location.assign("/workspace#processing");
  });
  document.querySelectorAll("[data-switch]").forEach((button) => button.addEventListener("click", () => cycleVariant(button.dataset.switch === "next" ? 1 : -1)));
  document.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", () => act(button)));
}

function act(button) {
  const action = button.dataset.action;
  if (action === "approve") {
    if (button.dataset.requireCheck && !document.querySelector("#approval-check")?.checked) {
      button.closest(".approval-step")?.classList.add("needs-confirmation");
      return;
    }
    state.approved = true;
  }
  if (action === "select" && !button.disabled) state.selected = button.dataset.provider;
  if (action === "clear-selection") { state.selected = null; state.continued = false; }
  if (action === "continue" && state.selected) state.continued = true;
  if (action === "focus") state.focusedProvider = button.dataset.provider;
  if (action === "toggle-blind") state.blind = !state.blind;
  if (action === "toggle-theme") state.darkTheme = !state.darkTheme;
  if (action === "toggle-font") state.thmanyahFont = !state.thmanyahFont;
  if (action === "toggle-random") state.randomOrder = !state.randomOrder;
  if (action === "reset") { state.approved = false; state.selected = null; state.continued = false; }
  if (action === "exclude-azure") state.focusedProvider = "paddle";
  render();
}

function cycleVariant(direction) {
  const keys = Object.keys(variants);
  const next = keys[(keys.indexOf(currentVariant()) + direction + keys.length) % keys.length];
  const url = new URL(location.href);
  url.searchParams.set("variant", next);
  history.replaceState({}, "", url);
  render();
}

addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  if (event.target.matches("input, textarea, select, [contenteditable]")) return;
  cycleVariant(event.key === "ArrowLeft" ? 1 : -1);
});

render();
