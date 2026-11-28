# Optional public BGE build assets

`bge-reranker-v2-m3/` may contain the six exact public files pinned by
`src/execution/adapters/bge_rerank.py`. They are ignored by Git. Docker's context
whitelists only those file names and the tracked empty directory marker.

When all six files are present, the image reuses them instead of downloading
2.3 GB again. Otherwise Docker fetches the pinned Hugging Face revision as usual.
In either case the completed image build verifies every file's SHA-256; a wrong
cache fails the build. Each actual BGE process verifies them again. The cache
never bypasses the runtime, the canonical Docker acceptance command, or readiness
policy checks. No document, query, credential or private setting belongs here.

## Whisper large-v3

`whisper-large-v3/` holds the approved converted int8_float32 assets. See
[transcription runtime](../docs/transcription.md) and the checked-in runtime manifest.
This directory is a production dependency, not a retained comparison.
