"""Fast local option; preserve the original recognizer and explicit quality warning."""
import json
from pathlib import Path
import sys
from ocr_pdf_layout import (run_paddle_ocr, assert_pinned_runtime, PADDLEPADDLE_VERSION,
    PADDLEOCR_VERSION, DETECTION_MODEL_SHA256, RECOGNITION_MODEL_SHA256)

if __name__ == '__main__':
    if len(sys.argv) == 2 and sys.argv[1] == '--runtime-probe':
        assert_pinned_runtime()
        print('|'.join([PADDLEPADDLE_VERSION, PADDLEOCR_VERSION, DETECTION_MODEL_SHA256, RECOGNITION_MODEL_SHA256]))
        raise SystemExit(0)
    if len(sys.argv) != 6 or sys.argv[1] != 'ocr':
        raise SystemExit(64)
    run_paddle_ocr(*sys.argv[2:])
    path = Path(sys.argv[4])
    evidence = json.loads(path.read_text())
    evidence['adapter'] = dict(evidence['adapter'], id='paddleocr-local-fast', revision='paddleocr-local-fast-adapter-v1')
    evidence['warnings'] = sorted(set(evidence['warnings'] + ['ocr_fast_known_important_number_and_prose_loss', 'ocr_review_important_numbers_and_meaning']))
    path.write_text(json.dumps(evidence, ensure_ascii=False))
