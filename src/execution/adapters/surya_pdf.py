"""Pinned CPU Surya, private Unix transport, strict PDF/IR emission.

The prompt and scaling are from Surya a2363d3 (Apache-2.0). Model weights
remain subject to the separately retained modified AI-Pubs OpenRAIL-M license.
The approved revision has no second reader or retry and uses no external transport.
"""
import base64
import re
import copy
import ctypes
import signal
import hashlib
import http.client
import io
import json
import math
import os
from pathlib import Path
from platform import machine
import socket
import subprocess
import sys
import time

from bs4 import BeautifulSoup, NavigableString, CData
from pypdf import PdfReader
from adapter_common import assert_network_denied, text_direction, text_language
from ocr_pdf_layout import create_document_ir, create_searchable_pdf
from pdf_output import render_pages, validate_output
from surya_preprocess import scale_to_fit

ROOT = Path('/opt/surya-runtime')
ADAPTER = 'surya-2-gguf'
REVISION = 'surya-2-gguf-adapter-v1'
PROMPT = ('OCR this image to HTML. Each block is a div with data-label and data-bbox '
          '(x0 y0 x1 y1, normalized 0-1000).')
NORMALIZER_REVISION = 'surya-table-context-v3'
MAX_TOKENS = 2048
DIAGNOSTIC = {'phase': 'Initialization', 'pageIndex': None}


def verify_runtime():
    manifest = json.loads((ROOT / 'manifest.json').read_text())
    manifest_name = ('surya-runtime-manifest-arm64.json' if machine() == 'aarch64'
                     else 'surya-runtime-manifest.json')
    expected = Path(__file__).with_name(manifest_name).read_bytes()
    if (ROOT / 'manifest.json').read_bytes() != expected:
        raise ValueError('surya_runtime_integrity_failed')
    for name, digest in manifest['files'].items():
        with (ROOT / name).open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                raise ValueError('surya_runtime_integrity_failed')
    backend = subprocess.run([str(ROOT / 'backend/llama-server'), '--version'],
                             env=dict(os.environ, LD_LIBRARY_PATH=str(ROOT / 'backend')),
                             stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
    if backend.returncode != 0 or b'build 11429, commit d81235049' not in backend.stdout + backend.stderr:
        raise ValueError('surya_backend_unavailable')


class PrivateConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=600):
        super().__init__('localhost', timeout=timeout)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def request(path, method, route, payload=None, timeout=600):
    connection = PrivateConnection(path, timeout)
    DIAGNOSTIC['requestRoute'] = route
    try:
        connection.request(method, route, body=json.dumps(payload) if payload else None,
                           headers={'Content-Type': 'application/json'})
        response = connection.getresponse()
        data = response.read(16 * 1024 * 1024 + 1)
        DIAGNOSTIC.update(httpStatus=response.status, responseBytes=len(data))
        if response.status != 200 or len(data) > 16 * 1024 * 1024:
            raise ValueError('surya_generation_failed')
        return json.loads(data)
    finally:
        connection.close()


def parse_blocks(raw, image):
    """Fail on unrepresented text or malformed geometry; never skip bad blocks."""
    cleaned = raw.strip()
    if cleaned.startswith('```'):
        cleaned = cleaned.split('\n', 1)[-1].rsplit('```', 1)[0].strip()
    soup = BeautifulSoup(cleaned, 'html.parser')
    blocks = soup.find_all('div', recursive=False)
    if not blocks or soup.find(['script', 'iframe', 'object', 'embed', 'svg']):
        raise ValueError('surya_result_invalid')
    for child in soup.contents:
        if child not in blocks and str(child).strip():
            raise ValueError('surya_unrepresented_content')
    lines = []
    for block in blocks:
        if not block.get('data-label'):
            raise ValueError('surya_result_invalid')
        try:
            left, top, right, bottom = map(float, block['data-bbox'].split())
        except (KeyError, ValueError, TypeError):
            raise ValueError('surya_result_invalid') from None
        if not all(math.isfinite(v) for v in (left, top, right, bottom)) or not (
                0 <= left < right <= 1000 and 0 <= top < bottom <= 1000):
            raise ValueError('surya_result_invalid')
        # Keep headers, numbers and every table cell. A block is approximate geometry;
        # no fabricated per-word locations or provider confidence.
        text = block.get_text(' ', strip=True)
        if not text:
            continue
        lines.append({'text': text, 'confidence': 1.0,
                      'pixelBounds': {'left': left * image.width / 1000,
                                      'top': top * image.height / 1000,
                                      'right': right * image.width / 1000,
                                      'bottom': bottom * image.height / 1000,
                                      'imageWidth': image.width, 'imageHeight': image.height},
                      'block': block})
    if not lines:
        raise ValueError('ocr_text_missing')
    return lines


