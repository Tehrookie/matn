"""No model inference. Assert strict mapping of numbers/tables and bad-output rejection."""
import sys
from pathlib import Path
from PIL import Image
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src/execution/adapters'))
from surya_pdf import parse_blocks, normalize_blocks, PROMPT
image = Image.new('RGB', (1000, 1000))
html = '<div data-label="Page-Header" data-bbox="1 1 900 60"><h1>Invoice 917</h1></div><div data-label="Table" data-bbox="1 70 900 300"><table><tr><th>Item</th><th>Price</th></tr><tr><td>الصنف</td><td>846.25</td></tr></table></div>'
lines = parse_blocks(html, image)
assert [l['text'] for l in lines] == ['Invoice 917', 'Item Price الصنف 846.25']
ir = {'schemaVersion': 'document-ir-v1',
      'pages': [{'index': 1, 'width': 1000, 'height': 1000, 'readingOrder': ['r0', 'r1']}],
      'elements': [{'id': 'e'+str(i), 'kind': 'Paragraph',
                    'textRuns': [{'text': lines[i]['text'], 'source': 'OCR', 'direction': 'LTR',
                                  'confidence': {'kind': 'Provider-reported', 'value': 1}}],
                    'regionIds': ['r'+str(i)]} for i in range(2)],
      'regions': [{'id': 'r'+str(i), 'elementId': 'e'+str(i)} for i in range(2)]}
normalize_blocks(ir, [lines])
assert ir['schemaVersion'] == 'document-ir-v3'
assert [cell['text'] for cell in ir['elements'][1]['table']['rows'][1]] == ['الصنف', '846.25']
assert [cell['column'] for cell in ir['elements'][1]['table']['rows'][1]] == [0, 1]
assert all('confidence' not in e['textRuns'][0] for e in ir['elements'])
assert all(r['geometry'] == 'Approximate' for r in ir['regions'])
for bad in [html + 'lost 123', html.replace('1 1 900 60','nan 1 900 60'), html.replace('1 1 900 60','-1 1 900 60'), '<div>917</div>', '<script>123</script>' + html]:
 try:
  parse_blocks(bad,image)
 except ValueError:
  pass
 else:
  raise AssertionError('Malformed or unrepresented output was accepted')
assert PROMPT == 'OCR this image to HTML. Each block is a div with data-label and data-bbox (x0 y0 x1 y1, normalized 0-1000).'
print('Surya headers, numbers, cell association and strict malformed-output checks passed; zero OCR')

# Reproduce the retained camera response: a text-bearing photograph was labeled
# Image, so the original page parser correctly refused a textless result.
image_only = '<div data-bbox="0 0 1000 1000" data-label="Image"><img/></div>'
try:
 parse_blocks(image_only, image)
except ValueError as error:
 assert str(error) == 'ocr_text_missing'
else:
 raise AssertionError('Original image-only failure did not reproduce')

# Explicit HTML spans/captions survive without inventing cell geometry.
from surya_pdf import block_segments
merged = parse_blocks('<div data-bbox="0 0 900 900" data-label="Table"><table><caption>تعليق</caption><tr><td rowspan="2">A</td><td>B</td></tr><tr><td></td></tr><tr><td colspan="2">C</td></tr></table></div>', image)
segments = block_segments(merged[0]['block'])
assert segments[0]['text'] == 'تعليق'
table = segments[1]
assert table['rows'][0][0]['rowSpan'] == 2
assert table['rows'][2][0]['columnSpan'] == 2
assert table['rows'][1][0]['kind'] == 'Blank'
assert table['rows'][1][0]['column'] == 1
assert all('bounds' not in cell and 'polygon' not in cell for row in table['rows'] for cell in row)
for markup in ['<tr><td rowspan="0">A</td></tr>', '<tr><td colspan="2">A</td></tr><tr><td>B</td></tr>']:
 try:
  block_segments(parse_blocks('<div data-bbox="0 0 900 900" data-label="Table"><table>'+markup+'</table></div>', image)[0]['block'])
 except ValueError:
  pass
 else:
  raise AssertionError('Invalid span/grid accepted')
print('Document IR v3 spans, caption context, Blank anchors and absent cell geometry passed; zero OCR')
