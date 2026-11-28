import hashlib
import io
import json
import math
import os
import re
import sys
import warnings
from importlib.metadata import version
from pathlib import Path
from platform import machine
from typing import Any

import numpy as np
from pypdf import PdfReader
import pypdfium2 as pdfium

from adapter_common import assert_network_denied, text_direction, text_language


ADAPTER_ID = "pp-structurev3"
ADAPTER_REVISION = "pp-structurev3-adapter-v1"
NORMALIZER_REVISION = "pp-structurev3-normalizer-v1"
PADDLEOCR_VERSION = "3.7.0"
PADDLEPADDLE_VERSION = "3.3.0"
PADDLEX_VERSION = "3.7.2"

LAYOUT_MODEL = "PicoDet-S_layout_17cls"
TABLE_MODEL = "SLANet_plus"
DETECTION_MODEL = "PP-OCRv5_mobile_det"
RECOGNITION_MODEL = "arabic_PP-OCRv5_mobile_rec"

MODEL_ROOT = Path("/opt/paddle-models")
LAYOUT_ARCHIVE = MODEL_ROOT / "PicoDet-S_layout_17cls_infer.tar"
TABLE_ARCHIVE = MODEL_ROOT / "SLANet_plus_infer.tar"
DETECTION_ARCHIVE = MODEL_ROOT / "PP-OCRv5_mobile_det_infer.tar"
RECOGNITION_ARCHIVE = MODEL_ROOT / "arabic_PP-OCRv5_mobile_rec_infer.tar"

LAYOUT_MODEL_DIRECTORY = MODEL_ROOT / "PicoDet-S_layout_17cls_infer"
TABLE_MODEL_DIRECTORY = MODEL_ROOT / "SLANet_plus_infer"
DETECTION_MODEL_DIRECTORY = MODEL_ROOT / "PP-OCRv5_mobile_det_infer"
RECOGNITION_MODEL_DIRECTORY = MODEL_ROOT / "arabic_PP-OCRv5_mobile_rec_infer"

LAYOUT_MODEL_SHA256 = "6c18f8ed53770f2913d9558f1237f95a7103ab8d819e70f3d6f447937c9d2e50"
TABLE_MODEL_SHA256 = "68526c5c6573a8a17cdc14805e026f11c2545e42d89a1317bb58d3e1e4b58318"
DETECTION_MODEL_SHA256 = "50446e5d01ac2a73d5319c89513281f6578414c888c602f9af13f93feefffc58"
RECOGNITION_MODEL_SHA256 = "a25c1f96cd0cda485b942851b5afb4a95bc4041a56c295bb4439190d53ee0a14"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def assert_pinned_runtime() -> None:
    if (
        version("paddlepaddle") != PADDLEPADDLE_VERSION
        or version("paddleocr") != PADDLEOCR_VERSION
        or version("paddlex") != PADDLEX_VERSION
    ):
        raise RuntimeError("pp_structure_runtime_version_mismatch")
    if (
        not LAYOUT_MODEL_DIRECTORY.is_dir()
        or not TABLE_MODEL_DIRECTORY.is_dir()
        or not DETECTION_MODEL_DIRECTORY.is_dir()
        or not RECOGNITION_MODEL_DIRECTORY.is_dir()
        or sha256_file(LAYOUT_ARCHIVE) != LAYOUT_MODEL_SHA256
        or sha256_file(TABLE_ARCHIVE) != TABLE_MODEL_SHA256
        or sha256_file(DETECTION_ARCHIVE) != DETECTION_MODEL_SHA256
        or sha256_file(RECOGNITION_ARCHIVE) != RECOGNITION_MODEL_SHA256
    ):
        raise RuntimeError("pp_structure_model_integrity_failed")


def json_safe(value: object) -> object:
    if isinstance(value, np.ndarray):
        return json_safe(value.tolist())
    if isinstance(value, np.generic):
        return json_safe(value.item())
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {str(key): json_safe(entry) for key, entry in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(entry) for entry in value]
    return value


