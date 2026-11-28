import json
import re
import socket
import sys
import warnings

from pypdf import PdfReader


def inspect(input_path: str) -> dict[str, object]:
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except PermissionError:
        sandbox_network = "Denied"
    else:
        probe.close()
        raise RuntimeError("network_sandbox_not_enforced")

    with open(input_path, "rb") as source:
        header = source.read(16)
    match = re.match(rb"%PDF-(\d+\.\d+)", header)
    if match is None:
        raise ValueError("invalid_pdf_header")

    with warnings.catch_warnings(record=True) as observed:
        warnings.simplefilter("always")
        reader = PdfReader(input_path, strict=True)
        encrypted = reader.is_encrypted
        page_count = None if encrypted else len(reader.pages)

    return {
        "schemaVersion": "pdf-inspection-v1",
        "pageCount": page_count,
        "encrypted": encrypted,
        "pdfVersion": match.group(1).decode("ascii"),
        "warnings": [warning.category.__name__ for warning in observed],
        "adapter": {"name": "pypdf", "version": "5.9.0"},
        "sandboxNetwork": sandbox_network,
    }


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(64)
    with open(sys.argv[2], "w", encoding="utf-8") as destination:
        json.dump(inspect(sys.argv[1]), destination, ensure_ascii=False, separators=(",", ":"))
