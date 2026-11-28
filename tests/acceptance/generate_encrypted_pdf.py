from pathlib import Path
import sys

from pypdf import PdfWriter


def generate(output: str) -> None:
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.encrypt("security-corpus-password")
    with Path(output).open("wb") as target:
        writer.write(target)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: generate_encrypted_pdf.py OUTPUT")
    generate(sys.argv[1])