def prediction_document(prediction: object) -> dict[str, Any]:
    value: object = prediction
    serialized = getattr(prediction, "json", None)
    if callable(serialized):
        serialized = serialized()
    if serialized is not None:
        value = serialized
    if isinstance(value, str):
        value = json.loads(value)
    value = json_safe(value)
    if not isinstance(value, dict):
        raise ValueError("pp_structure_result_invalid")
    return value


def result_mapping(prediction: object) -> dict[str, Any]:
    value = prediction_document(prediction)
    nested = value.get("res")
    if isinstance(nested, dict):
        return nested
    return value


def finite_number(value: object) -> float:
    if isinstance(value, (bool, np.bool_)) or not isinstance(value, (int, float, np.number)):
        raise ValueError("pp_structure_result_invalid")
    num = float(value)
    if not math.isfinite(num):
        raise ValueError("pp_structure_result_invalid")
    return num


def polygon_bounds(value: object, max_width: float, max_height: float) -> dict[str, float]:
    if isinstance(value, np.ndarray):
        value = value.tolist()
    if not isinstance(value, (list, tuple)) or len(value) < 4:
        raise ValueError("pp_structure_result_invalid")
    points: list[tuple[float, float]] = []
    if len(value) == 4 and not isinstance(value[0], (list, tuple, np.ndarray)):
        # Box format: [x0, y0, x1, y1]
        x0, y0, x1, y1 = finite_number(value[0]), finite_number(value[1]), finite_number(value[2]), finite_number(value[3])
        points = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    elif len(value) == 8 and not isinstance(value[0], (list, tuple, np.ndarray)):
        # 8 coordinates: [x0, y0, x1, y1, x2, y2, x3, y3]
        for idx in range(0, 8, 2):
            points.append((finite_number(value[idx]), finite_number(value[idx + 1])))
    else:
        for point in value:
            if isinstance(point, np.ndarray):
                point = point.tolist()
            if not isinstance(point, (list, tuple)) or len(point) != 2:
                raise ValueError("pp_structure_result_invalid")
            points.append((finite_number(point[0]), finite_number(point[1])))
    left = min(p[0] for p in points)
    right = max(p[0] for p in points)
    top = min(p[1] for p in points)
    bottom = max(p[1] for p in points)
    if right <= left or bottom <= top:
        raise ValueError("pp_structure_result_invalid")
    clamped_left = max(0.0, min(left, max_width))
    clamped_top = max(0.0, min(top, max_height))
    clamped_right = max(0.0, min(right, max_width))
    clamped_bottom = max(0.0, min(bottom, max_height))
    width = max(0.0, clamped_right - clamped_left)
    height = max(0.0, clamped_bottom - clamped_top)
    if width <= 0 or height <= 0:
        raise ValueError("pp_structure_result_invalid")
    return {"x": round(clamped_left, 2), "y": round(clamped_top, 2), "width": round(width, 2), "height": round(height, 2)}


def scale_polygon(value: object, offset_x: float, offset_y: float, scale_x: float, scale_y: float) -> object:
    if isinstance(value, np.ndarray):
        value = value.tolist()
    if not isinstance(value, (list, tuple)):
        raise ValueError("pp_structure_result_invalid")
    if value and isinstance(value[0], (list, tuple, np.ndarray)):
        if any(
            not isinstance(point, (list, tuple, np.ndarray)) or len(point) != 2
            for point in value
        ):
            raise ValueError("pp_structure_result_invalid")
        return [
            [(finite_number(point[0]) + offset_x) * scale_x, (finite_number(point[1]) + offset_y) * scale_y]
            for point in value
        ]
    return [
        (finite_number(coordinate) + (offset_x if index % 2 == 0 else offset_y))
        * (scale_x if index % 2 == 0 else scale_y)
        for index, coordinate in enumerate(value)
    ]


