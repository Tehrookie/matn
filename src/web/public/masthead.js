import { readAppearance, saveAppearance } from "./appearance.js";

const sections = [
  ["/", "المقارنة"],
  ["/workspace#processing", "المعالجة"],
  ["/workspace#artifacts", "الملفات"],
  ["/workspace#rag", "البحث"],
  ["/experiment-review", "المراجعة"],
  ["/workspace#settings", "الإعدادات"],
];
const header = document.querySelector(".masthead");
header.innerHTML = `
  <a class="skip" href="${location.pathname}#main-content">انتقل إلى المحتوى</a>
  <a class="wordmark" href="/" aria-label="متن، الرئيسية"><i class="book-mark" aria-hidden="true"></i><span>مَـتن</span></a>
  <nav aria-label="التنقل الرئيسي">${sections.map(([path, label]) => `<a href="${path}">${label}</a>`).join("")}</nav>
  <details class="appearance-menu"><summary><i aria-hidden="true"></i>المظهر</summary>
    <div><label>الوضع<select id="theme-select"><option value="light">فاتح</option><option value="dark">داكن</option></select></label>
    <label>الخط<select id="font-select"><option value="system">خط الواجهة</option><option value="thmanyah" disabled>ثمانية (يتطلب تثبيتًا محليًا)</option></select></label></div>
  </details>`;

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
  font.lastElementChild.textContent = "خط ثمانية";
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
