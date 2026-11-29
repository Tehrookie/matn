/** PROTOTYPE — synthesis of the user's preferred parts from variants A, B, and C. */

function renderSynthesis({
  providers,
  state,
  shell,
  displayProvider,
  renderAuditStrip,
  renderDisclosureBanner,
}) {
  const stage = state.continued ? 4 : state.selected ? 3 : state.approved ? 2 : 1;
  const steps = ["إعداد التجربة", "موافقة الإرسال", "مقارنة 3 محركات", "توثيق الاختيار", "متابعة Workflow"];
  const orderedProviders = state.randomOrder ? [providers[1], providers[2], providers[0]] : providers;
  const cards = orderedProviders.map((provider, index) => renderSynthesisCard(displayProvider(provider), state, index)).join("");
  const topbarControls = `<div class="topbar-appearance-controls" aria-label="إعدادات الخط والثيم">
    <button class="topbar-appearance-toggle ${state.thmanyahFont ? "on" : ""}" data-action="toggle-font" aria-pressed="${state.thmanyahFont}"><span>خط ثمانية</span><small>${state.thmanyahFont ? "مفعّل" : "خط النظام"}</small></button>
    <button class="topbar-appearance-toggle ${state.darkTheme ? "on" : ""}" data-action="toggle-theme" aria-pressed="${state.darkTheme}"><span>الوضع الداكن</span><small>${state.darkTheme ? "مفعّل" : "فاتح"}</small></button>
  </div>`;

  return shell(`
    <main class="page synthesis">
      <section class="page-heading synthesis-heading">
        <div><span class="kicker">معاينة التصميم · بيانات فاتورة توضيحية</span><h1>قارن النتائج، اقرأ الفاتورة، ثم وثّق قرارك</h1><p>ثلاثة محركات في شاشة واحدة، مع خطوات واضحة وموافقة خارجية منفصلة عن اختيار النتيجة.</p></div>
        <div class="heading-actions"><button class="secondary">Manifest ثابتة</button><button class="primary">تشغيل المتاح</button></div>
      </section>
      <ol class="synthesis-steps">${steps.map((label, index) => `<li class="${index < stage ? "done" : index === stage ? "current" : ""}"><i>${index < stage ? "✓" : index + 1}</i><span>${label}</span></li>`).join("")}</ol>
      <section class="evaluation-controls">
        <div><span class="kicker">خيارات التقييم</span><strong>تؤثر في طريقة عرض المحركات أثناء المقارنة</strong></div>
        <div class="evaluation-toggles">
          <button class="evaluation-toggle ${state.blind ? "on" : ""}" data-action="toggle-blind" aria-pressed="${state.blind}"><i></i><span>إخفاء هوية المحركات<small>${state.blind ? "مفعّل" : "معطّل"}</small></span></button>
          <button class="evaluation-toggle ${state.randomOrder ? "on" : ""}" data-action="toggle-random" aria-pressed="${state.randomOrder}"><i></i><span>عشوائية الترتيب<small>${state.randomOrder ? "مفعّلة" : "معطّلة"}</small></span></button>
        </div>
      </section>
      ${state.approved ? renderAuditStrip() : renderDisclosureBanner("horizontal")}
      <section class="synthesis-grid" aria-label="مقارنة متزامنة بين ثلاثة محركات">${cards}</section>
      ${renderSynthesisDecision(providers, state)}
    </main>`, "التجارب", topbarControls);
}

function renderSynthesisCard(provider, state, index) {
  const awaiting = provider.state === "awaiting-approval";
  const selected = state.selected === provider.id;

  const displayName = state.blind ? `المحرك ${String.fromCharCode(65 + index)}` : provider.name;
  const displayProfile = state.blind ? "الهوية مخفية أثناء التقييم" : provider.profile;
  const displayPlace = state.blind ? "مرشح معمّى" : provider.location;
  return `<article class="synthesis-card ${awaiting ? "locked" : ""} ${selected ? "selected" : ""}">
    <header><div><span class="provider-place">${displayPlace}</span><h2>${displayName}</h2><small>${displayProfile}</small></div><span class="status ${awaiting ? "amber" : "green"}">${awaiting ? "بانتظار الموافقة" : "مكتمل"}</span></header>
    <div class="invoice-snapshot ${awaiting ? "obscured" : ""}">
      <div class="invoice-title"><span>فاتورة INV-008</span><strong>${provider.sample[0]}</strong></div>
      <div class="invoice-table"><b>البيان</b><b>الكمية</b><b>السعر</b><span>خدمة أرشفة</span><span>4</span><span>310.00</span><span>المجموع</span><span></span><strong>1,240.00</strong></div>
      <p>${provider.sample[2]}</p>
      ${awaiting ? `<div class="snapshot-lock"><strong>القراءة الخارجية محجوبة</strong><button data-action="approve">راجع ووافق</button></div>` : ""}
    </div>
    <div class="synthesis-metrics">${provider.quality.slice(0, 2).map(([name, value, width]) => `<div><span>${name}<b>${value}</b></span><i><em style="width:${width}%"></em></i></div>`).join("")}</div>
    <dl class="facts"><div><dt>الموارد</dt><dd>${provider.resource}</dd></div><div><dt>الكلفة</dt><dd>${provider.cost}</dd></div></dl>
    <p class="warning">△ ${provider.warning}</p>
    <button class="choose ${selected ? "chosen" : ""}" data-action="select" data-provider="${provider.id}" ${awaiting ? "disabled" : ""}>${selected ? "✓ النتيجة المختارة" : "اختر هذه النتيجة"}</button>
  </article>`;
}

function renderSynthesisDecision(providers, state) {
  const provider = providers.find((item) => item.id === state.selected);
  if (!provider) {
    return `<section class="decision-empty"><div><span class="kicker">الخطوة 4</span><strong>اختر نتيجة لفتح توثيق القرار</strong><small>لن يغيّر الاختيار Provider الافتراضي أو يرقّيه تلقائيًا.</small></div></section>`;
  }

  return `<section class="synthesis-decision">
    <div class="decision-summary"><span class="kicker">النتيجة المختارة</span><h2>${provider.name}</h2><p>${provider.profile}</p><button class="link-button" data-action="clear-selection">غيّر الاختيار</button></div>
    <div class="decision-fields">
      <label>سبب الاختيار <span>مطلوب</span><select id="selection-reason" required><option>أفضل دقة للنص وبنية الجدول</option><option>أفضل توازن بين الجودة والموارد</option><option>أفضل زمن تنفيذ</option><option>الالتزام بالمعالجة المحلية</option><option>سبب آخر — موضح في الملاحظات</option></select></label>
      <label>ملاحظات القرار <span>اختياري</span><textarea id="selection-notes" rows="3" placeholder="أضف سياقًا يفيدك لاحقًا: حالة استثنائية، ملاحظة جودة، أو سبب تفضيل شخصي…"></textarea></label>
    </div>
    <div class="decision-action"><small>سيُحفظ السبب والملاحظات مع Result Selection.</small><button class="primary" data-action="continue">احفظ ومرّر إلى RAG ←</button>${state.continued ? `<span class="success-chip">✓ تم الحفظ والتمرير</span>` : ""}</div>
  </section>`;
}
