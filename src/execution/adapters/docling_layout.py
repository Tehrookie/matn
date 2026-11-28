import hashlib
import json
import math
import sys
from importlib.metadata import version
from pathlib import Path
from platform import machine
from typing import Any

from pypdf import PdfReader

from adapter_common import assert_network_denied, text_direction, text_language


ADAPTER_ID = "docling-layout"
ADAPTER_REVISION = "docling-layout-adapter-v1"
NORMALIZER_REVISION = "docling-layout-normalizer-v1"
DOCLING_VERSION = "2.126.0"
TORCH_VERSION = "2.9.1+cpu"
TORCHVISION_VERSION = "0.24.1" if machine() == "aarch64" else "0.24.1+cpu"
LAYOUT_MODEL = "docling-layout-heron-v1"
TABLE_MODEL = "tableformer-accurate-v1"
MODEL_TREE_SHA256 = "594924aeedaee087edbe3a0971fc0d968049240391cddcad81f755bc156ce4d2"
MODEL_ROOT = Path("/opt/docling-models")


def model_tree_sha256() -> str:
    digest = hashlib.sha256()
    files = sorted(path for path in MODEL_ROOT.rglob("*") if path.is_file() and path.name != "MANIFEST.sha256")
    if not files:
        raise RuntimeError("docling_model_integrity_failed")
    for path in files:
        relative = path.relative_to(MODEL_ROOT).as_posix().encode("utf-8")
        digest.update(len(relative).to_bytes(4, "big"))
        digest.update(relative)
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
    return digest.hexdigest()


def assert_pinned_runtime() -> str:
    if version("docling") != DOCLING_VERSION:
        raise RuntimeError("docling_runtime_version_mismatch")
    if version("torch") != TORCH_VERSION or version("torchvision") != TORCHVISION_VERSION:
        raise RuntimeError("docling_runtime_version_mismatch")
    expected = (MODEL_ROOT / "MANIFEST.sha256").read_text(encoding="ascii").strip()
    observed = model_tree_sha256()
    if expected != MODEL_TREE_SHA256 or observed != MODEL_TREE_SHA256:
        raise RuntimeError("docling_model_integrity_failed")
    return observed


def json_safe(value: object) -> object:
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {key: json_safe(entry) for key, entry in value.items()}
    if isinstance(value, list):
        return [json_safe(entry) for entry in value]
    return value


def ref_path(value: object) -> str | None:
    if isinstance(value, dict) and isinstance(value.get("$ref"), str):
        return value["$ref"]
    return value if isinstance(value, str) and value.startswith("#/") else None


def resolve_ref(document: dict[str, object], reference: str) -> dict[str, object] | None:
    value: object = document
    for part in reference.removeprefix("#/").split("/"):
        if isinstance(value, dict):
            value = value.get(part)
        elif isinstance(value, list) and part.isdigit() and int(part) < len(value):
            value = value[int(part)]
        else:
            return None
    return value if isinstance(value, dict) else None


def item_text(item: dict[str, object]) -> str:
    for key in ("text", "orig"):
        value = item.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def table_rows(item: dict[str, object]) -> list[list[str]]:
    data = item.get("data")
    if not isinstance(data, dict):
        return []
    rows = data.get("num_rows")
    columns = data.get("num_cols")
    cells = data.get("table_cells")
    if not isinstance(rows, int) or rows < 1 or not isinstance(columns, int) or columns < 1 or not isinstance(cells, list):
        return []
    grid = [["" for _ in range(columns)] for _ in range(rows)]
    for cell in cells:
        if not isinstance(cell, dict) or not isinstance(cell.get("text"), str):
            continue
        row = cell.get("start_row_offset_idx")
        column = cell.get("start_col_offset_idx")
        row_end = cell.get("end_row_offset_idx", row + 1 if isinstance(row, int) else None)
        column_end = cell.get("end_col_offset_idx", column + 1 if isinstance(column, int) else None)
        if not all(isinstance(value, int) for value in (row, column, row_end, column_end)):
            continue
        for row_index in range(max(0, row), min(rows, row_end)):
            for column_index in range(max(0, column), min(columns, column_end)):
                grid[row_index][column_index] = cell["text"].strip()
    return grid


