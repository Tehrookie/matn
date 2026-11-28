import resource
import hashlib
import json
import os
import sys
from pathlib import Path

EXPECTED_HASHES = {
    "config.json": "69137736cab8b8903a07fe8afaafdda25aac55415a12a55d1bffa9f581abf959",
    "model.safetensors": "1a55775f53449dac10a2bcbc312469fac40b96d53198c407081a831f81c98477",
    "sentencepiece.bpe.model": "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865",
    "special_tokens_map.json": "d05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7",
    "tokenizer.json": "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
    "tokenizer_config.json": "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b",
}

DEFAULT_MODEL_PATH = os.environ.get(
    "E5_MODEL_PATH",
    "/opt/e5-models/intfloat-multilingual-e5-small"
)


def verify_model_files(model_path: str) -> None:
    path = Path(model_path)
    if not path.is_dir():
        raise FileNotFoundError(f"E5 model directory not found: {model_path}")

    for filename, expected_hash in EXPECTED_HASHES.items():
        file_path = path / filename
        if not file_path.is_file():
            raise FileNotFoundError(f"E5 model file missing: {filename}")
        observed_hash = hashlib.sha256(file_path.read_bytes()).hexdigest()
        if observed_hash != expected_hash:
            raise ValueError(
                f"E5 model file hash mismatch for {filename}: observed {observed_hash}, expected {expected_hash}"
            )


def load_e5(model_path: str):
    from transformers import AutoTokenizer, AutoModel
    import torch

    tokenizer = AutoTokenizer.from_pretrained(model_path, local_files_only=True)
    model = AutoModel.from_pretrained(model_path, local_files_only=True)
    model.eval()
    return tokenizer, model


def embed_texts(tokenizer, model, texts: list[str]) -> list[list[float]]:
    if not texts:
        return []

    import torch
    import torch.nn.functional as F

    token_lengths = tokenizer(texts, add_special_tokens=True, truncation=False)["input_ids"]
    if any(len(tokens) > 512 for tokens in token_lengths):
        raise ValueError("E5 input exceeds 512 tokens; refusing silent truncation")

    inputs = tokenizer(
        texts,
        max_length=512,
        padding=True,
        truncation=False,
        return_tensors="pt"
    )

    with torch.no_grad():
        outputs = model(**inputs)
        mask = inputs["attention_mask"][..., None].bool()
        sum_mask = inputs["attention_mask"].sum(dim=1, keepdim=True).clamp(min=1e-9)
        embeddings = outputs.last_hidden_state.masked_fill(~mask, 0.0).sum(dim=1) / sum_mask
        embeddings = F.normalize(embeddings, p=2, dim=1)

    return embeddings.tolist()


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        from model_runtime import serve_model
        def load(path):
            verify_model_files(path)
            return load_e5(path)
        serve_model(load, lambda tokenizer, model, payload: embed_texts(tokenizer, model, payload["texts"]), "vectors")
        return
    if len(sys.argv) > 1 and sys.argv[1] == "--runtime-probe":
        model_path = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_MODEL_PATH
        verify_model_files(model_path)
        tokenizer, model = load_e5(model_path)
        sample = embed_texts(tokenizer, model, ["passage: test", "query: test"])
        print(json.dumps({
            "status": "ready",
            "model": "intfloat/multilingual-e5-small",
            "dimensions": len(sample[0]) if sample else 384,
            "verifiedFiles": list(EXPECTED_HASHES.keys())
        }))
        return

    raw_input = sys.stdin.read()
    if not raw_input.strip():
        print(json.dumps({"vectors": []}))
        return

    payload = json.loads(raw_input)
    texts = payload.get("texts", [])
    model_path = payload.get("modelPath", DEFAULT_MODEL_PATH)

    verify_model_files(model_path)
    tokenizer, model = load_e5(model_path)
    vectors = embed_texts(tokenizer, model, texts)

    usage = resource.getrusage(resource.RUSAGE_SELF)
    print(json.dumps({"vectors": vectors, "resourceUsage": {
        "cpuMilliseconds": (usage.ru_utime + usage.ru_stime) * 1000,
        "peakRssBytes": usage.ru_maxrss * 1024
    }}))


if __name__ == "__main__":
    main()
