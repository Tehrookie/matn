import sys

from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter


FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def scanned_page(lines: list[tuple[str, str]]) -> Image.Image:
    image = Image.new("RGB", (1240, 1754), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(FONT_PATH, 64)
    y = 220
    for text, direction in lines:
        if direction == "rtl":
            draw.text((1120, y), text, font=font, fill="black", anchor="ra", direction="rtl", language="ar")
        else:
            draw.text((120, y), text, font=font, fill="black")
        y += 180
    return image


def generate_scanned(destination: str) -> None:
    arabic = scanned_page([
        ("مرحبا بالعالم", "rtl"),
        ("منصة المستندات الشخصية", "rtl"),
    ])
    mixed = scanned_page([
        ("PLATFORM OCR 2026", "ltr"),
        ("وثيقة عربية English", "rtl"),
    ])
    arabic.save(destination, "PDF", resolution=150, save_all=True, append_images=[mixed])


def generate_unsafe(source: str, destination: str, unsafe_kind: str) -> None:
    reader = PdfReader(source, strict=True)
    writer = PdfWriter()
    writer.append_pages_from_reader(reader)
    if unsafe_kind == "javascript":
        writer.add_js("app.alert('unsafe')")
    elif unsafe_kind == "uri-action":
        writer.add_uri(0, "https://example.invalid/active", (0, 0, 100, 100))
    else:
        raise ValueError("unknown_unsafe_kind")
    with open(destination, "wb") as output:
        writer.write(output)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "scanned":
        generate_scanned(sys.argv[2])
    elif len(sys.argv) == 5 and sys.argv[1] == "unsafe":
        generate_unsafe(sys.argv[2], sys.argv[3], sys.argv[4])
    else:
        raise SystemExit(64)
