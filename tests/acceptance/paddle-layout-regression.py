"""Actual PDF geometry and pixel reading-order regressions; no model inference."""
import sys
import tempfile
import shutil
from pathlib import Path
from PIL import Image, ImageDraw
import pdfplumber
import pypdfium2 as pdfium
from reportlab.pdfgen import canvas
from pypdf import PdfReader
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/execution/adapters"))
import ocr_pdf_layout as module
from ocr_text_layout import searchable_words
# Meaningful geometry regression: parse actual emitted glyph boxes, not formula assertions.
tests=Path(tempfile.mkdtemp(prefix="paddle-layout-regression-"));source=tests/'input.pdf';raster=Image.new('RGB',(300,80),'white');ImageDraw.Draw(raster).text((20,30),'Boundary gj',fill='black');raster.save(tests/'source.png');pdf=canvas.Canvas(str(source),pagesize=(300,80));pdf.drawImage(str(tests/'source.png'),0,0,width=300,height=80);pdf.showPage();pdf.save()
line={'text':'Boundary gj','confidence':1,'pixelBounds':{'left':20,'top':1,'right':280,'bottom':79,'imageWidth':300,'imageHeight':80}}
module.create_searchable_pdf(str(source),str(tests/'new.pdf'),[[line]])
with pdfplumber.open(tests/'new.pdf') as doc:
 chars=doc.pages[0].chars;assert ''.join(c['text'] for c in chars)=='Boundary gj';assert all(0<=c['top']<c['bottom']<=80 and 0<=c['x0']<c['x1']<=300 for c in chars)
# Independent pixel fixtures distinguish true columns from staggered single flow and LTR order.
image=Image.new('RGB',(500,200),'white');draw=ImageDraw.Draw(image)
for x in [30,350]:
 for y in [20,90]:draw.rectangle((x,y,x+95,y+25),fill='black')
def box(text,x,y):return {'text':text,'pixelBounds':{'left':x,'top':y,'right':x+95,'bottom':y+25}}
lines=[box('يسار١',30,20),box('يمين١',350,20),box('يسار٢',30,90),box('يمين٢',350,90)]
assert [x['text'] for x in module.order_lines_from_source(image,lines)]==['يمين١','يمين٢','يسار١','يسار٢']
ltr=[box('L1',30,20),box('R1',350,20),box('L2',30,90),box('R2',350,90)]
assert [x['text'] for x in module.order_lines_from_source(image,ltr)]==['L1','L2','R1','R2']
image=Image.new('RGB',(500,250),'white');draw=ImageDraw.Draw(image)
for x,y in [(350,20),(30,100),(350,180)]:draw.rectangle((x,y,x+95,y+25),fill='black')
lines=[box('Second',30,100),box('أول',350,20),box('أخير',350,180)]
assert [x['text'] for x in module.order_lines_from_source(image,lines)]==['أول','Second','أخير']

rows=[]
for label,top,bottom in [('top-zero',0,55),('bottom-edge',25,80)]:
 line={'text':'Boundary gj','confidence':1,'pixelBounds':{'left':20,'top':top,'right':280,'bottom':bottom,'imageWidth':300,'imageHeight':80}}
 out=tests/(label+'.pdf');module.create_searchable_pdf(str(source),str(out),[[line]])
 with pdfplumber.open(out) as d:
  chars=d.pages[0].chars;bad=[{k:x[k] for k in ['x0','x1','top','bottom']} for x in chars if x['top']<0 or x['bottom']>80 or x['x0']<0 or x['x1']>300];row={'fixture':label,'violations':bad,'logicalUnicodePreserved':''.join(x['text'] for x in chars)=='Boundary gj'}
 rows.append(row)

assert all(not r["violations"] and r["logicalUnicodePreserved"] for r in rows), rows
# An embedded Latin phrase must remain readable even when it has ActualText.
mixed_text = "رقم PDF 2026 جديد"
mixed_line = {**line, "text": mixed_text}
mixed_pdf = tests / "mixed-search.pdf"
module.create_searchable_pdf(str(source), str(mixed_pdf), [[mixed_line]])
with pdfplumber.open(mixed_pdf) as doc:
    assert " ".join(word["text"] for word in searchable_words(doc.pages[0], PdfReader(mixed_pdf).pages[0])) == mixed_text
doc = pdfium.PdfDocument(mixed_pdf)
textpage = doc[0].get_textpage()
assert all(textpage.search(term).get_next() for term in mixed_text.split())
doc.close()
shutil.rmtree(tests)
print("PDF glyph bounds, Unicode and RTL/LTR/staggered flow passed; zero OCR")