def union_bounds(values: list[dict[str, float]]) -> dict[str, float]:
    if not values:
        raise ValueError("pp_structure_result_invalid")
    left = min(value["x"] for value in values)
    top = min(value["y"] for value in values)
    right = max(value["x"] + value["width"] for value in values)
    bottom = max(value["y"] + value["height"] for value in values)
    return {
        "x": round(left, 2),
        "y": round(top, 2),
        "width": round(right - left, 2),
        "height": round(bottom - top, 2),
    }


def parse_table_structure(structure_tokens: object) -> tuple[int, int, list[dict[str, int]]] | None:
    if not isinstance(structure_tokens, list) or any(not isinstance(token, str) for token in structure_tokens):
        return None
    rows: list[list[dict[str, int]]] = []
    current_row: list[dict[str, int]] | None = None
    for token in structure_tokens:
        if token == "<tr>":
            if current_row is not None:
                return None
            current_row = []
        elif token == "</tr>":
            if current_row is None:
                return None
            rows.append(current_row)
            current_row = None
        elif token.startswith("<td") or token.startswith("<th"):
            if current_row is None:
                return None
            spans: dict[str, int] = {}
            for attribute in ("colspan", "rowspan"):
                if attribute not in token:
                    spans[attribute] = 1
                    continue
                matches = re.findall(rf'\b{attribute}="([^"]*)"', token)
                if len(matches) != 1 or re.fullmatch(r"[1-9]\d*", matches[0]) is None:
                    return None
                spans[attribute] = int(matches[0])
            current_row.append({"colspan": spans["colspan"], "rowspan": spans["rowspan"]})

    if current_row is not None or not rows:
        return None

    occupied: dict[tuple[int, int], bool] = {}
    max_cols = 0
    cell_idx = 0
    cell_metadata: list[dict[str, int]] = []

    for r_idx, r in enumerate(rows):
        c_idx = 0
        for cell in r:
            while (r_idx, c_idx) in occupied:
                c_idx += 1
            cs = cell["colspan"]
            rs = cell["rowspan"]
            if r_idx + rs > len(rows):
                return None
            for dr in range(rs):
                for dc in range(cs):
                    occupied[(r_idx + dr, c_idx + dc)] = True
            cell_metadata.append({
                "cellIndex": cell_idx,
                "row": r_idx,
                "col": c_idx,
                "colspan": cs,
                "rowspan": rs,
            })
            cell_idx += 1
            c_idx += cs
            if c_idx > max_cols:
                max_cols = c_idx

    num_rows = len(rows)
    if (
        max_cols < 1
        or not cell_metadata
        or any((row_index, column_index) not in occupied for row_index in range(num_rows) for column_index in range(max_cols))
    ):
        return None
    return max_cols, num_rows, cell_metadata


def validated_table_structure(
    structure_tokens: object,
    cell_boxes: object,
) -> tuple[int, int, list[dict[str, int]]] | None:
    parsed_table = parse_table_structure(structure_tokens)
    if (
        parsed_table is None
        or not isinstance(cell_boxes, (list, tuple, np.ndarray))
        or len(cell_boxes) != len(parsed_table[2])
    ):
        return None
    return parsed_table


def build_text_run(text: str, region_id: str | None = None, score: float | None = None) -> dict[str, object]:
    clean = text.strip()
    if not clean:
        clean = " "
    run: dict[str, object] = {
        "text": clean,
        "source": "OCR",
        "direction": text_direction(clean),
    }
    if region_id is not None:
        run["regionId"] = region_id
    detected_language = text_language(clean)
    if detected_language is not None:
        run["language"] = detected_language
    if score is not None:
        confidence = round(finite_number(score), 4)
        if 0 <= confidence <= 1:
            run["confidence"] = {
                "kind": "Provider-reported",
                "value": confidence,
            }
    return run