def block_segments(block):
    """Keep DOM text order; each table/caption is an explicit IR segment."""
    segments = []
    pending = []

    def flush(kind='Paragraph'):
        text = ' '.join(pending).strip()
        pending.clear()
        if text:
            segments.append({'kind': kind, 'text': text})

    def visit(node):
        if isinstance(node, NavigableString):
            # Match BeautifulSoup.get_text's visible string types; comments,
            # script and stylesheet strings are metadata, never OCR content.
            if type(node) not in {NavigableString, CData}:
                return
            text = str(node).strip()
            if text:
                pending.append(text)
            return
        if getattr(node, 'name', None) == 'table':
            flush()
            if node.find('table'):
                raise ValueError('surya_nested_table_unsupported')
            # HTML captions name the table and precede its rows in the legal view.
            for caption in node.find_all('caption', recursive=False):
                text = caption.get_text(' ', strip=True)
                if text:
                    segments.append({'kind': 'Paragraph', 'text': text})
            table_copy = copy.deepcopy(node)
            for caption in table_copy.find_all('caption', recursive=False):
                caption.decompose()
            rows = []
            occupied = set()
            for r, row in enumerate(table_copy.find_all('tr')):
                cells = row.find_all(['td', 'th'], recursive=False)
                anchors, column = [], 0
                for cell in cells:
                    while (r, column) in occupied:
                        column += 1
                    spans = [cell.get(key, '1') for key in ('rowspan', 'colspan')]
                    if any(not re.fullmatch(r'[1-9][0-9]{0,3}', str(value)) for value in spans):
                        raise ValueError('surya_table_invalid_span')
                    rs, cs = map(int, spans)
                    if (r + rs) * (column + cs) > 1_000_000:
                        raise ValueError('surya_table_invalid_span')
                    for rr in range(r, r + rs):
                        for cc in range(column, column + cs):
                            if (rr, cc) in occupied:
                                raise ValueError('surya_table_overlap')
                            occupied.add((rr, cc))
                    text = cell.get_text(' ', strip=True)
                    anchors.append(dict({'kind': 'Text', 'text': text} if text else {'kind': 'Blank'},
                                        row=r, column=column, rowSpan=rs, columnSpan=cs))
                    column += cs
                rows.append(anchors)
            columns = max((c + 1 for _, c in occupied), default=0)
            if not rows or not columns or len(occupied) != len(rows) * columns or any(r >= len(rows) for r, _ in occupied):
                raise ValueError('surya_table_invalid')
            cell_text = ' '.join(cell['text'] for row in rows for cell in row if cell['kind'] == 'Text')
            if not cell_text:
                raise ValueError('surya_table_invalid')
            # Refuse unrepresented prose inside table markup (outside cells/caption).
            if table_copy.get_text(' ', strip=True) != cell_text:
                raise ValueError('surya_table_unrepresented_text')
            segments.append({'kind': 'Table', 'text': cell_text, 'rows': rows, 'columns': columns, 'captionCount': len([c for c in node.find_all('caption', recursive=False) if c.get_text(' ', strip=True)])})
            return
        heading = getattr(node, 'name', None) in {'h1', 'h2', 'h3', 'h4', 'h5'}
        if heading:
            flush()
        for child in getattr(node, 'children', []):
            visit(child)
        if heading:
            flush('Heading')

    visit(block)
    flush()
    return segments


