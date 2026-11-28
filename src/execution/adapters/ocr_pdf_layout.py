import hashlib
import io
import json
import math
import os
import unicodedata
from itertools import count
import sys
from importlib.metadata import version
from pathlib import Path
from platform import machine
from typing import Any

from pypdf import PdfReader, PdfWriter
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

from adapter_common import assert_network_denied, text_direction, text_language
from pdf_output import validate_output
from ocr_text_layout import visual_order


ADAPTER_ID = "paddleocr-local-fast"
ADAPTER_REVISION = "paddleocr-local-fast-adapter-v1"
NORMALIZER_REVISION = "paddleocr-pp-ocrv5-layout-normalizer-v1"
PADDLEOCR_VERSION = "3.7.0"
PADDLEPADDLE_VERSION = "3.3.0"
DETECTION_MODEL = "PP-OCRv5_mobile_det"
RECOGNITION_MODEL = "arabic_PP-OCRv5_mobile_rec"
MODEL_ROOT = Path("/opt/paddle-models")
DETECTION_ARCHIVE = MODEL_ROOT / "PP-OCRv5_mobile_det_infer.tar"
RECOGNITION_ARCHIVE = MODEL_ROOT / "arabic_PP-OCRv5_mobile_rec_infer.tar"
DETECTION_MODEL_DIRECTORY = MODEL_ROOT / "PP-OCRv5_mobile_det_infer"
RECOGNITION_MODEL_DIRECTORY = MODEL_ROOT / "arabic_PP-OCRv5_mobile_rec_infer"
DETECTION_MODEL_SHA256 = "50446e5d01ac2a73d5319c89513281f6578414c888c602f9af13f93feefffc58"
RECOGNITION_MODEL_SHA256 = "a25c1f96cd0cda485b942851b5afb4a95bc4041a56c295bb4439190d53ee0a14"
FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def assert_pinned_runtime() -> None:
    if version("paddlepaddle") != PADDLEPADDLE_VERSION or version("paddleocr") != PADDLEOCR_VERSION:
        raise RuntimeError("paddleocr_runtime_version_mismatch")
    if (
        not DETECTION_MODEL_DIRECTORY.is_dir()
        or not RECOGNITION_MODEL_DIRECTORY.is_dir()
        or sha256_file(DETECTION_ARCHIVE) != DETECTION_MODEL_SHA256
        or sha256_file(RECOGNITION_ARCHIVE) != RECOGNITION_MODEL_SHA256
    ):
        raise RuntimeError("paddleocr_model_integrity_failed")


def result_mapping(prediction: object) -> dict[str, Any]:
    value: object = prediction
    serialized = getattr(prediction, "json", None)
    if callable(serialized):
        serialized = serialized()
    if serialized is not None:
        value = serialized
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError("paddleocr_result_invalid")
    nested = value.get("res")
    if isinstance(nested, dict):
        return nested
    return value


def finite_number(value: object) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        raise ValueError("paddleocr_result_invalid")
    return float(value)


def polygon_bounds(value: object, page_width: int, page_height: int) -> dict[str, float]:
    if not isinstance(value, (list, tuple)) or len(value) < 4:
        raise ValueError("paddleocr_result_invalid")
    points: list[tuple[float, float]] = []
    for point in value:
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise ValueError("paddleocr_result_invalid")
        x, y = finite_number(point[0]), finite_number(point[1])
        if x < 0 or y < 0 or x > page_width or y > page_height:
            raise ValueError("paddleocr_result_invalid")
        points.append((x, y))
    left, right = min(point[0] for point in points), max(point[0] for point in points)
    top, bottom = min(point[1] for point in points), max(point[1] for point in points)
    if right <= left or bottom <= top:
        raise ValueError("paddleocr_result_invalid")
    return {"left": left, "top": top, "right": right, "bottom": bottom}


