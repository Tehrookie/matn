import re
import socket
import unicodedata


def normalize_scoring_text(text: str) -> str:
    if not text:
        return ""
    normalized = unicodedata.normalize("NFKC", text)
    normalized = normalized.translate({
        **{code: str(code - 0x0660) for code in range(0x0660, 0x066A)},
        **{code: str(code - 0x06F0) for code in range(0x06F0, 0x06FA)},
    })
    normalized = re.sub(r"[\u064B-\u0652\u0670]", "", normalized)
    normalized = normalized.replace("\u0640", "")
    normalized = re.sub(r"[إأآٱ]", "ا", normalized)
    normalized = normalized.replace("ة", "ه").replace("ى", "ي").lower()
    normalized = "".join(" " if unicodedata.category(char)[0] in "PS" else char
                         for char in normalized)
    return re.sub(r"\s+", " ", normalized).strip()


def text_direction(text: str) -> str:
    for character in text:
        bidi = unicodedata.bidirectional(character)
        if bidi in ("R", "AL", "AN"):
            return "RTL"
        if bidi == "L":
            return "LTR"
    return "Neutral"


def text_language(text: str) -> str | None:
    if re.search(r"[\u0600-\u06ff]", text):
        return "ar"
    if re.search(r"[A-Za-z]", text):
        return "en"
    return None


def assert_network_denied() -> str:
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except PermissionError:
        return "Denied"
    probe.close()
    raise RuntimeError("network_sandbox_not_enforced")
