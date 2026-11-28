import io
import sys

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
import pypdf


def generate_base_pdf(num_pages: int = 2) -> bytes:
    buffer = io.BytesIO()
    pdfmetrics.registerFont(TTFont("DejaVuSans", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
    c = canvas.Canvas(buffer, pagesize=(612, 792), pageCompression=0)
    for i in range(num_pages):
        c.setFont("DejaVuSans", 14)
        c.drawString(72, 720, f"Page {i + 1} content line 1")
        c.drawString(72, 680, f"Valid text for page {i + 1}")
        c.showPage()
    c.save()
    return buffer.getvalue()


def generate_repairable(destination: str) -> None:
    # A PDF with valid streams and pages, but damaged/truncated xref/startxref
    raw = generate_base_pdf(2)
    # Damage the startxref pointer at the end of the file
    pos = raw.rfind(b"startxref")
    if pos != -1:
        # replace the offset with broken characters
        damaged = raw[:pos] + b"startxref\n999999999\n%%EOF"
    else:
        damaged = raw + b"\n%junk\n"
    with open(destination, "wb") as f:
        f.write(damaged)


def generate_partial(destination: str) -> None:
    # A 2-page PDF where page 2 has active content (URI action) causing page validation rejection
    raw = generate_base_pdf(2)
    reader = pypdf.PdfReader(io.BytesIO(raw), strict=True)
    writer = pypdf.PdfWriter()
    writer.append_pages_from_reader(reader)
    writer.add_uri(1, "https://example.invalid/unsafe", (0, 0, 100, 100))
    out = io.BytesIO()
    writer.write(out)
    damaged = out.getvalue()
    pos = damaged.rfind(b"startxref")
    if pos != -1:
        damaged = damaged[:pos] + b"startxref\n999999999\n%%EOF"
    with open(destination, "wb") as f:
        f.write(damaged)


def generate_unsafe(destination: str) -> None:
    # Repairable structure, but independent inspection rejects every repaired page.
    reader = pypdf.PdfReader(io.BytesIO(generate_base_pdf(2)), strict=True)
    writer = pypdf.PdfWriter()
    writer.append_pages_from_reader(reader)
    for page in range(2):
        writer.add_uri(page, "https://example.invalid/unsafe", (0, 0, 100, 100))
    out = io.BytesIO()
    writer.write(out)
    damaged = out.getvalue()
    pos = damaged.rfind(b"startxref")
    damaged = damaged[:pos] + b"startxref\n999999999\n%%EOF"
    with open(destination, "wb") as f:
        f.write(damaged)


def generate_failed(destination: str) -> None:
    with open(destination, "wb") as f:
        f.write(b"%PDF-1.7\n%BROKEN_CORRUPT_NOT_A_REAL_PDF\x00\xff\xfe\n%%EOF")


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit(64)
    mode = sys.argv[1]
    dest = sys.argv[2]
    if mode == "repairable":
        generate_repairable(dest)
    elif mode == "partial":
        generate_partial(dest)
    elif mode == "unsafe":
        generate_unsafe(dest)
    elif mode == "failed":
        generate_failed(dest)
    else:
        raise ValueError(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()