def recognize_page(ocr: Any, image_path: Path, page_width: int, page_height: int) -> list[dict[str, object]]:
    predictions = list(ocr.predict(str(image_path)))
    if len(predictions) != 1:
        raise ValueError("paddleocr_result_invalid")
    result = result_mapping(predictions[0])
    polygons = result.get("dt_polys")
    texts = result.get("rec_texts")
    scores = result.get("rec_scores")
    if not isinstance(polygons, (list, tuple)) or not isinstance(texts, (list, tuple)) or not isinstance(scores, (list, tuple)):
        raise ValueError("paddleocr_result_invalid")
    if not polygons or len(polygons) != len(texts) or len(texts) != len(scores):
        raise ValueError("paddleocr_result_invalid")
    lines: list[dict[str, object]] = []
    for polygon, text, score in zip(polygons, texts, scores):
        if not isinstance(text, str) or not text.strip():
            raise ValueError("paddleocr_result_invalid")
        confidence = finite_number(score)
        if confidence < 0 or confidence > 1:
            raise ValueError("paddleocr_result_invalid")
        lines.append({
            "text": text.strip(),
            "confidence": confidence,
            "pixelBounds": polygon_bounds(polygon, page_width, page_height),
            "pixelPolygon": polygon,
        })
    return lines


def create_document_ir(source_path: str, page_lines: list[list[dict[str, object]]]) -> tuple[dict[str, object], list[str]]:
    source = PdfReader(source_path, strict=True)
    pages: list[dict[str, object]] = []
    elements: list[dict[str, object]] = []
    regions: list[dict[str, object]] = []
    warnings: list[str] = []
    for page_offset, lines in enumerate(page_lines):
        page_index = page_offset + 1
        page = source.pages[page_offset]
        page_width = float(page.mediabox.width)
        page_height = float(page.mediabox.height)
        reading_order: list[str] = []
        for line_offset, line in enumerate(lines, start=1):
            pixel_bounds = line["pixelBounds"]
            assert isinstance(pixel_bounds, dict)
            image_width = finite_number(pixel_bounds["imageWidth"])
            image_height = finite_number(pixel_bounds["imageHeight"])
            left = finite_number(pixel_bounds["left"])
            top = finite_number(pixel_bounds["top"])
            right = finite_number(pixel_bounds["right"])
            bottom = finite_number(pixel_bounds["bottom"])
            text = line["text"]
            confidence = finite_number(line["confidence"])
            assert isinstance(text, str)
            element_id = f"element-paddle-ocr-{page_index}-{line_offset}"
            region_id = f"region-paddle-ocr-{page_index}-{line_offset}"
            run: dict[str, object] = {
                "text": text,
                "source": "OCR",
                "regionId": region_id,
                "direction": text_direction(text),
                "confidence": {"kind": "Provider-reported", "value": confidence},
            }
            language = text_language(text)
            if language is not None:
                run["language"] = language
            if confidence < 0.5:
                warnings.append("ocr_low_confidence_text")
            elements.append({
                "id": element_id,
                "kind": "Paragraph",
                "textRuns": [run],
                "regionIds": [region_id],
            })
            regions.append({
                "id": region_id,
                "elementId": element_id,
                "pageIndex": page_index,
                "bounds": {
                    "x": left * page_width / image_width,
                    "y": top * page_height / image_height,
                    "width": (right - left) * page_width / image_width,
                    "height": (bottom - top) * page_height / image_height,
                },
                "geometry": "Trusted",
            })
            if "pixelPolygon" in line:
                regions[-1]["polygon"] = [{"x": finite_number(p[0]) * page_width / image_width,
                                          "y": finite_number(p[1]) * page_height / image_height} for p in line["pixelPolygon"]]
            reading_order.append(region_id)
        if not reading_order:
            raise ValueError("ocr_text_missing")
        pages.append({
            "index": page_index,
            "label": str(page_index),
            "width": page_width,
            "height": page_height,
            "readingOrder": reading_order,
        })
    return {
        "schemaVersion": "document-ir-v3",
        "relations": [],
        "pages": pages,
        "elements": elements,
        "regions": regions,
    }, sorted(set(warnings))


def _write_bidi_line(overlay, text, left, baseline, font_size, target_width, line_id):
    order, rtl = visual_order(text)
    visual = "".join(text[i] for i in order) + (" \u200f" if rtl else "")
    width = pdfmetrics.stringWidth(visual, "PaddleOverlay", font_size)
    scale = max(1, min(10_000, 100 * target_width / max(1, width)))

    # One text-show operation keeps spaces across script boundaries in PDF.js.
    # Keep the recognized string as the span's alternative description; readers
    # can verify it against the glyphs without guessing an inverse bidi order.
    utf16 = text.encode("utf-16-be").hex()
    overlay.addLiteral(f"/PlatformOCRLine << /MCID {line_id} /Alt <FEFF{utf16}> >> BDC")
    obj = overlay.beginText(left, baseline)
    obj.setFont("PaddleOverlay", font_size)
    obj.setHorizScale(scale)
    obj.textOut(visual)
    overlay.drawText(obj)
    overlay.addLiteral("EMC")


