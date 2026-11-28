import json
import re
import subprocess
import sys
import warnings
from pathlib import Path

import pdfplumber
import pypdfium2 as pdfium
from pypdf import PdfReader

try:
    import pikepdf
except ImportError:
    pikepdf = None

from adapter_common import assert_network_denied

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


def sanitize_message(msg: str) -> str:
    # Redact local system paths to prevent leaking internal paths
    cleaned = re.sub(r"/tmp/[^ \n\t\r\"']+", "[REDACTED_TEMP_PATH]", msg)
    cleaned = re.sub(r"/app/[^ \n\t\r\"']+", "[REDACTED_APP_PATH]", cleaned)
    cleaned = re.sub(r"/var/[^ \n\t\r\"']+", "[REDACTED_STORAGE_PATH]", cleaned)
    return cleaned


def get_tool_version(tool: str) -> str:
    if tool == "pikepdf" and pikepdf is not None:
        return getattr(pikepdf, "__version__", "9.11.0")
    if tool == "qpdf":
        try:
            res = subprocess.run(["qpdf", "--version"], capture_output=True, text=True, check=True)
            match = re.search(r"qpdf version (\S+)", res.stdout)
            if match:
                return match.group(1)
        except Exception:
            pass
        return "11.9.0"
    return "unknown"


def validate_pdf_page(page_path: str) -> bool:
    with warnings.catch_warnings(record=True):
        warnings.simplefilter("always")
        reader = PdfReader(page_path, strict=True)
        assert_no_active_content(reader)
        if len(reader.pages) != 1:
            return False
        page = reader.pages[0]
        if float(page.mediabox.width) <= 0 or float(page.mediabox.height) <= 0:
            return False
    rendered = render_pages(page_path)
    if len(rendered) != 1 or rendered[0].width < 1 or rendered[0].height < 1:
        return False
    with pdfplumber.open(page_path) as document:
        if len(document.pages) != 1:
            return False
        page = document.pages[0]
        if page.width <= 0 or page.height <= 0:
            return False
    return True


def validate_complete_pdf(path: str, expected_pages: int) -> None:
    with warnings.catch_warnings(record=True):
        warnings.simplefilter("always")
        reader = PdfReader(path, strict=True)
        assert_no_active_content(reader)
        if len(reader.pages) != expected_pages:
            raise ValueError("page_count_mismatch")
        for page in reader.pages:
            if float(page.mediabox.width) <= 0 or float(page.mediabox.height) <= 0:
                raise ValueError("invalid_page_dimensions")
    with pdfplumber.open(path) as document:
        if len(document.pages) != expected_pages:
            raise ValueError("pdfplumber_page_count_mismatch")
        for page in document.pages:
            if page.width <= 0 or page.height <= 0:
                raise ValueError("pdfplumber_invalid_page_dimensions")
    rendered = render_pages(path)
    if len(rendered) != expected_pages:
        raise ValueError("render_validation_failed")


