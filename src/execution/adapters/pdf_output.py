"""Shared searchable-PDF safety checks; no recognition engine or fallback."""
import json
import sys
import warnings
from pathlib import Path

import pdfplumber
import pypdfium2 as pdfium
from ocr_text_layout import searchable_words
from pypdf import PdfReader

ACTIVE_KEYS = {
    "/A", "/AA", "/Action", "/AcroForm", "/EmbeddedFiles", "/FileAttachment", "/JavaScript",
    "/JS", "/Launch", "/OpenAction", "/RichMedia", "/SubmitForm", "/XFA",
}


def assert_no_active_content(reader: PdfReader) -> None:
    seen: set[tuple[int, int] | int] = set()

    def walk(value: object) -> None:
        identity = getattr(value, "indirect_reference", None)
        marker: tuple[int, int] | int
        if identity is not None:
            marker = (identity.idnum, identity.generation)
        else:
            marker = id(value)
        if marker in seen:
            return
        seen.add(marker)
        resolved = value.get_object() if hasattr(value, "get_object") else value
        if isinstance(resolved, dict):
            for key, child in resolved.items():
                if str(key) in ACTIVE_KEYS:
                    raise ValueError("unsafe_active_content")
                walk(child)
        elif isinstance(resolved, (list, tuple)):
            for child in resolved:
                walk(child)

    walk(reader.trailer)


def render_pages(path: str, scale: float = 2.0) -> list[object]:
    document = pdfium.PdfDocument(path)
    images: list[object] = []
    for page in document:
        images.append(page.render(scale=scale).to_pil().convert("RGB"))
    return images


def validate_output(input_path: str, output_path: str) -> dict[str, object]:
    with warnings.catch_warnings(record=True) as observed:
        warnings.simplefilter("always")
        source = PdfReader(input_path, strict=True)
        output = PdfReader(output_path, strict=True)
        assert_no_active_content(output)
    if len(source.pages) < 1 or len(output.pages) != len(source.pages):
        raise ValueError("page_count_mismatch")

    rendered = render_pages(output_path)
    if len(rendered) != len(output.pages) or any(image.width < 1 or image.height < 1 for image in rendered):
        raise ValueError("render_validation_failed")

    text_words: list[tuple[int, dict[str, object]]] = []
    extracted_text: list[str] = []
    with pdfplumber.open(output_path) as document:
        if len(document.pages) != len(output.pages):
            raise ValueError("parser_page_count_mismatch")
        for page_index, page in enumerate(document.pages):
            words = searchable_words(page, output.pages[page_index])
            text_words.extend((page_index, word) for word in words)
            extracted_text.extend(str(word["text"]) for word in words)
    if not any(character.isalpha() for text in extracted_text for character in text):
        raise ValueError("unicode_text_layer_missing")

    aligned = 0
    for page_index, word in text_words:
        image = rendered[page_index]
        page = output.pages[page_index]
        width = float(page.mediabox.width)
        height = float(page.mediabox.height)
        x0, x1 = float(word["x0"]), float(word["x1"])
        top, bottom = float(word["top"]), float(word["bottom"])
        if x0 < 0 or top < 0 or x1 > width or bottom > height or x1 <= x0 or bottom <= top:
            raise ValueError("text_layer_out_of_bounds")
        crop = image.crop((
            max(0, int(x0 * image.width / width)),
            max(0, int(top * image.height / height)),
            min(image.width, max(1, int(x1 * image.width / width) + 1)),
            min(image.height, max(1, int(bottom * image.height / height) + 1)),
        )).convert("L")
        if crop.getextrema()[0] < 220:
            aligned += 1
    if not text_words or aligned / len(text_words) < 0.5:
        raise ValueError("text_layer_alignment_failed")
    return {
        "strictParsing": "Passed",
        "pageCount": len(output.pages),
        "rendering": "Passed",
        "activeContent": "Absent",
        "unicodeTextLayer": "Passed",
        "alignedTextWords": aligned,
        "textWordCount": len(text_words),
        "warnings": sorted({warning.category.__name__ for warning in observed}),
    }



if __name__ == "__main__":
    if len(sys.argv) != 5 or sys.argv[1] != "validate":
        raise SystemExit(64)
    try:
        result = validate_output(sys.argv[2], sys.argv[3])
        Path(sys.argv[4]).write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    except (ValueError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(65) from error
