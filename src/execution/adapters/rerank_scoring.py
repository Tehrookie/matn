"""Shared local cross-encoder pair scoring for the approved rerankers."""
import os


def score_pairs(tokenizer, model, query: str, candidates: list[dict]) -> list[dict]:
    if not candidates:
        return []

    import torch

    texts = [c["text"] for c in candidates]
    pairs = [[query, text] for text in texts]

    batch_size = int(os.environ.get("RETRIEVAL_MODEL_BATCH_SIZE", "20"))
    if batch_size < 1 or batch_size > 20:
        raise ValueError("Invalid RETRIEVAL_MODEL_BATCH_SIZE")
    scores = []
    for start in range(0, len(pairs), batch_size):
        inputs = tokenizer(
            pairs[start:start + batch_size], padding=True, truncation=True,
            max_length=512, return_tensors="pt")
        with torch.no_grad():
            logits = model(**inputs).logits
            logits = logits[:, 1] if logits.dim() == 2 and logits.shape[-1] > 1 else logits.squeeze(-1)
            scores.extend([float(logits.item())] if logits.dim() == 0 else [float(s) for s in logits.tolist()])

    return [
        {"chunkId": candidates[i]["chunkId"], "score": float(scores[i])}
        for i in range(len(candidates))
    ]
