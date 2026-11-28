# Transcription runtime

Local transcription uses Whisper large-v3 on CPU, int8_float32, beam 10,
automatic language detection and Silero VAD. Runtime file hashes and source
revision are pinned in `src/execution/adapters/whisper-runtime-manifest.json`.
Place the five converted model files and `REVISION` in the ignored
`model-assets/whisper-large-v3/` directory before building Docker. The build
verifies every file hash; assets are read offline and no fallback is used.

Cloud mode offers the six explicit choices in
`src/execution/cloud-transcribe-models.ts`, with MAI Transcribe 2 as its default
and Whisper Large v3 as its budget option. Every upload requires disclosure
approval. Credentials remain in the Worker; actual usage cost belongs to its
Operation Run.

The retired ASR comparison corpus, reports, scripts, thresholds and rejected
model adapters are removed at the Owner's request. Future model comparisons
use fresh inputs and run the candidate and current model on those same inputs.
Keep only focused behavioral tests and real Docker integration coverage for
the production choices. Historical database selections remain immutable;
the upgrade retires obsolete choices and migrates saved local workflows.
