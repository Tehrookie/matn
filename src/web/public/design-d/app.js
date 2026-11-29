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
  blind: true,
  randomOrder: true,
  darkTheme: false,
  thmanyahFont: true,
};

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
  document.documentElement.dataset.variant = "D";
  document.querySelector("#app").innerHTML = renderSynthesis({
    providers, state, shell, displayProvider, renderAuditStrip, renderDisclosureBanner,
  });
  document.documentElement.dataset.theme = state.darkTheme ? "dark" : "light";
  document.documentElement.dataset.font = state.thmanyahFont ? "thmanyah" : "system";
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

function renderDisclosureBanner() {
  return `<section class="disclosure-banner"><div class="disclosure-icon">↗</div><div><strong>مرشح خارجي ينتظر موافقة لمرة واحدة</strong><p>12 ملفًا · 8.4 MB · Azure West Europe · كلفة قصوى 0.50 ر.س</p></div><button class="primary" data-action="approve">راجع خطة الإفصاح</button><button class="link-button" data-action="exclude-azure">استبعد المرشح</button></section>`;
}

function renderAuditStrip() {
  return `<section class="audit-strip"><span>✓</span><div><strong>وافقت على خطة الإفصاح ذات البصمة 41b…a90</strong><small>استعمال واحد · Azure West Europe · سُجلت كل المحاولات</small></div><button class="link-button" data-action="reset">إعادة النموذج</button></section>`;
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
  if (action === "toggle-blind") state.blind = !state.blind;
  if (action === "toggle-theme") state.darkTheme = !state.darkTheme;
  if (action === "toggle-font") state.thmanyahFont = !state.thmanyahFont;
  if (action === "toggle-random") state.randomOrder = !state.randomOrder;
  if (action === "reset") { state.approved = false; state.selected = null; state.continued = false; }
  if (action === "exclude-azure") state.focusedProvider = "paddle";
  render();
}

render();
