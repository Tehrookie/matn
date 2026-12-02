import { ui } from "./locale.js";
import { ensureSession, reviewRequest } from "./experiment-client.js";

const byId = id => document.getElementById(id);
const collection = byId("rag-collection");
const questionForm = byId("rag-question-form");
const provider = questionForm.elements.provider;
const model = questionForm.elements.model;
const question = questionForm.elements.question;
const ask = questionForm.querySelector('button[type="submit"]');
const status = byId("rag-status");
const answerStatus = byId("rag-answer-status");
const answer = byId("rag-answer");
const preview = byId("rag-preview");
const approve = byId("rag-approve");
const tokenWrap = byId("rag-token-wrap");
const token = byId("rag-token");
const issue = byId("rag-issue");
const revoke = byId("rag-revoke");
const connectionStatus = byId("rag-connection-status");
let providers = [];
let selectedPreview;
let viewVersion = 0;

const messages = {
  index_not_current: ui("فهرس المجموعة يحتاج تحديثًا قبل البحث."),
  invalid_model: ui("أدخل معرّف الموديل كما يظهر عند المزوّد."),
  question_preview_expired: ui("انتهت معاينة المقاطع. اعرض المقاطع مرة ثانية."),
  question_sources_changed: ui("تغيّرت مصادر السؤال. اعرض المقاطع مرة ثانية."),
  model_provider_not_configured: ui("المزوّد يحتاج إعدادًا على أوراكل."),
  model_credential_rejected: ui("مزوّد الإجابة رفض المفتاح."),
  model_credit_required: ui("المزوّد يطلب رصيدًا لإكمال الطلب."),
  model_rate_limited: ui("تجاوزت حد طلبات المزوّد. جرّب لاحقًا."),
  model_unavailable: ui("تعذر الاتصال بمزوّد الإجابة."),
  model_not_found: ui("الموديل غير متاح عند المزوّد."),
  model_response_invalid: ui("المزوّد رجّع نتيجة بصيغة غير مدعومة."),
};
function message(error) {
  return Object.hasOwn(messages, error.code) ? messages[error.code] : ui("تعذرت العملية. حاول مرة ثانية.");
}

byId("rag-api-url").textContent = new URL("/api/rag/search", location.origin).href;
byId("rag-mcp-url").textContent = new URL("/api/rag/mcp", location.origin).href;

function invalidatePreview() {
  viewVersion++;
  selectedPreview = undefined;
  preview.hidden = true;
  answer.hidden = true;
  answerStatus.textContent = "";
}

function renderSources(sources) {
  const list = byId("rag-sources");
  list.replaceChildren(...sources.map(source => {
    const item = document.createElement("li");
    const title = document.createElement(source.url ? "a" : "strong");
    title.textContent = source.title;
    if (source.url) title.href = source.url;
    const excerpt = document.createElement("p");
    excerpt.textContent = source.text;
    item.append(title, excerpt);
    return item;
  }));
}

function connectionPath(id) {
  return `rag/connection?collectionId=${encodeURIComponent(id)}`;
}

function showConnection(active) {
  connectionStatus.textContent = active ? ui("رمز الربط فعال لهذه المجموعة.") : ui("ما فيه رمز ربط لهذه المجموعة.");
  issue.textContent = active ? ui("استبدل رمز الربط") : ui("أنشئ رمز ربط");
  revoke.hidden = !active;
}

async function refreshConnection() {
  const id = collection.value;
  issue.disabled = true;
  revoke.hidden = true;
  tokenWrap.hidden = true;
  token.value = "";
  connectionStatus.textContent = "";
  if (!id) return;
  try {
    const state = await reviewRequest(connectionPath(id));
    if (id !== collection.value) return;
    showConnection(state.active);
    issue.disabled = false;
  } catch (error) {
    if (id === collection.value) connectionStatus.textContent = message(error);
  }
}

collection.addEventListener("change", () => {
  invalidatePreview();
  ask.disabled = !collection.value || !provider.value;
  void refreshConnection();
});
provider.addEventListener("change", () => {
  invalidatePreview();
  model.value = providers.find(entry => entry.id === provider.value)?.defaultModel ?? "";
  ask.disabled = !collection.value || !provider.value;
});
model.addEventListener("input", invalidatePreview);
question.addEventListener("input", invalidatePreview);

