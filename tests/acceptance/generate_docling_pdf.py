import sys
from io import BytesIO

from PIL import Image, ImageDraw
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


def generate(destination: str) -> None:
    pdfmetrics.registerFont(TTFont("DoclingFixture", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
    page = canvas.Canvas(destination, pagesize=(612, 792), pageCompression=0)
    page.setFont("DoclingFixture", 24)
    page.drawString(54, 738, "Complex Layout Report")
    page.setFont("DoclingFixture", 12)
    page.drawString(54, 700, "A paragraph before the structured table.")
    left, middle, right, top, bottom = 54, 300, 558, 620, 548
    for x in (left, middle, right):
        page.line(x, top, x, bottom)
    for y in (top, 596, 572, bottom):
        page.line(left, y, right, y)
    for y, row in zip((603, 579, 555), (("Item", "Amount"), ("Alpha", "12"), ("Beta", "34"))):
        page.drawString(left + 6, y, row[0])
        page.drawString(middle + 6, y, row[1])
    figure = Image.new("RGB", (300, 300), (38, 89, 191))
    drawing = ImageDraw.Draw(figure)
    drawing.ellipse((45, 45, 255, 255), fill=(245, 180, 35), outline=(255, 255, 255), width=8)
    figure_bytes = BytesIO()
    figure.save(figure_bytes, format="PNG")
    figure_bytes.seek(0)
    page.drawImage(ImageReader(figure_bytes), 360, 280, 150, 150)
    page.setFillColorRGB(0, 0, 0)
    page.setFont("DoclingFixture", 10)
    page.drawCentredString(435, 265, "Figure 1: embedded raster chart")
    page.showPage()
    page.setFont("DoclingFixture", 20)
    page.drawString(54, 738, "Unsupported layout samples")
    page.setFillColorRGB(0.94, 0.94, 0.94)
    page.rect(70, 520, 470, 130, fill=1, stroke=0)
    page.setFillColorRGB(0, 0, 0)
    page.setFont("Courier", 13)
    page.drawString(90, 615, "def fibonacci(limit):")
    page.drawString(90, 585, "    values = [0, 1]")
    page.drawString(90, 555, "    return values[:limit]")
    page.setFont("DoclingFixture", 18)
    page.drawCentredString(306, 420, "E = mc²   ∑ n² = n(n + 1)(2n + 1) / 6")
    page.save()


if __name__ == "__main__":
    generate(sys.argv[1])
