"""Pinned local FP32 BGE reranking. No remote code, network or score normalization."""
import hashlib
import json
import os
import resource
import sys
from pathlib import Path

from rerank_scoring import score_pairs

MODEL_NAME = "BAAI/bge-reranker-v2-m3"
MODEL_REVISION = "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e"
FILE_HASHES = {
    "config.json": "13dcd6c31d9fec9d1d8e158702072f62d7fa7d312a64b9fe057bec9a08cfe41a",
    "model.safetensors": "d9e3e081faff1eefb84019509b2f5558fd74c1a05a2c7db22f74174fcedb5286",
    "sentencepiece.bpe.model": "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865",
    "special_tokens_map.json": "8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835",
    "tokenizer.json": "69564b696052886ed0ac63fa393e928384e0f8caada38c1f4864a9bfbf379c15",
    "tokenizer_config.json": "7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4",
}


def verify_model(path):
    if (path / "REVISION").read_text(encoding="ascii").strip() != MODEL_REVISION:
        raise ValueError("BGE revision mismatch")
    for name, expected in FILE_HASHES.items():
        digest = hashlib.sha256()
        with (path / name).open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise ValueError("BGE asset hash mismatch: " + name)


def load_model(path):
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer
    verify_model(path)
    torch.set_num_threads(int(os.environ.get("RETRIEVAL_MODEL_THREADS", "4")))
    tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    model = AutoModelForSequenceClassification.from_pretrained(
        path, local_files_only=True, trust_remote_code=False,
        use_safetensors=True, torch_dtype=torch.float32,
    )
    model.eval()
    return tokenizer, model


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        from model_runtime import serve_model
        def evaluate(tokenizer, model, payload):
            if len(payload["candidates"]) > 20:
                raise ValueError("BGE accepts at most 20 candidates")
            return score_pairs(tokenizer, model, payload["query"], payload["candidates"])
        serve_model(lambda path: load_model(Path(path)), evaluate, "scores")
        return
    default = os.environ.get("BGE_MODEL_PATH", "/opt/bge-models/bge-reranker-v2-m3")
    if len(sys.argv) > 1 and sys.argv[1] == "--runtime-probe":
        path = Path(sys.argv[2] if len(sys.argv) > 2 else default)
        tokenizer, model = load_model(path)
        scores = score_pairs(tokenizer, model, "test", [{"chunkId": "test-1", "text": "sample"}])
        print(json.dumps({"status": "ready", "model": MODEL_NAME, "revision": MODEL_REVISION,
                          "dtype": "float32", "sampleScore": scores[0]["score"]}))
        return
    payload = json.load(sys.stdin)
    candidates = payload["candidates"]
    if len(candidates) > 20:
        raise ValueError("BGE accepts at most 20 candidates")
    tokenizer, model = load_model(Path(payload.get("modelPath", default)))
    scores = score_pairs(tokenizer, model, payload["query"], candidates)
    usage = resource.getrusage(resource.RUSAGE_SELF)
    print(json.dumps({"scores": scores, "resourceUsage": {
        "cpuMilliseconds": (usage.ru_utime + usage.ru_stime) * 1000,
        "peakRssBytes": usage.ru_maxrss * 1024,
    }}))


if __name__ == "__main__":
    main()
