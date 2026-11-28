import sys

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas


def table(page: canvas.Canvas, top: float, rows: list[tuple[str, str]]) -> None:
    left, middle, right = 54, 300, 558
    row_height = 24
    bottom = top - row_height * len(rows)
    for x in (left, middle, right):
        page.line(x, top, x, bottom)
    for offset in range(len(rows) + 1):
        y = top - row_height * offset
        page.line(left, y, right, y)
    for offset, row in enumerate(rows):
        y = top - row_height * offset - 17
        page.drawString(left + 6, y, row[0])
        page.drawString(middle + 6, y, row[1])


def generate(destination: str) -> None:
    pdfmetrics.registerFont(TTFont("FixtureSans", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
    page = canvas.Canvas(destination, pagesize=(612, 792), pageCompression=0)
    page.setFont("FixtureSans", 12)
    page.drawString(54, 740, "Left column first")
    page.drawString(54, 716, "Left column second")
    page.drawRightString(558, 740, "مرحبا بالعالم")
    page.drawRightString(558, 716, "النص العربي")
    table(page, 132, [("Name", "Value"), ("Alpha", "1")])
    page.showPage()
    page.setFont("FixtureSans", 12)
    table(page, 756, [("Name", "Value"), ("Beta", "2")])
    page.showPage()
    page.setFillColorRGB(1, 1, 1)
    page.rect(0, 0, 612, 792, fill=1, stroke=0)
    page.save()


if __name__ == "__main__":
    generate(sys.argv[1])
