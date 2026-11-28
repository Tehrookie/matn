import json
import base64
import io
import hashlib
import re
import sys
import warnings

import pdfplumber
from importlib.metadata import version as installed_version
from ocr_text_layout import searchable_words
from pypdf import PdfReader

from adapter_common import assert_network_denied, text_direction, text_language


def text_run(text: str, region_id: str | None = None) -> dict[str, object]:
    run: dict[str, object] = {
        "text": text,
        "source": "EmbeddedText",
        "direction": text_direction(text),
    }
    if region_id is not None:
        run["regionId"] = region_id
    detected_language = text_language(text)
    if detected_language is not None:
        run["language"] = detected_language
    return run


def bounds(bbox: tuple[float, float, float, float], page_width: float, page_height: float) -> dict[str, float]:
    x0, top, x1, bottom = bbox
    return {
        "x": max(0.0, min(float(x0), page_width)),
        "y": max(0.0, min(float(top), page_height)),
        "width": max(0.0, min(float(x1), page_width) - max(0.0, min(float(x0), page_width))),
        "height": max(0.0, min(float(bottom), page_height) - max(0.0, min(float(top), page_height))),
    }


def overlaps(word: dict[str, object], bbox: tuple[float, float, float, float]) -> bool:
    x0, top, x1, bottom = bbox
    center_x = (float(word["x0"]) + float(word["x1"])) / 2
    center_y = (float(word["top"]) + float(word["bottom"])) / 2
    return x0 <= center_x <= x1 and top <= center_y <= bottom


def group_lines(words: list[dict[str, object]]) -> list[list[dict[str, object]]]:
    rows: list[list[dict[str, object]]] = []
    for word in sorted(words, key=lambda item: (round(float(item["top"]) / 3), float(item["x0"]))):
        target = next((line for line in rows if abs(float(line[0]["top"]) - float(word["top"])) <= 3), None)
        if target is None:
            rows.append([word])
        else:
            target.append(word)
    lines: list[list[dict[str, object]]] = []
    for row in rows:
        ordered = sorted(row, key=lambda item: float(item["x0"]))
        segment: list[dict[str, object]] = []
        for word in ordered:
            if segment and float(word["x0"]) - float(segment[-1]["x1"]) > 60:
                lines.append(segment)
                segment = []
            segment.append(word)
        if segment:
            lines.append(segment)
    return lines


def ordered_lines(lines: list[list[dict[str, object]]], width: float) -> list[list[dict[str, object]]]:
    if not lines:
        return []
    page_text = " ".join(str(word["text"]) for line in lines for word in line)
    rtl = text_direction(page_text) == "RTL"
    left = [line for line in lines if max(float(word["x1"]) for word in line) <= width * 0.56]
    right = [line for line in lines if min(float(word["x0"]) for word in line) >= width * 0.44]
    middle = [line for line in lines if line not in left and line not in right]
    if len(left) >= 2 and len(right) >= 2 and not middle:
        columns = [right, left] if rtl else [left, right]
        return [line for column in columns for line in sorted(column, key=lambda value: float(value[0]["top"]))]
    return sorted(lines, key=lambda value: (float(value[0]["top"]), min(float(word["x0"]) for word in value)))


def table_rows(found, page):
    """Represent only observed rectangles; None denotes coverage, not a blank anchor."""
    xs = sorted({coordinate for cell in found.cells for coordinate in (cell[0], cell[2])})
    ys = sorted({coordinate for cell in found.cells for coordinate in (cell[1], cell[3])})
    rows = [[] for _ in range(len(ys) - 1)]
    extracted = found.extract()
    for r, row in enumerate(found.rows):
        for c, box in enumerate(row.cells):
            if box is None:
                continue
            top, left = ys.index(box[1]), xs.index(box[0])
            text = extracted[r][c] or ""
            rows[top].append(dict(
                {"kind": "Text", "text": text} if text else {"kind": "Blank"},
                row=top, column=left, rowSpan=ys.index(box[3]) - top, columnSpan=xs.index(box[2]) - left,
                bounds=bounds(box, float(page.width), float(page.height)), geometry="Trusted"))
    return len(xs) - 1, rows