def create_searchable_pdf(input_path: str, output_path: str, page_lines: list[list[dict[str, object]]]) -> None:
    source = PdfReader(input_path, strict=True)
    if len(source.pages) != len(page_lines):
        raise ValueError("page_count_mismatch")
    pdfmetrics.registerFont(TTFont("PaddleOverlay", FONT_PATH))
    writer = PdfWriter()
    for page, lines in zip(source.pages, page_lines):
        width = float(page.mediabox.width)
        height = float(page.mediabox.height)
        overlay_bytes = io.BytesIO()
        overlay = canvas.Canvas(overlay_bytes, pagesize=(width, height), pageCompression=1)
        overlay.setFont("PaddleOverlay", 1)
        overlay.setFillAlpha(0)
        has_bidi_text = any(unicodedata.bidirectional(ch) in {"R", "AL", "AN"}
                            for line in lines for ch in line["text"])
        if has_bidi_text:
            overlay.beginForm("OCRText", 0, 0, width, height)
            overlay.setFillAlpha(0)
        line_ids = count()
        for line in lines:
            bounds = line["pixelBounds"]
            text = line["text"]
            assert isinstance(bounds, dict) and isinstance(text, str)
            image_width = finite_number(bounds["imageWidth"])
            image_height = finite_number(bounds["imageHeight"])
            left = finite_number(bounds["left"])
            bottom = finite_number(bounds["bottom"])
            line_height = finite_number(bounds["bottom"]) - finite_number(bounds["top"])
            font_size = max(1, line_height * height / image_height)
            target_width = (finite_number(bounds["right"]) - left) * width / image_width
            unscaled_width = pdfmetrics.stringWidth(text, "PaddleOverlay", font_size)
            # Leave a subpixel guard for finite-precision PDF operator serialization.
            # Text, font size and strict validators remain unchanged.
            descent = pdfmetrics.getDescent("PaddleOverlay", font_size)
            ascent = pdfmetrics.getAscent("PaddleOverlay", font_size)
            baseline = height - bottom * height / image_height - descent
            baseline = min(height - ascent - 0.001, max(-descent + 0.001, baseline))
            if any(unicodedata.bidirectional(ch) in {"R", "AL", "AN"} for ch in text):
                _write_bidi_line(overlay, text, left * width / image_width,
                                 baseline, font_size, target_width, next(line_ids))
                continue
            text_object = overlay.beginText(left * width / image_width, baseline)
            text_object.setFont("PaddleOverlay", font_size)
            scale = 100 * target_width / max(1, unscaled_width)
            text_object.setHorizScale(max(1, min(10_000, scale)))
            text_object.textOut(text)
            if has_bidi_text:
                utf16 = text.encode("utf-16-be").hex()
                overlay.addLiteral(f"/Span << /ActualText <FEFF{utf16}> >> BDC")
            overlay.drawText(text_object)
            if has_bidi_text:
                overlay.addLiteral("EMC")
        if has_bidi_text:
            # Poppler uses the page corners as endpoints for Select All and
            # text hit-testing. Give them a finite-width invisible direction
            # mark so a short first RTL line remains selectable above longer lines.
            overlay.addLiteral("/Artifact BMC")
            inset = min(1, width / 4, height / 4)
            overlay.setFont("PaddleOverlay", inset)
            for x, y in ((inset, height - 2 * inset), (width - 2 * inset, 2 * inset)):
                overlay.addLiteral("/Span << /ActualText <FEFF200F> >> BDC")
                overlay.drawString(x, y, " ")
                overlay.addLiteral("EMC")
            overlay.addLiteral("EMC")
            overlay.endForm()
            overlay.doForm("OCRText")
        overlay.showPage()
        overlay.save()
        overlay_reader = PdfReader(io.BytesIO(overlay_bytes.getvalue()), strict=True)
        page.merge_page(overlay_reader.pages[0])
        writer.add_page(page)
    with open(output_path, "wb") as destination:
        writer.write(destination)




