"""Small synthetic integration fixture; no Corpus or model-quality claim."""
import sys
from io import BytesIO
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
pdfmetrics.registerFont(TTFont('FixtureSans', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'))
c = canvas.Canvas(sys.argv[1], pagesize=(600, 800), pageCompression=0)
c.setFont('FixtureSans', 12)
c.drawString(50, 740, 'مرحبا بالمستند')
# One physical cell across two columns, with two body cells below.
for y in [650, 620, 590]: c.line(50, y, 450, y)
for x in [50, 450]: c.line(x, 590, x, 650)
c.line(250, 590, 250, 620)
c.drawString(60, 630, 'Merged heading')
c.drawString(60, 600, 'Body')
c.drawString(260, 600, '42')
image = Image.new('RGB', (8, 6), (20, 80, 160))
c.drawImage(ImageReader(image), 50, 450, width=80, height=60)
c.drawString(50, 425, 'Figure caption')
c.save()
