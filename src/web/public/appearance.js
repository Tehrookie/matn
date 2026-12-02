const values = { language: ["ar", "en"], theme: ["light", "dark"], font: ["system", "thmanyah"] };

export function readAppearance(setting, fallback) {
  try {
    const value = localStorage.getItem(`matn.appearance.${setting}`);
    if (values[setting].includes(value)) return value;
  } catch {}
  return fallback;
}

export function saveAppearance(setting, value) {
  try { localStorage.setItem(`matn.appearance.${setting}`, value); } catch {}
}