def region_bounds(provenance: dict[str, object], page_width: float, page_height: float) -> dict[str, float] | None:
    bbox = provenance.get("bbox")
    if not isinstance(bbox, dict):
        return None
    values = [bbox.get(key) for key in ("l", "t", "r", "b")]
    if not all(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) for value in values):
        return None
    left, top, right, bottom = (float(value) for value in values)
    if str(bbox.get("coord_origin", "BOTTOMLEFT")).upper().endswith("BOTTOMLEFT"):
        top, bottom = page_height - top, page_height - bottom
    x0, x1 = sorted((left, right))
    y0, y1 = sorted((top, bottom))
    x0, x1 = max(0.0, min(x0, page_width)), max(0.0, min(x1, page_width))
    y0, y1 = max(0.0, min(y0, page_height)), max(0.0, min(y1, page_height))
    if x1 <= x0 or y1 <= y0:
        return None
    return {"x": x0, "y": y0, "width": x1 - x0, "height": y1 - y0}


def semantic_kind(label: str) -> str:
    if label in {"title", "section_header"}:
        return "Heading"
    if label in {"text", "paragraph", "list_item", "caption", "footnote", "page_header", "page_footer", "reference"}:
        return "Paragraph"
    if label in {"table", "document_index"}:
        return "Table"
    if label in {"picture", "chart"}:
        return "Image"
    return "Unknown"


def normalize_docling_document(
    document: dict[str, object],
    page_labels: list[str],
) -> tuple[dict[str, object], list[str]]:
    raw_pages = document.get("pages")
    if not isinstance(raw_pages, dict) or not raw_pages:
        raise ValueError("docling_result_invalid")
    pages: list[dict[str, object]] = []
    page_dimensions: dict[int, tuple[float, float]] = {}
    for page_index in range(1, len(raw_pages) + 1):
        raw_page = raw_pages.get(str(page_index), raw_pages.get(page_index))
        size = raw_page.get("size") if isinstance(raw_page, dict) else None
        if not isinstance(size, dict):
            raise ValueError("docling_result_invalid")
        width, height = size.get("width"), size.get("height")
        if not isinstance(width, (int, float)) or not isinstance(height, (int, float)) or width <= 0 or height <= 0:
            raise ValueError("docling_result_invalid")
        page_dimensions[page_index] = (float(width), float(height))
        pages.append({
            "index": page_index,
            "label": page_labels[page_index - 1] if page_index <= len(page_labels) else str(page_index),
            "width": float(width),
            "height": float(height),
            "readingOrder": [],
        })

    elements: list[dict[str, object]] = []
    regions: list[dict[str, object]] = []
    warnings: list[str] = []
    visited: set[str] = set()

    def visit(node: object) -> None:
        reference = ref_path(node)
        item = resolve_ref(document, reference) if reference is not None else node if isinstance(node, dict) else None
        if item is None:
            return
        item_ref = reference or (item.get("self_ref") if isinstance(item.get("self_ref"), str) else None)
        children = item.get("children")
        if item_ref is None or item_ref in visited:
            if isinstance(children, list):
                for child in children:
                    visit(child)
            return
        visited.add(item_ref)
        raw_label = item.get("label")
        label = str(raw_label) if raw_label is not None else ""
        kind = semantic_kind(label)
        provenance = item.get("prov")
        text = item_text(item)
        rows = table_rows(item) if kind == "Table" else []
        item_regions: list[tuple[str, int, dict[str, float]]] = []
        if isinstance(provenance, list):
            for provenance_offset, raw_provenance in enumerate(provenance, start=1):
                if not isinstance(raw_provenance, dict) or not isinstance(raw_provenance.get("page_no"), int):
                    continue
                page_index = raw_provenance["page_no"]
                dimensions = page_dimensions.get(page_index)
                if dimensions is None:
                    continue
                bounds = region_bounds(raw_provenance, *dimensions)
                if bounds is not None:
                    item_regions.append((f"region-docling-{len(elements) + 1}-{provenance_offset}", page_index, bounds))
        if item_regions and (kind == "Image" or text or rows):
            element_id = f"element-docling-{len(elements) + 1}"
            region_ids = [region_id for region_id, _, _ in item_regions]
            text_runs: list[dict[str, object]] = []
            text_values = [" | ".join(row) for row in rows] if rows else ([text] if text else [])
            for offset, value in enumerate(text_values):
                region_id = region_ids[min(offset, len(region_ids) - 1)]
                run: dict[str, object] = {
                    "text": value,
                    "source": "EmbeddedText",
                    "regionId": region_id,
                    "direction": text_direction(value),
                }
                language = text_language(value)
                if language is not None:
                    run["language"] = language
                text_runs.append(run)
            element: dict[str, object] = {
                "id": element_id,
                "kind": kind,
                "textRuns": text_runs,
                "regionIds": region_ids,
            }
            if kind == "Table":
                if not rows:
                    kind = "Unknown"
                    element["kind"] = kind
                    element["typeHint"] = {"value": label, "source": "Docling"}
                    warnings.append("docling_unknown_element")
                else:
                    element["table"] = {
                        "columns": len(rows[0]),
                        "rows": rows,
                        "rowRegionIds": [region_ids[min(index, len(region_ids) - 1)] for index in range(len(rows))],
                    }
            elif kind == "Image":
                first_bounds = item_regions[0][2]
                element["image"] = {
                    "source": "EmbeddedImage",
                    "width": first_bounds["width"],
                    "height": first_bounds["height"],
                }
            elif kind == "Unknown":
                element["typeHint"] = {
                    "value": label,
                    "source": "Docling",
                }
                warnings.append("docling_unknown_element")
            elements.append(element)
            for region_id, page_index, bounds in item_regions:
                regions.append({
                    "id": region_id,
                    "elementId": element_id,
                    "pageIndex": page_index,
                    "bounds": bounds,
                    "geometry": "Trusted",
                })
                pages[page_index - 1]["readingOrder"].append(region_id)
        elif kind == "Unknown" and label:
            warnings.append("docling_unknown_element_without_region")
        if isinstance(children, list):
            for child in children:
                visit(child)

    body = document.get("body")
    body_children = body.get("children") if isinstance(body, dict) else None
    if not isinstance(body_children, list):
        raise ValueError("docling_result_invalid")
    for child in body_children:
        visit(child)
    if not elements or not regions:
        raise ValueError("docling_result_invalid")
    return {
        "schemaVersion": "document-ir-v1",
        "pages": pages,
        "elements": elements,
        "regions": regions,
    }, sorted(set(warnings))