def extract(input_path: str) -> dict[str, object]:
    sandbox_network = assert_network_denied()
    assert_pinned_runtime()

    with open(input_path, "rb") as source:
        header = source.read(16)
    if re.match(rb"%PDF-(\d+\.\d+)", header) is None:
        raise ValueError("invalid_pdf_header")

    with warnings.catch_warnings(record=True) as observed:
        warnings.simplefilter("always")
        reader = PdfReader(input_path, strict=True)
        page_labels = reader.page_labels

    doc = pdfium.PdfDocument(input_path)
    if len(doc) != len(reader.pages):
        raise ValueError("page_count_mismatch")

    # Disable PaddleX dependency check for optional OCR dependencies
    import paddlex.utils.deps
    paddlex.utils.deps.is_extra_available = lambda x: True

    from paddleocr._pipelines.pp_structurev3 import PPStructureV3
    import paddlex

    # Both Arm Paddle predictors need a single CPU thread for stable inference.
    arm = machine() == "aarch64"
    engine = PPStructureV3(
        layout_detection_model_name=LAYOUT_MODEL,
        layout_detection_model_dir=str(LAYOUT_MODEL_DIRECTORY),
        text_detection_model_name=DETECTION_MODEL,
        text_detection_model_dir=str(DETECTION_MODEL_DIRECTORY),
        text_recognition_model_name=RECOGNITION_MODEL,
        text_recognition_model_dir=str(RECOGNITION_MODEL_DIRECTORY),
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False,
        use_seal_recognition=False,
        use_formula_recognition=False,
        use_chart_recognition=False,
        use_region_detection=False,
        use_table_recognition=False,
        device="cpu",
        enable_mkldnn=False,
        **({"cpu_threads": 1} if arm else {}),
    )

    table_engine = paddlex.create_model(
        TABLE_MODEL,
        model_dir=str(TABLE_MODEL_DIRECTORY),
        device="cpu",
        enable_mkldnn=False,
        **({"engine_config": {"cpu_threads": 1, "run_mode": "paddle"}} if arm else {}),
    )

    pages: list[dict[str, object]] = []
    elements: list[dict[str, object]] = []
    regions: list[dict[str, object]] = []
    normalization_warnings: list[str] = []
    provider_pages: list[dict[str, object]] = []

    for page_offset in range(len(doc)):
        page_index = page_offset + 1
        pdf_page = reader.pages[page_offset]
        pdf_width = float(pdf_page.mediabox.width)
        pdf_height = float(pdf_page.mediabox.height)

        rendered_page = doc[page_offset].render(scale=1.0)
        bitmap = rendered_page.to_pil().convert("RGB")
        img_width, img_height = bitmap.size
        scale_x = pdf_width / float(img_width)
        scale_y = pdf_height / float(img_height)

        # Run PPStructureV3 layout and text detection
        predictions = list(engine.predict(np.array(bitmap)))
        if len(predictions) != 1:
            raise ValueError("pp_structure_result_invalid")
        provider_prediction = prediction_document(predictions[0])
        pred = result_mapping(provider_prediction)
        provider_page: dict[str, object] = {
            "pageIndex": page_index,
            "ppStructure": provider_prediction,
            "tableStructure": [],
        }
        provider_pages.append(provider_page)

        layout_boxes = pred.get("layout_det_res", {}).get("boxes", [])
        overall_ocr = pred.get("overall_ocr_res", {})
        ocr_texts = overall_ocr.get("rec_texts", [])
        ocr_scores = overall_ocr.get("rec_scores", [])
        ocr_polys = overall_ocr.get("rec_polys", [])
        if len(ocr_texts) != len(ocr_scores) or len(ocr_texts) != len(ocr_polys):
            raise ValueError("pp_structure_result_invalid")

        # Associate OCR text lines with bounding boxes
        ocr_lines: list[dict[str, Any]] = []
        for text, score, poly in zip(ocr_texts, ocr_scores, ocr_polys):
            if not isinstance(text, str) or not text.strip():
                continue
            poly_scaled = [[finite_number(pt[0]) * scale_x, finite_number(pt[1]) * scale_y] for pt in poly]
            ocr_lines.append({
                "text": text.strip(),
                "score": finite_number(score),
                "poly": poly_scaled,
                "bounds": polygon_bounds(poly_scaled, pdf_width, pdf_height),
            })

        page_reading_order: list[str] = []

        # Sort layout blocks top to bottom
        sorted_blocks = sorted(
            layout_boxes,
            key=lambda b: (
                finite_number(b.get("coordinate", [0, 0, 0, 0])[1]),
                finite_number(b.get("coordinate", [0, 0, 0, 0])[0]),
            ),
        )

        # Process each layout block
        for block_offset, block in enumerate(sorted_blocks):
            label = str(block.get("label", "text"))
            score = finite_number(block.get("score", 1.0))
            coord = block.get("coordinate", [0, 0, 0, 0])
            coord_scaled = [
                finite_number(coord[0]) * scale_x,
                finite_number(coord[1]) * scale_y,
                finite_number(coord[2]) * scale_x,
                finite_number(coord[3]) * scale_y,
            ]
            block_bounds = polygon_bounds(coord_scaled, pdf_width, pdf_height)

            element_id = f"element-{page_index}-{block_offset + 1}"
            region_id = f"region-{page_index}-{block_offset + 1}"

            # Intersecting OCR lines for this block
            intersecting_lines = [
                line for line in ocr_lines
                if not (
                    line["bounds"]["x"] + line["bounds"]["width"] < block_bounds["x"]
                    or line["bounds"]["x"] > block_bounds["x"] + block_bounds["width"]
                    or line["bounds"]["y"] + line["bounds"]["height"] < block_bounds["y"]
                    or line["bounds"]["y"] > block_bounds["y"] + block_bounds["height"]
                )
            ]

            if label in {"doc_title", "paragraph_title"}:
                kind = "Heading"
                if not intersecting_lines:
                    raise ValueError("pp_structure_result_invalid")
                runs = [
                    build_text_run(line["text"], region_id, line["score"])
                    for line in intersecting_lines
                ]
                elements.append({
                    "id": element_id,
                    "kind": kind,
                    "textRuns": runs,
                    "regionIds": [region_id],
                })
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": block_bounds,
                    "geometry": "Trusted",
                })
                page_reading_order.append(region_id)

            elif label in {"text", "abstract", "content"}:
                kind = "Paragraph"
                if not intersecting_lines:
                    raise ValueError("pp_structure_result_invalid")
                runs = [
                    build_text_run(line["text"], region_id, line["score"])
                    for line in intersecting_lines
                ]
                elements.append({
                    "id": element_id,
                    "kind": kind,
                    "textRuns": runs,
                    "regionIds": [region_id],
                })
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": block_bounds,
                    "geometry": "Trusted",
                })
                page_reading_order.append(region_id)

            elif label == "table":
                kind = "Table"
                # Crop table image for SLANet_plus
                crop_box = (
                    max(0, int(finite_number(coord[0]))),
                    max(0, int(finite_number(coord[1]))),
                    min(img_width, int(finite_number(coord[2]))),
                    min(img_height, int(finite_number(coord[3]))),
                )
                if crop_box[2] > crop_box[0] and crop_box[3] > crop_box[1]:
                    table_img = bitmap.crop(crop_box)
                    table_preds = list(table_engine.predict(np.array(table_img)))
                    table_documents = [prediction_document(table_pred) for table_pred in table_preds]
                    provider_page["tableStructure"].append(table_documents)
                    table_prediction = result_mapping(table_documents[0]) if len(table_documents) == 1 else {}
                    structure_tokens = table_prediction.get("structure")
                    cell_boxes = table_prediction.get("bbox")
                else:
                    structure_tokens = None
                    cell_boxes = None

                parsed_table = validated_table_structure(structure_tokens, cell_boxes)
                if parsed_table is None:
                    if not intersecting_lines:
                        raise ValueError("pp_structure_result_invalid")
                    runs = [build_text_run(line["text"], region_id, line["score"]) for line in intersecting_lines]
                    elements.append({
                        "id": element_id,
                        "kind": "Unknown",
                        "textRuns": runs,
                        "regionIds": [region_id],
                        "typeHint": {"value": "table", "source": "pp-structurev3", "confidence": round(score, 4)},
                    })
                    regions.append({
                        "id": region_id,
                        "elementId": element_id,
                        "pageIndex": page_index,
                        "bounds": block_bounds,
                        "geometry": "Trusted",
                    })
                    page_reading_order.append(region_id)
                    normalization_warnings.append("ambiguous_table_preserved_as_unknown")
                    continue

                num_cols, num_rows, cell_metadata = parsed_table
                grid: list[list[str]] = [["" for _ in range(num_cols)] for _ in range(num_rows)]
                row_cell_bounds: list[list[dict[str, float]]] = [[] for _ in range(num_rows)]

                # Map cell boxes to table coords and assign text
                for cell in cell_metadata:
                    cell_index = cell["cellIndex"]
                    row_index = cell["row"]
                    column_index = cell["col"]
                    scaled_cell_box = scale_polygon(
                        cell_boxes[cell_index], crop_box[0], crop_box[1], scale_x, scale_y
                    )
                    cell_bounds = polygon_bounds(scaled_cell_box, pdf_width, pdf_height)
                    for covered_row in range(row_index, row_index + cell["rowspan"]):
                        row_cell_bounds[covered_row].append(cell_bounds)
                    cell_lines = [
                        line for line in ocr_lines
                        if not (
                            line["bounds"]["x"] + line["bounds"]["width"] < cell_bounds["x"]
                            or line["bounds"]["x"] > cell_bounds["x"] + cell_bounds["width"]
                            or line["bounds"]["y"] + line["bounds"]["height"] < cell_bounds["y"]
                            or line["bounds"]["y"] > cell_bounds["y"] + cell_bounds["height"]
                        )
                    ]
                    grid[row_index][column_index] = " ".join(line["text"] for line in cell_lines)

                if not any(any(cell.strip() for cell in row) for row in grid):
                    if not intersecting_lines:
                        raise ValueError("pp_structure_result_invalid")
                    runs = [build_text_run(line["text"], region_id, line["score"]) for line in intersecting_lines]
                    elements.append({
                        "id": element_id,
                        "kind": "Unknown",
                        "textRuns": runs,
                        "regionIds": [region_id],
                        "typeHint": {"value": "table", "source": "pp-structurev3", "confidence": round(score, 4)},
                    })
                    regions.append({
                        "id": region_id,
                        "elementId": element_id,
                        "pageIndex": page_index,
                        "bounds": block_bounds,
                        "geometry": "Trusted",
                    })
                    page_reading_order.append(region_id)
                    normalization_warnings.append("ambiguous_table_preserved_as_unknown")
                    continue

                row_region_ids: list[str] = []
                for r_idx in range(num_rows):
                    row_reg_id = f"region-{page_index}-{block_offset + 1}-row-{r_idx + 1}"
                    row_region_ids.append(row_reg_id)
                    regions.append({
                        "id": row_reg_id,
                        "elementId": element_id,
                        "pageIndex": page_index,
                        "bounds": union_bounds(row_cell_bounds[r_idx]),
                        "geometry": "Trusted",
                    })

                table_runs = [
                    build_text_run(" | ".join(row), row_reg_id)
                    for row, row_reg_id in zip(grid, row_region_ids)
                    if any(cell.strip() for cell in row)
                ]
                elements.append({
                    "id": element_id,
                    "kind": "Table",
                    "textRuns": table_runs,
                    "regionIds": row_region_ids,
                    "table": {
                        "columns": num_cols,
                        "rows": grid,
                        "rowRegionIds": row_region_ids,
                    },
                })
                page_reading_order.extend(row_region_ids)

            elif label in {"image", "figure"}:
                elements.append({
                    "id": element_id,
                    "kind": "Image",
                    "textRuns": [],
                    "regionIds": [region_id],
                    "image": {
                        "source": "RenderedPage",
                        "width": int(block_bounds["width"]),
                        "height": int(block_bounds["height"]),
                    },
                })
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": block_bounds,
                    "geometry": "Trusted",
                })
                page_reading_order.append(region_id)

            else:
                # Ambiguous or unsupported output -> Unknown with typeHint
                kind = "Unknown"
                if not intersecting_lines:
                    raise ValueError("pp_structure_result_invalid")
                runs = [
                    build_text_run(line["text"], region_id, line["score"])
                    for line in intersecting_lines
                ]
                elements.append({
                    "id": element_id,
                    "kind": kind,
                    "textRuns": runs,
                    "regionIds": [region_id],
                    "typeHint": {
                        "value": label,
                        "source": "pp-structurev3",
                        "confidence": round(score, 4),
                    },
                })
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": block_bounds,
                    "geometry": "Trusted",
                })
                page_reading_order.append(region_id)

        # If no layout blocks detected on this page, capture full page as rendered image or fallback
        if not sorted_blocks:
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
                    "sha256": pixel_sha256,
                },
            })
            regions.append({
                "id": region_id,
                "elementId": element_id,
                "pageIndex": page_index,
                "bounds": {"x": 0.0, "y": 0.0, "width": pdf_width, "height": pdf_height},
                "geometry": "Trusted",
            })
            page_reading_order.append(region_id)

        pages.append({
            "index": page_index,
            "label": page_labels[page_offset] if page_offset < len(page_labels) else str(page_index),
            "width": pdf_width,
            "height": pdf_height,
            "readingOrder": page_reading_order,
        })

    if not elements or not regions:
        raise ValueError("pp_structure_result_invalid")

    return {
        "schemaVersion": "digital-pdf-extraction-evidence-v1",
        "documentIr": {
            "schemaVersion": "document-ir-v1",
            "pages": pages,
            "elements": elements,
            "regions": regions,
        },
        "warnings": [warning.category.__name__ for warning in observed] + normalization_warnings,
        "adapter": {
            "id": ADAPTER_ID,
            "revision": ADAPTER_REVISION,
            "paddleocr": PADDLEOCR_VERSION,
            "paddlepaddle": PADDLEPADDLE_VERSION,
            "paddlex": PADDLEX_VERSION,
            "layoutModel": LAYOUT_MODEL,
            "layoutModelSha256": LAYOUT_MODEL_SHA256,
            "tableModel": TABLE_MODEL,
            "tableModelSha256": TABLE_MODEL_SHA256,
            "detectionModel": DETECTION_MODEL,
            "detectionModelSha256": DETECTION_MODEL_SHA256,
            "recognitionModel": RECOGNITION_MODEL,
            "recognitionModelSha256": RECOGNITION_MODEL_SHA256,
        },
        "normalizer": {"revision": NORMALIZER_REVISION},
        "providerDocument": {"pages": provider_pages},
        "sandboxNetwork": sandbox_network,
    }


if __name__ == "__main__":
    try:
        if len(sys.argv) == 2 and sys.argv[1] == "--runtime-probe":
            assert_pinned_runtime()
            print("|".join([
                PADDLEPADDLE_VERSION,
                PADDLEOCR_VERSION,
                PADDLEX_VERSION,
                LAYOUT_MODEL_SHA256,
                TABLE_MODEL_SHA256,
                DETECTION_MODEL_SHA256,
                RECOGNITION_MODEL_SHA256,
            ]))
        elif len(sys.argv) == 3:
            result = extract(sys.argv[1])
            with open(sys.argv[2], "w", encoding="utf-8") as destination:
                json.dump(result, destination, ensure_ascii=False, separators=(",", ":"))
        else:
            raise SystemExit(64)
    except (OSError, ValueError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(65) from error