def normalize_blocks(ir, pages, explicit_cells=False):
    original_elements = ir['elements']
    original_regions = ir['regions']
    elements, regions, replacements = [], [], {}
    offset = 0
    for lines in pages:
        for line in lines:
            original = original_elements[offset]
            original_region = original_regions[offset]
            offset += 1
            segments = block_segments(line['block'])
            if not segments:
                raise ValueError('ocr_text_missing')
            region_ids = []
            for index, segment in enumerate(segments):
                element = copy.deepcopy(original)
                region = copy.deepcopy(original_region)
                suffix = '' if len(segments) == 1 else '-part-' + str(index + 1)
                element['id'] += suffix
                region['id'] += suffix
                region['elementId'] = element['id']
                region['geometry'] = 'Approximate'
                element['regionIds'] = [region['id']]
                element['kind'] = segment['kind']
                run = element['textRuns'][0]
                run['text'] = segment['text']
                run['regionId'] = region['id']
                run['direction'] = text_direction(segment['text'])
                run.pop('confidence', None)
                run.pop('language', None)
                language = text_language(segment['text'])
                if language is not None:
                    run['language'] = language
                if segment['kind'] == 'Table':
                    rows = segment['rows']
                    ir['schemaVersion'] = 'document-ir-v3'
                    element['table'] = {'columns': segment['columns'], 'rows': rows,
                                        'rowRegionIds': [region['id']] * len(rows)}
                    for caption in elements[-segment['captionCount']:] if segment['captionCount'] else []:
                        ir.setdefault('relations', []).append({'id': 'caption-' + caption['id'], 'type': 'CaptionOf',
                                                             'fromElementId': caption['id'], 'toElementId': element['id']})
                elements.append(element)
                regions.append(region)
                region_ids.append(region['id'])
            replacements[original_region['id']] = region_ids
    ir['schemaVersion'] = 'document-ir-v3'
    ir.setdefault('relations', [])
    ir['elements'], ir['regions'] = elements, regions
    for page in ir['pages']:
        page['readingOrder'] = [new_id for region_id in page['readingOrder'] for new_id in replacements[region_id]]