def run_docling(input_path: str) -> dict[str, object]:
    model_sha256 = assert_pinned_runtime()
    sandbox_network = assert_network_denied()
    from docling.datamodel.accelerator_options import AcceleratorDevice, AcceleratorOptions
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions, TableFormerMode
    from docling.document_converter import DocumentConverter, PdfFormatOption

    options = PdfPipelineOptions(
        artifacts_path=MODEL_ROOT,
        do_ocr=False,
        do_table_structure=True,
        enable_remote_services=False,
        allow_external_plugins=False,
        accelerator_options=AcceleratorOptions(num_threads=2, device=AcceleratorDevice.CPU),
    )
    options.table_structure_options.mode = TableFormerMode.ACCURATE
    converter = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=options)})
    result = converter.convert(input_path, max_num_pages=100, max_file_size=50 * 1024 * 1024)
    if str(result.status).lower().split(".")[-1] not in {"success", "partial_success"}:
        raise ValueError("docling_conversion_failed")
    document = result.document.export_to_dict()
    confidence = json_safe(result.confidence.model_dump(mode="json")) if result.confidence is not None else {}
    reader = PdfReader(input_path, strict=True)
    normalized, warnings = normalize_docling_document(document, reader.page_labels)
    if str(result.status).lower().split(".")[-1] == "partial_success":
        warnings.append("docling_partial_conversion")
    return {
        "schemaVersion": "docling-layout-evidence-v1",
        "documentIr": normalized,
        "warnings": sorted(set(warnings)),
        "adapter": {
            "id": ADAPTER_ID,
            "revision": ADAPTER_REVISION,
            "packageVersion": DOCLING_VERSION,
            "runtimePackages": {
                "torch": TORCH_VERSION,
                "torchvision": TORCHVISION_VERSION,
            },
        },
        "models": {
            "layout": LAYOUT_MODEL,
            "tableStructure": TABLE_MODEL,
            "artifactTreeSha256": model_sha256,
        },
        "normalizer": {"revision": NORMALIZER_REVISION},
        "confidence": confidence,
        "providerDocument": json_safe(document),
        "providerErrorCount": len(result.errors),
        "sandboxNetwork": sandbox_network,
    }


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--runtime-probe":
        print(f"{DOCLING_VERSION}|{TORCH_VERSION}|{TORCHVISION_VERSION}|{assert_pinned_runtime()}")
        raise SystemExit(0)
    if len(sys.argv) != 3:
        raise SystemExit(64)
    with open(sys.argv[2], "w", encoding="utf-8") as destination:
        json.dump(
            run_docling(sys.argv[1]),
            destination,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
        )