def png_candidate(element_id, bitmap):
    stream = io.BytesIO()
    bitmap.convert("RGBA").save(stream, format="PNG")
    return {"elementId": element_id, "pngBase64": base64.b64encode(stream.getvalue()).decode("ascii")}


def extract(input_path: str) -> dict[str, object]:
    sandbox_network = assert_network_denied()
    with open(input_path, "rb") as source:
        header = source.read(16)
    if re.match(rb"%PDF-(\d+\.\d+)", header) is None:
        raise ValueError("invalid_pdf_header")
    with warnings.catch_warnings(record=True) as observed:
        warnings.simplefilter("always")
        reader = PdfReader(input_path, strict=True)
        page_labels = reader.page_labels

    pages: list[dict[str, object]] = []
    elements: list[dict[str, object]] = []
    regions: list[dict[str, object]] = []
    rendered_pages: list[dict[str, object]] = []
    image_candidates = []
    prior_table: dict[str, object] | None = None

    with pdfplumber.open(input_path) as document:
        if len(document.pages) != len(reader.pages):
            raise ValueError("page_count_mismatch")
        for page_offset, page in enumerate(document.pages):
            page_index = page_offset + 1
            reading_order: list[str] = []
            table_bboxes: list[tuple[float, float, float, float]] = []
            table_reading_regions: list[tuple[float, str]] = []
            for table_offset, found in enumerate(page.find_tables()):
                columns, rows = table_rows(found, page)
                if not rows or not rows[0]:
                    continue
                table_bboxes.append(found.bbox)
                region_id = f"region-table-{page_index}-{table_offset + 1}"
                table_reading_regions.append((found.bbox[1], region_id))
                same_continuing_table = (
                    prior_table is not None
                    and prior_table["pageIndex"] == page_index - 1
                    and prior_table["header"] == [{k: v for k, v in cell.items() if k not in {"bounds", "geometry", "row"}} for cell in rows[0]]
                    and prior_table["element"]["table"]["columns"] == columns
                    and all(cell["rowSpan"] == 1 for cell in rows[0])
                )
                if same_continuing_table:
                    element = prior_table["element"]
                    rows = rows[1:]
                    row_offset = len(element["table"]["rows"])
                    for row in rows:
                        for cell in row:
                            cell["row"] = row_offset + cell["row"] - 1
                    element["table"]["rows"].extend(rows)
                    element["table"]["rowRegionIds"].extend(region_id for _ in rows)
                    element["textRuns"].extend(text_run(" | ".join(cell.get("text", "") for cell in row) or " ", region_id) for row in rows)
                else:
                    element = {
                        "id": f"element-table-{page_index}-{table_offset + 1}",
                        "kind": "Table",
                        "textRuns": [text_run(" | ".join(cell.get("text", "") for cell in row) or " ", region_id) for row in rows],
                        "regionIds": [],
                        "table": {
                            "columns": columns,
                            "rows": rows,
                            "rowRegionIds": [region_id for _ in rows],
                        },
                    }
                    elements.append(element)
                element["regionIds"].append(region_id)
                regions.append({
                    "id": region_id,
                    "elementId": element["id"],
                    "pageIndex": page_index,
                    "bounds": bounds(found.bbox, float(page.width), float(page.height)),
                    "geometry": "Trusted",
                })
                prior_table = {"pageIndex": page_index, "header": [{k: v for k, v in cell.items() if k not in {"bounds", "geometry", "row"}} for cell in element["table"]["rows"][0]], "element": element}

            extracted_words = searchable_words(page, reader.pages[page_offset])
            words = [dict(word, _sequence=sequence) for sequence, word in enumerate(extracted_words)
                     if not any(overlaps(word, bbox) for bbox in table_bboxes)]
            line_regions: list[str] = []
            for line_offset, line in enumerate(ordered_lines(group_lines(words), float(page.width))):
                ordered_words = sorted(line, key=lambda item: int(item["_sequence"]))
                text = " ".join(str(word["text"]) for word in ordered_words)
                element_id = f"element-text-{page_index}-{line_offset + 1}"
                region_id = f"region-text-{page_index}-{line_offset + 1}"
                elements.append({
                    "id": element_id,
                    "kind": "Paragraph",
                    "textRuns": [text_run(text, region_id)],
                    "regionIds": [region_id],
                })
                bbox = (
                    min(float(word["x0"]) for word in line), min(float(word["top"]) for word in line),
                    max(float(word["x1"]) for word in line), max(float(word["bottom"]) for word in line),
                )
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": bounds(bbox, float(page.width), float(page.height)),
                    "geometry": "Trusted",
                })
                line_regions.append(region_id)
            reading_order.extend(line_regions)
            reading_order.extend(region_id for _, region_id in sorted(table_reading_regions))
            for image_offset, (key, embedded) in enumerate(reader.pages[page_offset].images.items(), start=1):
                element_id = f"element-image-{page_index}-{image_offset}"
                region_id = f"region-image-{page_index}-{image_offset}"
                bitmap = embedded.image
                if bitmap is None:
                    raise ValueError("embedded_image_unavailable")
                matches = [image for image in page.images if isinstance(key, str) and key == "/" + image["name"]]
                region_ids = []
                for occurrence, image in enumerate(matches or [None], start=1):
                    occurrence_id = region_id if occurrence == 1 else f"{region_id}-{occurrence}"
                    region = {"id": occurrence_id, "elementId": element_id, "pageIndex": page_index}
                    if image is not None:
                        region.update(bounds=bounds((image["x0"], image["top"], image["x1"], image["bottom"]),
                                                     float(page.width), float(page.height)), geometry="Trusted")
                    regions.append(region)
                    region_ids.append(occurrence_id)
                    reading_order.append(occurrence_id)
                elements.append({"id": element_id, "kind": "Image", "textRuns": [], "regionIds": region_ids,
                                 "image": {"source": "EmbeddedImage", "width": bitmap.width, "height": bitmap.height}})
                image_candidates.append(png_candidate(element_id, bitmap))
            if not words and not table_bboxes:
                # Load the native renderer only for pages needing raster fallback.
                import pypdfium2 as pdfium

                rendered = pdfium.PdfDocument(input_path)[page_offset].render(scale=1)
                bitmap = rendered.to_pil()
                pixel_sha256 = hashlib.sha256(bitmap.tobytes()).hexdigest()
                element_id = f"element-rendered-page-{page_index}"
                region_id = f"region-rendered-page-{page_index}"
                elements.append({
                    "id": element_id,
                    "kind": "Image",
                    "textRuns": [],
                    "regionIds": [region_id],
                    "image": {
                        "source": "RenderedPage",
                        "width": bitmap.width,
                        "height": bitmap.height,
                    },
                })
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": {"x": 0, "y": 0, "width": float(page.width), "height": float(page.height)},
                    "geometry": "Trusted",
                })
                reading_order.append(region_id)
                image_candidates.append(png_candidate(element_id, bitmap))
                rendered_pages.append({
                    "pageIndex": page_index,
                    "width": bitmap.width,
                    "height": bitmap.height,
                    "pixelSha256": pixel_sha256,
                })
            pages.append({
                "index": page_index,
                "label": page_labels[page_offset] if page_offset < len(page_labels) else str(page_index),
                "width": float(page.width),
                "height": float(page.height),
                "readingOrder": reading_order,
            })

    return {
        "schemaVersion": "digital-pdf-extraction-evidence-v1",
        "documentIr": {"schemaVersion": "document-ir-v3", "pages": pages, "elements": elements, "regions": regions, "relations": []},
        "warnings": [warning.category.__name__ for warning in observed],
        "adapter": {
            "pypdf": "5.9.0",
            "pdfplumber": pdfplumber.__version__,
            "pypdfium2": installed_version("pypdfium2"),
        },
        "renderedPages": rendered_pages,
        "imageCandidates": image_candidates,
        "sandboxNetwork": sandbox_network,
    }


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(64)
    with open(sys.argv[2], "w", encoding="utf-8") as destination:
        json.dump(extract(sys.argv[1]), destination, ensure_ascii=False, separators=(",", ":"))