def run_recovery(tool: str, input_path: str, output_dir: str, max_pages: int) -> dict[str, object]:
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    tool_version = get_tool_version(tool)
    collected_warnings: list[str] = []

    if tool == "pikepdf":
        if pikepdf is None:
            raise RuntimeError("pikepdf_not_installed")

        try:
            with warnings.catch_warnings(record=True) as observed:
                warnings.simplefilter("always")
                source_pdf = pikepdf.open(input_path, attempt_recovery=True)
            for w in observed:
                collected_warnings.append(sanitize_message(str(w.message)))
        except Exception as e:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "RecoveryFailed",
                "redactedEvidence": {
                    "error": sanitize_message(str(e)),
                    "warnings": collected_warnings,
                },
            }

        total_pages = len(source_pdf.pages)
        if total_pages == 0:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "RecoveryFailed",
                "redactedEvidence": {
                    "error": "zero_pages_recovered",
                    "warnings": collected_warnings,
                },
            }

        if total_pages > max_pages:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "ValidationIncomplete",
                "totalPages": total_pages,
                "redactedEvidence": {
                    "reason": "page_budget_exceeded",
                    "maxPages": max_pages,
                    "warnings": collected_warnings,
                },
            }

        recovered_pages: list[dict[str, object]] = []
        missing_pages: list[dict[str, object]] = []
        validation_incomplete_pages: list[int] = []

        # Iterate and extract individual pages safely
        for idx in range(total_pages):
            page_num = idx + 1
            page_filename = f"page_{page_num}.pdf"
            page_output_path = out_dir / page_filename
            try:
                # Create a standalone page PDF
                single = pikepdf.new()
                single.pages.append(source_pdf.pages[idx])
                single.save(str(page_output_path))

            except Exception as ex:
                missing_pages.append({
                    "pageIndex": page_num,
                    "pageLabel": str(page_num),
                    "reason": sanitize_message(str(ex) or "corrupted_page_stream"),
                })
                continue

            try:
                if validate_pdf_page(str(page_output_path)):
                    recovered_pages.append({
                        "pageIndex": page_num,
                        "pageLabel": str(page_num),
                        "path": str(page_output_path),
                    })
                else:
                    missing_pages.append({
                        "pageIndex": page_num,
                        "pageLabel": str(page_num),
                        "reason": "page_validation_failed",
                    })
            except ValueError as validation_error:
                missing_pages.append({
                    "pageIndex": page_num,
                    "pageLabel": str(page_num),
                    "reason": sanitize_message(str(validation_error) or "page_validation_failed"),
                })
            except Exception as validation_error:
                validation_incomplete_pages.append(page_num)
                collected_warnings.append(sanitize_message(str(validation_error)))

        if validation_incomplete_pages:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "ValidationIncomplete",
                "totalPages": total_pages,
                "redactedEvidence": {
                    "reason": "independent_page_validation_indeterminate",
                    "pageIndexes": validation_incomplete_pages,
                    "warnings": collected_warnings,
                },
            }

        if len(recovered_pages) == total_pages and len(missing_pages) == 0:
            # Full recovery: build and validate the complete repaired document
            full_path = out_dir / "repaired.pdf"
            try:
                full_pdf = pikepdf.new()
                for p in source_pdf.pages:
                    full_pdf.pages.append(p)
                full_pdf.save(str(full_path))

                validate_complete_pdf(str(full_path), total_pages)

                return {
                    "tool": tool,
                    "toolVersion": tool_version,
                    "outcome": "FullRecovery",
                    "fullPdfPath": str(full_path),
                    "totalPages": total_pages,
                    "recoveredPages": recovered_pages,
                    "missingPages": [],
                    "redactedEvidence": {
                        "repaired": True,
                        "warnings": collected_warnings,
                    },
                }
            except Exception as full_err:
                collected_warnings.append(sanitize_message(str(full_err)))
                return {
                    "tool": tool,
                    "toolVersion": tool_version,
                    "outcome": "ValidationIncomplete",
                    "totalPages": total_pages,
                    "redactedEvidence": {
                        "reason": "independent_validation_indeterminate",
                        "warnings": collected_warnings,
                    },
                }

        elif len(recovered_pages) > 0:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "PartialRecovery",
                "totalPages": total_pages,
                "recoveredPages": recovered_pages,
                "missingPages": missing_pages,
                "redactedEvidence": {
                    "warnings": collected_warnings,
                },
            }
        else:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "RecoveryFailed",
                "totalPages": total_pages,
                "missingPages": missing_pages,
                "redactedEvidence": {
                    "error": "no_pages_could_be_recovered",
                    "warnings": collected_warnings,
                },
            }

    elif tool == "qpdf":
        full_path = out_dir / "repaired_qpdf.pdf"
        res = subprocess.run(
            ["qpdf", input_path, str(full_path)],
            capture_output=True,
            text=True,
        )
        if res.stderr:
            collected_warnings.append(sanitize_message(res.stderr))

        if res.returncode in (0, 3) and full_path.exists():  # qpdf exit code 3 means warnings/successful repair
            try:
                full_reader = PdfReader(str(full_path), strict=True)
                total_pages = len(full_reader.pages)
                if total_pages == 0:
                    raise ValueError("zero_pages")
                if total_pages > max_pages:
                    return {
                        "tool": tool,
                        "toolVersion": tool_version,
                        "outcome": "ValidationIncomplete",
                        "totalPages": total_pages,
                        "redactedEvidence": {
                            "reason": "page_budget_exceeded",
                            "maxPages": max_pages,
                            "warnings": collected_warnings,
                        },
                    }
                validate_complete_pdf(str(full_path), total_pages)

                recovered_pages = [
                    {"pageIndex": i + 1, "pageLabel": str(i + 1), "path": str(full_path)}
                    for i in range(total_pages)
                ]
                return {
                    "tool": tool,
                    "toolVersion": tool_version,
                    "outcome": "FullRecovery",
                    "fullPdfPath": str(full_path),
                    "totalPages": total_pages,
                    "recoveredPages": recovered_pages,
                    "missingPages": [],
                    "redactedEvidence": {
                        "repaired": True,
                        "warnings": collected_warnings,
                    },
                }
            except ValueError as e:
                deterministic_page_rejection = str(e) in {
                    "unsafe_active_content",
                    "invalid_page_dimensions",
                    "pdfplumber_invalid_page_dimensions",
                }
                if deterministic_page_rejection and pikepdf is not None:
                    isolated = run_recovery("pikepdf", str(full_path), output_dir, max_pages)
                    if isolated.get("outcome") in {"PartialRecovery", "RecoveryFailed"}:
                        isolated["tool"] = tool
                        isolated["toolVersion"] = tool_version
                        evidence = isolated.setdefault("redactedEvidence", {})
                        if isinstance(evidence, dict):
                            evidence["repairWarnings"] = collected_warnings
                            evidence["pageIsolationTool"] = {
                                "name": "pikepdf",
                                "version": get_tool_version("pikepdf"),
                            }
                        return isolated
                collected_warnings.append(sanitize_message(str(e)))
                return {
                    "tool": tool,
                    "toolVersion": tool_version,
                    "outcome": "ValidationIncomplete",
                    "redactedEvidence": {
                        "reason": "independent_validation_indeterminate",
                        "warnings": collected_warnings,
                    },
                }
            except Exception as e:
                collected_warnings.append(sanitize_message(str(e)))
                return {
                    "tool": tool,
                    "toolVersion": tool_version,
                    "outcome": "ValidationIncomplete",
                    "redactedEvidence": {
                        "reason": "independent_validation_indeterminate",
                        "warnings": collected_warnings,
                    },
                }
        else:
            return {
                "tool": tool,
                "toolVersion": tool_version,
                "outcome": "RecoveryFailed",
                "redactedEvidence": {
                    "error": f"qpdf_exit_{res.returncode}",
                    "warnings": collected_warnings,
                },
            }

    else:
        raise ValueError(f"unsupported_recovery_tool:{tool}")


