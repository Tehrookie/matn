import { applyLanguage, language, switchLanguage, ui } from "./locale.js";
import { readAppearance, saveAppearance } from "./appearance.js";

applyLanguage();

const sections = [
  ["/", ui("المقارنة")],
  ["/workspace#processing", ui("المعالجة")],
  ["/workspace#artifacts", ui("الملفات")],
  ["/workspace#rag", ui("البحث")],
  ["/experiment-review", ui("المراجعة")],
  ["/workspace#settings", ui("الإعدادات")],
];
const header = document.querySelector(".masthead");
header.innerHTML = `
  <a class="skip" href="${location.pathname}#main-content">${ui("انتقل إلى المحتوى")}</a>
  <a class="wordmark" href="/" aria-label="${ui("متن، الرئيسية")}"><i class="book-mark" aria-hidden="true"></i><span>مَـتن</span></a>
  <nav aria-label="${ui("التنقل الرئيسي")}">${sections.map(([path, label]) => `<a href="${path}">${label}</a>`).join("")}</nav>
  <div class="masthead-tools"><button type="button" class="language-toggle" lang="${language === "ar" ? "en" : "ar"}" aria-label="${language === "ar" ? "Switch to English" : "التبديل إلى العربية"}">${language === "ar" ? "EN" : "عربي"}</button>
  <details class="appearance-menu"><summary><i aria-hidden="true"></i>${ui("المظهر")}</summary>
    <div><label>${ui("الوضع")}<select id="theme-select"><option value="light">${ui("فاتح")}</option><option value="dark">${ui("داكن")}</option></select></label>
    <label>${ui("الخط")}<select id="font-select"><option value="system">${ui("خط الواجهة")}</option><option value="thmanyah" disabled>${ui("ثمانية (يتطلب تثبيتًا محليًا)")}</option></select></label></div>
  </details></div>`;
header.querySelector(".language-toggle").addEventListener("click", switchLanguage);

header.querySelector(".skip").addEventListener("click", event => {
  const main = document.querySelector("#main-content");
  if (main) {
    event.preventDefault();
    main.focus();
  }
});

function highlightSection() {
  let route = location.pathname;
  if (route === "/workspace") {
    const target = route + (location.hash === "#connections" ? "#rag" : location.hash);
    route = sections.some(([path]) => path === target) ? target : "/workspace#processing";
  }
  for (const link of header.querySelectorAll("nav a")) {
    if (link.getAttribute("href") === route) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
highlightSection();
window.addEventListener("hashchange", highlightSection);

const root = document.documentElement;
const theme = header.querySelector("#theme-select");
const font = header.querySelector("#font-select");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  theme.value = readAppearance("theme", systemDark.matches ? "dark" : "light");
  root.dataset.theme = theme.value;
}
applyTheme();
systemDark.addEventListener("change", applyTheme);
theme.addEventListener("change", () => {
  root.dataset.theme = theme.value;
  saveAppearance("theme", theme.value);
});
const face = new FontFace("MatnThmanyah", 'local("thmanyahsans-Regular")');
face.load().then(() => {
  document.fonts.add(face);
  font.lastElementChild.disabled = false;
  font.lastElementChild.textContent = ui("خط ثمانية");
  root.dataset.font = font.value = readAppearance("font", "system");
}).catch(() => {});
font.addEventListener("change", () => {
  root.dataset.font = font.value;
  saveAppearance("font", font.value);
});

const menu = header.querySelector("details");
document.addEventListener("click", event => {
  if (!menu.contains(event.target)) menu.open = false;
});
menu.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    menu.open = false;
    menu.querySelector("summary").focus();
  }
});
