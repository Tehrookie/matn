export const TRANSCRIBE_SCORING_VIEW_RULES = {
  schemaVersion: "transcribe-scoring-normalization-v1",
  unicodeNormalization: "NFKC",
  arabicDiacritics: "strip",
  tatweel: "strip",
  alefVariants: "normalize_to_alef",
  taaMarbuta: "normalize_to_heh",
  alefMaksura: "normalize_to_yeh",
  latinCase: "lowercase",
  punctuationAndSymbols: "replace_with_space",
  whitespace: "collapse_and_trim",
  numerals: "arabic_indic_and_eastern_arabic_indic_to_ascii",
} as const;

function normalizeDigit(character: string): string {
  const codePoint = character.codePointAt(0)!;
  if (codePoint >= 0x0660 && codePoint <= 0x0669) {
    return String(codePoint - 0x0660);
  }
  if (codePoint >= 0x06f0 && codePoint <= 0x06f9) {
    return String(codePoint - 0x06f0);
  }
  return character;
}

export function normalizeScoringText(text: string): string {
  if (!text) return "";
  let normalized = text.normalize("NFKC");
  normalized = normalized.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, normalizeDigit);
  normalized = normalized.replace(/[\u064b-\u0652\u0670]/g, "");
  normalized = normalized.replace(/\u0640/g, "");
  normalized = normalized.replace(/[\u0625\u0623\u0622\u0671]/g, "\u0627");
  normalized = normalized.replace(/\u0629/g, "\u0647");
  normalized = normalized.replace(/\u0649/g, "\u064a");
  normalized = normalized.toLowerCase();
  normalized = normalized.replace(/[\p{P}\p{S}]+/gu, " ");
  return normalized.replace(/\s+/gu, " ").trim();
}
