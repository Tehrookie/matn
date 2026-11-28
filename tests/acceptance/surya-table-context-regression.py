"""Actual DOM→IR/PDF helpers only. No recognition, model loading or reference tuning."""
import copy
import io
import json
import sys
import tempfile
from pathlib import Path
from PIL import Image
from pypdf import PdfReader, PdfWriter
from reportlab.pdfgen import canvas
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src/execution/adapters'))
from surya_pdf import parse_blocks, normalize_blocks
from ocr_pdf_layout import create_document_ir, create_searchable_pdf
from pdf_output import assert_no_active_content

table = '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>MX-552</td><td></td></tr></table>'
wrap = lambda body: '<div data-label="Table" data-bbox="1 1 900 900">'+body+'</div>'
inputs = [
 ('before',wrap('<p>Staff Only</p>'+table), 'Staff Only', None),
 ('after',wrap(table+'<p>Do not approve</p>'), None, 'Do not approve'),
 ('caption',wrap(table.replace('<table>','<table><caption>Review only</caption>')), 'Review only', None),
 ('heading',wrap('<h2>Invoice 917</h2>'+table), 'Invoice 917', None),
 ('wrappers',wrap('<section><p>Staff Only</p>'+table+'<p>Not approved</p></section>'), 'Staff Only', 'Not approved'),
 ('hidden-comment',wrap('<p>Staff Only</p><!-- HIDDEN_COMMENT_99 -->'+table), 'Staff Only', None),
 ('hidden-style',wrap('<style>HIDDEN_STYLE_99</style><p>Staff Only</p>'+table), 'Staff Only', None),
 ('multiple-tables',wrap('<p>Staff Only</p>'+table+'<p>Between tables</p>'+table+'<p>Do not approve</p>'), 'Staff Only', 'Do not approve'),
 ('separate-blocks','<div data-label="Text" data-bbox="1 1 900 60"><h1>Staff Only</h1></div>'+wrap(table), 'Staff Only', None),
]
results=[]
with tempfile.TemporaryDirectory() as folder:
 source=Path(folder)/'source.pdf'
 c=canvas.Canvas(str(source),pagesize=(600,800));c.drawString(50,700,'Staff Only MX-552');c.showPage();c.drawString(50,700,'Second page');c.save()
 image=Image.new('RGB',(1000,1000),'white')
 for name,html,before,after in inputs:
  lines=parse_blocks(html,image)
  original=[(line['text'],str(line['block']),copy.deepcopy(line['pixelBounds'])) for line in lines]
  pages=[lines,copy.deepcopy(lines)]
  ir,_=create_document_ir(str(source),pages)
  normalize_blocks(ir,pages,explicit_cells=True)
  assert len({e['id'] for e in ir['elements']})==len(ir['elements'])
  assert len({r['id'] for r in ir['regions']})==len(ir['regions'])
  assert all(len(p['readingOrder'])==len(ir['elements'])//2 for p in ir['pages'])
  assert not any('HIDDEN_' in run['text'] for e in ir['elements'] for run in e['textRuns']), 'hidden HTML metadata adopted as text'
  assert all(e['textRuns'][0]['text']=='Item Qty MX-552' for e in ir['elements'] if e['kind']=='Table')
  assert [(line['text'],str(line['block']),line['pixelBounds']) for line in lines] == original, 'PDF emission input was mutated'
  results.append({'case':name,'before':before,'after':after,'ir':ir})
 # Prove what the renderer retains before changing the unsafe-output Worker fixture.
 retained=[]
 for kind in ['javascript','uri-action']:
  writer=PdfWriter();writer.append_pages_from_reader(PdfReader(str(source)))
  if kind=='javascript':writer.add_js("app.alert('audit')")
  else:writer.add_uri(0,'https://example.invalid/audit',(0,0,100,100))
  unsafe=Path(folder)/(kind+'.pdf');output=Path(folder)/(kind+'-output.pdf')
  with unsafe.open('wb') as stream:writer.write(stream)
  line={'text':'Staff Only','confidence':0.8,'pixelBounds':{'left':50,'top':60,'right':250,'bottom':100,'imageWidth':600,'imageHeight':800}}
  create_searchable_pdf(str(unsafe),str(output),[[line],[line]])
  try:assert_no_active_content(PdfReader(str(output),strict=True)); active=False
  except ValueError as error:
   assert str(error)=='unsafe_active_content';active=True
  retained.append({'kind':kind,'outputActive':active})
print(json.dumps({'cases':results,'pdfEmissionInputUnchanged':True,'rendererActiveContent':retained},ensure_ascii=False))