def order_lines_from_source(image, lines):
    """Order predictions using pixel-derived reading regions, never a text reference."""
    from ocr_layout_regions import regions
    detected = [layout for _, layout in regions(image)]
    layouts = [layout['bounds'] for layout in detected]
    if not any(text_direction(line['text'])=='RTL' for line in lines) and any(layout['columnCount']>1 for layout in detected):
        layouts.sort(key=lambda box:(box[0],box[1]))
    if not layouts:
        return list(lines)
    def key(line):
        b = line['pixelBounds']
        overlaps = [max(0, min(b['right'], box[2])-max(b['left'], box[0])) * max(0, min(b['bottom'], box[3])-max(b['top'], box[1])) for box in layouts]
        index = max(range(len(layouts)), key=lambda i: overlaps[i])
        if overlaps[index] == 0:
            cx,cy=(b['left']+b['right'])/2,(b['top']+b['bottom'])/2
            index=min(range(len(layouts)),key=lambda i: ((layouts[i][0]+layouts[i][2])/2-cx)**2+((layouts[i][1]+layouts[i][3])/2-cy)**2)
        return index, b['top'], -b['left'] if text_direction(line['text'])=='RTL' else b['left']
    return sorted(lines, key=key)


def run_paddle_ocr(profile: str, input_path: str, evidence_path: str, output_path: str) -> None:
    if profile not in {"Fast", "Balanced", "Quality"}:
        raise ValueError("invalid_ocr_profile")
    sandbox_network = assert_network_denied()
    assert_pinned_runtime()
    from paddleocr import PaddleOCR
    ocr = PaddleOCR(
        text_detection_model_name=DETECTION_MODEL,
        text_detection_model_dir=str(DETECTION_MODEL_DIRECTORY),
        text_recognition_model_name=RECOGNITION_MODEL,
        text_recognition_model_dir=str(RECOGNITION_MODEL_DIRECTORY),
        text_recognition_batch_size=1,
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False,
        enable_mkldnn=False,
        device="cpu",
        # Paddle 3.3.0's Arm predictor crashes with the SDK's default thread count.
        **({"cpu_threads": 1} if machine() == "aarch64" else {}),
    )
    source = PdfReader(input_path, strict=True)
    work_directory = Path(output_path).parent / "paddle-pages"
    work_directory.mkdir(mode=0o700)
    page_lines: list[list[dict[str, object]]] = []
    from pdf_output import render_pages
    for page_offset, image in enumerate(render_pages(input_path)):
        image_path = work_directory / f"page-{page_offset + 1}.png"
        image.save(image_path, "PNG")
        lines = order_lines_from_source(image, recognize_page(ocr, image_path, image.width, image.height))
        for line in lines:
            bounds = line["pixelBounds"]
            assert isinstance(bounds, dict)
            bounds["imageWidth"] = image.width
            bounds["imageHeight"] = image.height
        page_lines.append(lines)
    if len(source.pages) != len(page_lines):
        raise ValueError("page_count_mismatch")
    create_searchable_pdf(input_path, output_path, page_lines)
    validation = validate_output(input_path, output_path)
    document_ir, normalization_warnings = create_document_ir(input_path, page_lines)
    output_bytes = Path(output_path).read_bytes()
    evidence = {
        "schemaVersion": "ocr-scanned-pdf-evidence-v1",
        "documentIr": document_ir,
        "warnings": sorted(set(validation["warnings"] + normalization_warnings)),
        "profile": profile,
        "languages": ["ara", "eng"],
        "jobs": 1,
        "sidecar": {"used": False, "legalRepresentation": False},
        "output": {
            "mediaType": "application/pdf",
            "sha256": hashlib.sha256(output_bytes).hexdigest(),
            "sizeBytes": len(output_bytes),
        },
        "validation": validation,
        "adapter": {
            "id": ADAPTER_ID,
            "revision": ADAPTER_REVISION,
            "paddleocr": PADDLEOCR_VERSION,
            "paddlepaddle": PADDLEPADDLE_VERSION,
            "detectionModel": DETECTION_MODEL,
            "detectionModelSha256": DETECTION_MODEL_SHA256,
            "recognitionModel": RECOGNITION_MODEL,
            "recognitionModelSha256": RECOGNITION_MODEL_SHA256,
        },
        "normalizer": {"revision": NORMALIZER_REVISION},
        "sandboxNetwork": sandbox_network,
    }
    Path(evidence_path).write_text(json.dumps(evidence, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


