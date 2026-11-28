"""Build lines from the validated searchable PDF, preserving its logical text order."""


import ctypes
from collections import defaultdict, deque
from functools import lru_cache
from itertools import groupby


@lru_cache(maxsize=1)
def _fribidi():
    # FriBidi is part of both frozen Linux runtimes. Its index map keeps repeated
    # letters, punctuation and numbers tied to the original OCR characters.
    lib = ctypes.CDLL("libfribidi.so.0")
    u32 = ctypes.POINTER(ctypes.c_uint32)
    index = ctypes.POINTER(ctypes.c_int)
    lib.fribidi_log2vis.argtypes = [u32, ctypes.c_int, u32, u32, index, index,
                                    ctypes.POINTER(ctypes.c_int8)]
    lib.fribidi_log2vis.restype = ctypes.c_int8
    lib.fribidi_get_bidi_type.argtypes = [ctypes.c_uint32]
    lib.fribidi_get_bidi_type.restype = ctypes.c_uint32
    return lib


def visual_order(text):
    """Return logical character indices in the order painted on this line."""
    length = len(text)
    order = (ctypes.c_int * length)()
    lib = _fribidi()
    direction = ctypes.c_uint32(lib.fribidi_get_bidi_type(0xfffc))
    chars = (ctypes.c_uint32 * length)(*map(ord, text))
    if not lib.fribidi_log2vis(chars, length, ctypes.byref(direction), None, None, order, None):
        raise ValueError("ocr_bidi_layout_failed")
    return list(order), direction.value == lib.fribidi_get_bidi_type(0x05d0)


def searchable_words(page, pdf_page):
    """Recover logical words and their measured glyph bounds from the OCR overlay."""
    from pdfplumber.utils import extract_words

    tag = "PlatformOCRLine"
    if not any(char.get("tag") == tag for char in page.chars):
        return page.extract_words(use_text_flow=True, keep_blank_chars=False)
    labels = defaultdict(deque)

    def collect(op, operands, *_):
        if op == b"BDC" and len(operands) == 2 and operands[0] == "/" + tag:
            props = operands[1]
            if isinstance(props, dict) and isinstance(props.get("/MCID"), int):
                label = props.get("/Alt")
                if isinstance(label, bytes) and label.startswith(b"\xfe\xff"):
                    try:
                        label = label[2:].decode("utf-16-be")
                    except UnicodeDecodeError:
                        label = None
                labels[props["/MCID"]].append(label if isinstance(label, str) else None)

    pdf_page.extract_text(visitor_operand_before=collect)
    words = []

    def line_id(char):
        index = char.get("mcid")
        return index if char.get("tag") == tag and isinstance(index, int) else None

    for index, items in groupby(page.chars, key=line_id):
        glyphs = list(items)
        text = labels[index].popleft() if index is not None and labels.get(index) else None
        if not text or len(text) > len(glyphs):
            words.extend(extract_words(glyphs, use_text_flow=True, keep_blank_chars=False))
            continue
        order, rtl = visual_order(text)
        expected = "".join(text[i] for i in order) + (" \u200f" if rtl else "")
        if "".join(g["text"] for g in glyphs) != expected:
            words.extend(extract_words(glyphs, use_text_flow=True, keep_blank_chars=False))
            continue
        logical = [None] * len(order)
        for char, i in zip(glyphs, order):
            logical[i] = char
        for is_word, chars in groupby(logical, key=lambda c: not c["text"].isspace()):
            if is_word:
                chars = list(chars)
                words.append({"text": "".join(c["text"] for c in chars),
                              "x0": min(c["x0"] for c in chars), "x1": max(c["x1"] for c in chars),
                              "top": min(c["top"] for c in chars), "bottom": max(c["bottom"] for c in chars)})
    return words