def run(profile, source, evidence, destination):
    if profile not in {'Fast', 'Balanced', 'Quality'}:
        raise ValueError('invalid_ocr_profile')
    network = assert_network_denied()
    max_tokens = MAX_TOKENS
    verify_runtime()
    if not 1 <= len(PdfReader(source, strict=True).pages) <= 20:
        raise ValueError('surya_page_limit_exceeded')
    directory = Path(destination).parent / 'surya-pages'
    directory.mkdir(mode=0o700)
    os.chmod(directory, 0o700)
    transport = directory / 'inference.sock'
    # AF_INET/AF_INET6 remain denied by seccomp in both the Python process and
    # its child. The backend speaks HTTP only over this attempt-owned Unix socket.
    command = [str(ROOT / 'backend/llama-server'), '-m', str(ROOT / 'surya-2.gguf'),
               '--mmproj', str(ROOT / 'surya-2-mmproj.gguf'), '-ngl', '0',
               '--no-mmproj-offload', '--host', str(transport), '--parallel', '1',
               '--ctx-size', '16384', '--alias', 'surya', '--jinja', '-t', '2', '-tb', '2']
    environment = dict(os.environ, LD_LIBRARY_PATH=str(ROOT / 'backend'))
    parent_pid = os.getpid()
    def child_lifetime():
        if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent_pid:
            os._exit(70)
    with (directory / 'server.log').open('wb') as log:
        server = subprocess.Popen(command, stdout=log, stderr=log, stdin=subprocess.DEVNULL,
                                  env=environment, preexec_fn=child_lifetime)
        try:
            deadline = time.monotonic() + 120
            while True:
                if server.poll() is not None or time.monotonic() >= deadline:
                    raise ValueError('surya_initialization_failed')
                try:
                    if request(transport, 'GET', '/health', timeout=1).get('status') == 'ok':
                        break
                except (OSError, ValueError, http.client.HTTPException):
                    time.sleep(0.2)
            pages = []
            provider_outputs = []
            for index, image in enumerate(render_pages(source)):
                DIAGNOSTIC.update(phase='Inference', pageIndex=index + 1)
                image = scale_to_fit(image)
                buffer = io.BytesIO()
                image.save(buffer, 'PNG')
                data = request(transport, 'POST', '/v1/chat/completions', {
                    'model': 'surya', 'messages': [{'role': 'user', 'content': [
                        {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()}},
                        {'type': 'text', 'text': PROMPT}]}],
                    'max_tokens': max_tokens, 'temperature': 0.0, 'top_p': 0.1}, timeout=600)
                (directory / f'page-{index + 1}.json').write_text(json.dumps(data, ensure_ascii=False))
                provider_outputs.append(data)
                DIAGNOSTIC['phase'] = 'GenerationValidation'
                choice = data['choices'][0]
                if choice.get('finish_reason') != 'stop' or not 0 < data['usage']['completion_tokens'] < max_tokens:
                    raise ValueError('surya_generation_incomplete')
                DIAGNOSTIC['phase'] = 'BlockParsing'
                lines = parse_blocks(choice['message']['content'], image)
                pages.append(lines)
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
    DIAGNOSTIC['phase'] = 'PdfEmission'
    create_searchable_pdf(source, destination, pages)
    DIAGNOSTIC['phase'] = 'PdfValidation'
    validation = validate_output(source, destination)
    ir, _ = create_document_ir(source, pages)
    DIAGNOSTIC['phase'] = 'IrNormalization'
    normalize_blocks(ir, pages)
    payload = Path(destination).read_bytes()
    result_warnings = ['ocr_review_important_numbers_and_meaning', 'ocr_block_geometry_approximate']
    Path(evidence).write_text(json.dumps({
        'schemaVersion': 'ocr-scanned-pdf-evidence-v1', 'documentIr': ir,
        'warnings': result_warnings,
        'profile': profile, 'languages': ['ara', 'eng'], 'jobs': 1,
        'sidecar': {'used': False, 'legalRepresentation': False},
        'output': {'mediaType': 'application/pdf', 'sha256': hashlib.sha256(payload).hexdigest(), 'sizeBytes': len(payload)},
        'normalizer': {'revision': NORMALIZER_REVISION},
        'validation': validation, 'adapter': {'id': ADAPTER, 'revision': REVISION},
        'providerOutputs': provider_outputs,
        'sandboxNetwork': network, 'transport': 'attempt-private-unix',
    }, ensure_ascii=False))


if __name__ == '__main__':
    try:
        if len(sys.argv) == 2 and sys.argv[1] == '--normalizer-revision-probe':
            print(NORMALIZER_REVISION)
        elif len(sys.argv) == 2 and sys.argv[1] == '--runtime-probe':
            verify_runtime()
            print(REVISION)
        elif len(sys.argv) == 6 and sys.argv[1] == 'ocr':
            run(*sys.argv[2:])
        else:
            raise SystemExit(64)
    except Exception as error:
        if len(sys.argv) == 6:
            directory = Path(sys.argv[5]).parent / 'surya-pages'
            diagnostics = {'schemaVersion': 'surya-failure-evidence-v1',
                           'type': type(error).__name__, 'message': str(error)[:2048], **DIAGNOSTIC}
            # Raw engine content is private evidence, never a public error/log.
            responses = sorted(directory.glob('page-*.json')) if directory.exists() else []
            diagnostics['providerOutputs'] = [path.read_text()[:65536] for path in responses[:20]]
            log = directory / 'server.log'
            if log.exists():
                with log.open('rb') as stream:
                    stream.seek(max(0, log.stat().st_size - 32768))
                    diagnostics['backendLogTail'] = stream.read(32768).decode('utf8', errors='replace')
            # Keep the complete JSON under the reader's 1MiB bound.
            while len(json.dumps(diagnostics).encode()) > 1024 * 1024 and diagnostics['providerOutputs']:
                diagnostics['providerOutputs'].pop(0)
                diagnostics['providerOutputsTruncated'] = True
            Path(sys.argv[4]).with_name('surya-failure.json').write_text(json.dumps(diagnostics))
        # Raw model data belongs only in attempt-owned evidence, never Worker logs.
        print('surya_ocr_failed', file=sys.stderr)
        raise SystemExit(65)
