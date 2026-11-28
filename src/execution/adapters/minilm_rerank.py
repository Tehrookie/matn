"""Pinned multilingual MiniLM L6 FP32: local files only, no remote code."""
import hashlib
import json
import os
import sys
from pathlib import Path
from rerank_scoring import score_pairs

MODEL_NAME = 'unicamp-dl/mMiniLM-L6-v2-mmarco-v2'
MODEL_REVISION = '8ed6820748716827e99e8f39505eaa121169c1a1'
FILE_HASHES = {'sentencepiece.bpe.model': 'cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865', 'special_tokens_map.json': '378eb3bf733eb16e65792d7e3fda5b8a4631387ca04d2015199c4d4f22ae554d', 'tokenizer_config.json': 'b9cac9252f99dacb3633552786cb6b71c0771d2472c0280514909906fb9b7914', 'config.json': '63b22ce780f625569e1ef76ef32de32d605a9964056171d99a711d188be9dd1f', 'tokenizer.json': 'bb9b918c5b9eddf4c30e8c1e735f3adde8dd3dab7773015295008f289f50ead4', 'pytorch_model.bin': '4d8c8ebbe711409bcaa613f496e2029c7e31a487edb80ad5691020ef2b0205cb'}

def verify_model(path):
    for name, expected in FILE_HASHES.items():
        digest = hashlib.sha256()
        with (path / name).open('rb') as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise ValueError('MiniLM asset hash mismatch')
    revision = path / 'REVISION'
    if revision.exists() and revision.read_text(encoding='ascii').strip() != MODEL_REVISION:
        raise ValueError('MiniLM revision mismatch')

def load_model(path):
    import torch
    from transformers import AutoTokenizer, AutoModelForSequenceClassification
    path = Path(path)
    verify_model(path)
    tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    model = AutoModelForSequenceClassification.from_pretrained(
        path, local_files_only=True, trust_remote_code=False, torch_dtype=torch.float32, use_safetensors=False)
    model.eval()
    return tokenizer, model

def evaluate(tokenizer, model, payload):
    if len(payload['candidates']) > 20:
        raise ValueError('MiniLM accepts at most 20 candidates')
    return score_pairs(tokenizer, model, payload['query'], payload['candidates'])

if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--serve':
        from model_runtime import serve_model
        serve_model(load_model, evaluate, 'scores')
    elif len(sys.argv) > 1 and sys.argv[1] == '--runtime-probe':
        tokenizer, model = load_model(sys.argv[2])
        print(json.dumps({'status':'ready', 'model':MODEL_NAME, 'revision':MODEL_REVISION,
                          'sampleScore':score_pairs(tokenizer, model, 'test', [{'chunkId':'probe', 'text':'public fixture'}])[0]['score']}))
    else:
        raise ValueError('Use the bounded resident protocol or runtime probe')
