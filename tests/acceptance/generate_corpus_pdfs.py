"""Deterministic synthetic documents for the Core Corpus of the document and OCR
Acceptance Corpus.

Every reference text in ``src/experiments/corpus-catalog.ts`` is exactly what these
functions draw or rasterize. Nothing here depends on wall-clock time, a network call or a
third-party document, so a Core Corpus case can be rebuilt on any machine. The Owner
Challenge cases of the catalog are not produced here: they need the Owner's own private
documents and are never synthesized.
"""

import io
import os
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFont
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
PAGE_SIZE = (612, 792)

DocumentBuilder = "callable"


def register_font() -> None:
    pdfmetrics.registerFont(TTFont("CorpusSans", FONT_PATH))


def draw_lines(page: canvas.Canvas, lines: list[tuple[str, str]]) -> None:
    """Draw LTR lines flush left and RTL lines flush right, one text line per drawn line."""
    page.setFont("CorpusSans", 12)
    y = 720
    for text, direction in lines:
        if direction == "rtl":
            page.drawRightString(558, y, text)
        else:
            page.drawString(54, y, text)
        y -= 26


def draw_table(page: canvas.Canvas, top: float, rows: list[list[str]]) -> None:
    """Draw a fully ruled grid so pdfplumber's table finder can see explicit edges."""
    columns = len(rows[0])
    left, right = 54.0, 558.0
    step = (right - left) / columns
    row_height = 24.0
    bottom = top - row_height * len(rows)
    for offset in range(columns + 1):
        x = left + step * offset
        page.line(x, top, x, bottom)
    for offset in range(len(rows) + 1):
        y = top - row_height * offset
        page.line(left, y, right, y)
    page.setFont("CorpusSans", 12)
    for row_offset, row in enumerate(rows):
        y = top - row_height * row_offset - 17
        for column_offset, cell in enumerate(row):
            page.drawString(left + step * column_offset + 6, y, cell)


def raster_page(lines: list[tuple[str, str]], width: int = 1240, height: int = 1754) -> Image.Image:
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(FONT_PATH, 64)
    y = 220
    for text, direction in lines:
        if direction == "rtl":
            draw.text((width - 120, y), text, font=font, fill="black", anchor="ra",
                      direction="rtl", language="ar")
        else:
            draw.text((120, y), text, font=font, fill="black")
        y += 180
    return image


def raster_pdf(destination: str, pages: list[list[tuple[str, str]]]) -> None:
    images = [raster_page(lines) for lines in pages]
    images[0].save(destination, "PDF", resolution=150, save_all=True, append_images=images[1:])


def raster_chart(width: int, height: int) -> str:
    """A real raster image, so a mixed document carries genuine pixel content on a page
    that has no embedded text and must therefore survive as a rendered-page element."""
    directory = tempfile.mkdtemp(prefix="corpus-raster-")
    path = os.path.join(directory, "chart.png")
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    for offset in range(0, height, 40):
        draw.line([(0, offset), (width, offset)], fill=(140, 140, 140), width=2)
    for column in range(0, width - 200, 180):
        draw.rectangle([column, height - 220, column + 120, height - 60], fill=(30, 90, 160))
    draw.text((20, 20), "RASTER PAGE", fill="black")
    image.save(path)
    return path


def digital_pdf(destination: str, pages: list[dict[str, object]]) -> None:
    register_font()
    page = canvas.Canvas(destination, pagesize=PAGE_SIZE, pageCompression=0)
    for content in pages:
        draw_lines(page, content.get("lines", []))
        if content.get("table"):
            draw_table(page, 500, content["table"])
        if content.get("raster"):
            path = raster_chart(600, 400)
            try:
                page.drawImage(path, 54, 120, width=504, height=336)
            finally:
                os.remove(path)
                os.rmdir(os.path.dirname(path))
        if content.get("blank"):
            page.setFillColorRGB(1, 1, 1)
            page.rect(0, 0, PAGE_SIZE[0], PAGE_SIZE[1], fill=1, stroke=0)
        page.showPage()
    page.save()


def damaged_pdf(destination: str, lines_per_page: list[list[str]]) -> None:
    """A document whose cross-reference table pointer is destroyed but whose pages are intact."""
    register_font()
    buffer = io.BytesIO()
    page = canvas.Canvas(buffer, pagesize=PAGE_SIZE, pageCompression=0)
    for lines in lines_per_page:
        draw_lines(page, [("ltr", text) for text in lines])
        page.showPage()
    page.save()
    raw = buffer.getvalue()
    position = raw.rfind(b"startxref")
    if position == -1:
        raise SystemExit("corpus fixture lost its startxref marker")
    with open(destination, "wb") as handle:
        handle.write(raw[:position] + b"startxref\n999999999\n%%EOF")