def group_ocr_lines(words: list[dict[str, object]], preserve_word_spaces: bool = False) -> list[dict[str, object]]:
    indexed = [{**word, "sequence": index} for index, word in enumerate(words)
               if str(word.get("text", "")).strip()]
    rows: list[list[dict[str, object]]] = []
    for word in sorted(indexed, key=lambda value: float(value["top"])):
        height = float(word["bottom"]) - float(word["top"])
        if rows:
            first = rows[-1][0]
            tolerance = max(2.0, min(height, float(first["bottom"]) - float(first["top"])) * 0.25)
            if abs(float(first["top"]) - float(word["top"])) <= tolerance:
                rows[-1].append(word)
                continue
        rows.append([word])

    segments: list[list[dict[str, object]]] = []
    for row in rows:
        segment: list[dict[str, object]] = []
        for word in sorted(row, key=lambda value: float(value["x0"])):
            if segment:
                previous = segment[-1]
                height = min(float(previous["bottom"]) - float(previous["top"]),
                             float(word["bottom"]) - float(word["top"]))
                if float(word["x0"]) - float(previous["x1"]) > max(60.0, height * 2):
                    segments.append(segment)
                    segment = []
            segment.append(word)
        if segment:
            segments.append(segment)

    lines = []
    for segment in sorted(segments, key=lambda value: min(int(word["sequence"]) for word in value)):
        ordered = sorted(segment, key=lambda value: int(value["sequence"]))
        text = str(ordered[0]["text"]).strip()
        for previous, word in zip(ordered, ordered[1:]):
            gap = (float(word["x0"]) - float(previous["x1"]) if float(word["x0"]) >= float(previous["x0"])
                   else float(previous["x0"]) - float(word["x1"]))
            height = min(float(previous["bottom"]) - float(previous["top"]),
                         float(word["bottom"]) - float(word["top"]))
            # Touching glyph fragments belong to one word; real inter-word gaps remain spaces.
            separator = " " if preserve_word_spaces else ("" if gap <= max(0.5, height * 0.08) else " ")
            text += separator + str(word["text"]).strip()
        lines.append({"text": text, "x0": min(float(word["x0"]) for word in segment),
                      "x1": max(float(word["x1"]) for word in segment),
                      "top": min(float(word["top"]) for word in segment),
                      "bottom": max(float(word["bottom"]) for word in segment)})
    return lines


# PDF renderers insert these directional controls into the searchable layer.
# Keep ZWJ/ZWNJ and every visible character: they can change the actual language.
_PDF_DIRECTION_MARKS = dict.fromkeys(map(ord, "\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"))


def group_ocr_pdf_char_lines(chars: list[dict[str, object]]) -> list[dict[str, object]]:
    """Use PDF logical characters and explicit spaces; never infer Arabic spaces from glyph gaps."""
    words: list[dict[str, object]] = []
    current: list[dict[str, object]] = []

    def flush() -> None:
        if not current:
            return
        words.append({"text": "".join(str(char["text"]) for char in current),
                      "x0": min(float(char["x0"]) for char in current),
                      "x1": max(float(char["x1"]) for char in current),
                      "top": min(float(char["top"]) for char in current),
                      "bottom": max(float(char["bottom"]) for char in current)})
        current.clear()

    for char in chars:
        text = str(char["text"]).translate(_PDF_DIRECTION_MARKS)
        if not text:
            continue
        if text.isspace():
            flush()
            continue
        if current:
            previous = current[-1]
            height = min(float(previous["bottom"]) - float(previous["top"]),
                         float(char["bottom"]) - float(char["top"]))
            gap = max(float(char["x0"]) - float(previous["x1"]),
                      float(previous["x0"]) - float(char["x1"]))
            if (abs(float(char["top"]) - float(previous["top"])) > max(2.0, height * 0.25)
                    or gap > max(60.0, height * 2)):
                flush()
        current.append({**char, "text": text})
    flush()
    return group_ocr_lines(words, preserve_word_spaces=True)