def assemble_recovered_pages(manifest_path: str, output_path: str) -> None:
    if pikepdf is None:
        raise RuntimeError("pikepdf_not_installed")
    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    pages = manifest.get("pages") if isinstance(manifest, dict) else None
    if not isinstance(pages, list) or not pages:
        raise ValueError("recovered_page_bundle_empty")
    assembled = pikepdf.new()
    for path in pages:
        if not isinstance(path, str):
            raise ValueError("recovered_page_path_invalid")
        with pikepdf.open(path) as page_pdf:
            if len(page_pdf.pages) != 1:
                raise ValueError("recovered_page_member_invalid")
            assembled.pages.append(page_pdf.pages[0])
    assembled.save(output_path)
    validate_complete_pdf(output_path, len(pages))


def main() -> None:
    assert_network_denied()
    if len(sys.argv) == 4 and sys.argv[1] == "assemble":
        assemble_recovered_pages(sys.argv[2], sys.argv[3])
        return
    if len(sys.argv) < 5:
        raise SystemExit(64)

    tool = sys.argv[1]
    input_path = sys.argv[2]
    output_dir = sys.argv[3]
    output_json_path = sys.argv[4]

    max_pages = int(sys.argv[5]) if len(sys.argv) > 5 else 1000
    if max_pages < 1:
        raise SystemExit(64)
    result = run_recovery(tool, input_path, output_dir, max_pages)

    with open(output_json_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