async function loadRag() {
  const previousCollection = collection.value;
  const previousProvider = provider.value;
  status.textContent = ui("جارٍ تحميل المجموعات…");
  ask.disabled = true;
  try {
    await ensureSession();
    const [groups, config] = await Promise.all([reviewRequest("collections"), reviewRequest("rag/providers")]);
    providers = config.providers;
    collection.replaceChildren(new Option(ui("اختر مجموعة"), ""),
      ...groups.collections.map(group => new Option(group.name, group.id)));
    collection.value = groups.collections.some(group => group.id === previousCollection) ? previousCollection
      : groups.collections.length === 1 ? groups.collections[0].id : "";
    provider.replaceChildren(new Option(ui("اختر المزوّد"), ""),
      ...providers.map(entry => new Option(entry.cloud ? entry.name + ui(" · سحابي") : entry.name + ui(" · محلي"), entry.id)));
    provider.value = providers.some(entry => entry.id === previousProvider) ? previousProvider
      : providers.length === 1 ? providers[0].id : "";
    if (provider.value !== previousProvider) {
      model.value = providers.find(entry => entry.id === provider.value)?.defaultModel ?? "";
    }
    status.textContent = !groups.collections.length ? ui("أضف نتيجة إلى مجموعة بحث من صفحة المعالجة.")
      : !providers.length ? ui("خيارات الربط جاهزة. الأسئلة داخل متن تحتاج تهيئة مزوّد API.") : "";
    if (collection.value !== previousCollection) invalidatePreview();
    ask.disabled = !collection.value || !provider.value;
    await refreshConnection();
  } catch (error) {
    status.textContent = message(error);
  }
}
function activateRag() {
  if (["#rag", "#connections"].includes(location.hash)) void loadRag();
}
window.addEventListener("hashchange", activateRag);
activateRag();

function post(path, body) {
  return reviewRequest(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

questionForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (ask.disabled) return;
  invalidatePreview();
  const version = viewVersion;
  ask.disabled = true;
  answerStatus.textContent = ui("جارٍ البحث في المجموعة…");
  try {
    await ensureSession();
    const result = await post("rag/prepare", {
      collectionId: collection.value, provider: provider.value, model: model.value, question: question.value,
    });
    if (version !== viewVersion) return;
    if (!result.previewId) {
      answer.textContent = result.answer;
      answer.hidden = false;
    } else {
      selectedPreview = result;
      byId("rag-destination").textContent = `${result.provider} · ${result.model} · ${result.destination}`;
      approve.textContent = result.cloud ? ui("وافق على إرسال السؤال والمقاطع إلى OpenRouter") : ui("أرسل إلى الموديل المحلي");
      renderSources(result.sources);
      preview.hidden = false;
    }
    answerStatus.textContent = "";
  } catch (error) {
    if (version === viewVersion) answerStatus.textContent = message(error);
  } finally {
    ask.disabled = !collection.value || !provider.value;
  }
});

approve.addEventListener("click", async () => {
  if (!selectedPreview) return;
  const { previewId } = selectedPreview;
  const version = viewVersion;
  selectedPreview = undefined;
  approve.disabled = true;
  answerStatus.textContent = ui("جارٍ توليد الإجابة…");
  try {
    await ensureSession();
    const result = await post("rag/answer", { previewId, confirmed: true });
    if (version !== viewVersion) return;
    answer.textContent = result.answer;
    answer.hidden = false;
    answerStatus.textContent = "";
  } catch (error) {
    if (version === viewVersion) answerStatus.textContent = message(error);
  } finally {
    approve.disabled = false;
    if (!selectedPreview) approve.hidden = true;
  }
});
questionForm.addEventListener("submit", () => { approve.hidden = false; });

async function changeConnection(method) {
  const id = collection.value;
  if (!id || issue.disabled) return;
  issue.disabled = true;
  revoke.disabled = true;
  tokenWrap.hidden = true;
  token.value = "";
  try {
    await ensureSession();
    const result = await reviewRequest(connectionPath(id), { method });
    if (id !== collection.value) return;
    showConnection(method === "POST");
    if (result.token) {
      token.value = result.token;
      tokenWrap.hidden = false;
    }
  } catch (error) {
    if (id === collection.value) connectionStatus.textContent = message(error);
  } finally {
    revoke.disabled = false;
    if (id === collection.value) issue.disabled = false;
  }
}
issue.addEventListener("click", () => { void changeConnection("POST"); });
revoke.addEventListener("click", () => { void changeConnection("DELETE"); });