CORPUS_DOCUMENTS: dict[str, DocumentBuilder] = {
    # --- ExtractDigitalPdf Core Corpus -------------------------------------
    "core-extract-en-prose": lambda destination: digital_pdf(destination, [
        {"lines": [("ltr", "Personal Processing Platform acceptance corpus."),
                   ("ltr", "Deterministic digital English prose for extraction measurement."),
                   ("ltr", "The third line closes the single column page.")]},
    ]),
    "core-extract-en-report": lambda destination: digital_pdf(destination, [
        {"lines": [("ltr", "Second digital English document for the corpus."),
                   ("ltr", "Independent documents are required for critical risk coverage."),
                   ("ltr", "This case is a holdout reserved from threshold derivation.")]},
    ]),
    "core-extract-mixed-pages": lambda destination: digital_pdf(destination, [
        {"lines": [("ltr", "Digital page of a mixed document."),
                   ("ltr", "The following page carries raster content only.")]},
        {"raster": True},
    ]),
    "core-extract-mixed-raster": lambda destination: digital_pdf(destination, [
        {"lines": [("rtl", "صفحة رقمية عربية"),
                   ("rtl", "الصفحة الثانية مصورة")]},
        {"raster": True},
    ]),
    "core-extract-table-report": lambda destination: digital_pdf(destination, [
        {"lines": [], "table": [["Item", "Count"], ["Alpha", "3"]]},
    ]),
    "core-extract-table-invoice": lambda destination: digital_pdf(destination, [
        {"lines": [], "table": [["Description", "Quantity", "Amount"],
                                ["Widget", "2", "19.50"]]},
    ]),
    "core-extract-rtl-arabic": lambda destination: digital_pdf(destination, [
        {"lines": [("rtl", "تقرير عن المستندات العربية"),
                   ("rtl", "السطر الثاني من الصفحة"),
                   ("rtl", "السطر الثالث من الصفحة")]},
    ]),
    "core-extract-bidi-lines": lambda destination: digital_pdf(destination, [
        {"lines": [("rtl", "Invoice رقم 10045"),
                   ("rtl", "Balance الرصيد 250.75 USD"),
                   ("rtl", "Due date تاريخ الاستحقاق")]},
    ]),
    "core-extract-recovered-xref": lambda destination: damaged_pdf(destination, [
        ["Recovered page one line one", "Recovered page one line two"],
        ["Recovered page two line one", "Recovered page two line two"],
    ]),
    "core-extract-recovered-trailer": lambda destination: damaged_pdf(destination, [
        ["Second recovery document page one"],
        ["Second recovery document page two"],
        ["Second recovery document page three"],
    ]),
    # --- OcrScannedPdf Core Corpus -----------------------------------------
    "core-ocr-ar-invoice": lambda destination: raster_pdf(destination, [
        [("rtl", "فاتورة رقم 4821"), ("rtl", "المبلغ الإجمالي مئة ريال")],
    ]),
    "core-ocr-ar-letter": lambda destination: raster_pdf(destination, [
        [("rtl", "خطاب إلى السيد مدير"), ("rtl", "شكرا على حسن تعاونكم")],
    ]),
    "core-ocr-mixed-script": lambda destination: raster_pdf(destination, [
        [("ltr", "PLATFORM OCR 2026"), ("rtl", "وثيقة عربية English"), ("rtl", "Reference رقم 7734")],
    ]),
    "core-ocr-mixed-script-form": lambda destination: raster_pdf(destination, [
        [("ltr", "FORM 22B"), ("rtl", "الاسم الاسم الكامل"), ("ltr", "Total 480.00 SAR")],
    ]),
    "core-ocr-rtl-order": lambda destination: raster_pdf(destination, [
        [("rtl", "السطر الأول للترتيب"), ("rtl", "السطر الثاني للترتيب"), ("rtl", "السطر الثالث للترتيب")],
    ]),
    "core-ocr-rtl-sections": lambda destination: raster_pdf(destination, [
        [("rtl", "عنوان القسم الأول"), ("rtl", "نص القسم الأول"),
         ("rtl", "عنوان القسم الثاني"), ("rtl", "نص القسم الثاني")],
    ]),
}


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(64)
    case_key, destination = sys.argv[1], sys.argv[2]
    if case_key not in CORPUS_DOCUMENTS:
        raise SystemExit(f"unknown corpus case key: {case_key}")
    CORPUS_DOCUMENTS[case_key](destination)


if __name__ == "__main__":
    main()
