import hashlib
import json
import math
import os
import re
import socket
import sys
import wave
from datetime import datetime, timezone
from importlib.metadata import version as package_version

from adapter_common import normalize_scoring_text


from pathlib import Path

MANIFEST = json.loads(Path(__file__).with_name("whisper-runtime-manifest.json").read_text())
MODEL_REVISIONS = {MANIFEST["model"]: MANIFEST["revision"]}


def assert_network_denied() -> str:
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except PermissionError:
        return "Denied"
    probe.close()
    raise RuntimeError("network_sandbox_not_enforced")


def runtime_probe() -> None:
    try:
        import av
        import ctranslate2
        import faster_whisper
        import onnxruntime
    except ImportError as e:
        sys.stderr.write(f"runtime_probe_failed: import error: {e}\n")
        sys.exit(1)

    if av.__version__ != "18.1.0":
        sys.stderr.write(f"runtime_probe_failed: incompatible PyAV {av.__version__}, expected 18.1.0\n")
        sys.exit(5)

    model_dir = os.environ.get("WHISPER_MODELS_PATH", "/opt/whisper-models")
    required_models = ["large-v3"]
    for m in required_models:
        m_path = os.path.join(model_dir, m)
        if not os.path.isdir(m_path):
            sys.stderr.write(f"runtime_probe_failed: model directory missing: {m_path}\n")
            sys.exit(2)
        model_bin = os.path.join(m_path, "model.bin")
        config_json = os.path.join(m_path, "config.json")
        revision_file = os.path.join(m_path, "REVISION")
        if not os.path.isfile(model_bin) or not os.path.isfile(config_json) or not os.path.isfile(revision_file):
            sys.stderr.write(f"runtime_probe_failed: model files missing in {m_path}\n")
            sys.exit(3)
        with open(revision_file, "r", encoding="ascii") as revision_input:
            if revision_input.read().strip() != MODEL_REVISIONS[m]:
                sys.stderr.write(f"runtime_probe_failed: model revision mismatch in {m_path}\n")
                sys.exit(4)

    fw_version = getattr(faster_whisper, "__version__", "1.2.1")
    ct2_version = getattr(ctranslate2, "__version__", "4.8.2")
    ort_version = getattr(onnxruntime, "__version__", "1.30.0")

    print(f"{fw_version}|{ct2_version}|{ort_version}|{MODEL_REVISIONS['large-v3']}|{av.__version__}")
    sys.exit(0)


def transcribe(profile: str, input_wav_path: str, output_json_path: str, output_txt_path: str = None) -> None:
    sandbox_network = assert_network_denied()

    if not os.path.isfile(input_wav_path) or os.path.getsize(input_wav_path) < 44:
        sys.stderr.write("media_validation_failed: input wav file missing or too small\n")
        sys.exit(1)

    try:
        with wave.open(input_wav_path, "rb") as wf:
            channels = wf.getnchannels()
            sample_width = wf.getsampwidth()
            framerate = wf.getframerate()
            frames = wf.getnframes()
            comptype = wf.getcomptype()
    except Exception as e:
        sys.stderr.write(f"media_validation_failed: invalid wav header: {e}\n")
        sys.exit(1)

    if channels != 1 or sample_width != 2 or framerate != 16000 or comptype != "NONE":
        sys.stderr.write(
            f"media_validation_failed: expected mono 16kHz 16-bit PCM, got "
            f"channels={channels}, sample_width={sample_width}, framerate={framerate}, comptype={comptype}\n"
        )
        sys.exit(1)

    if profile != "Quality":
        sys.stderr.write("invalid_profile: local transcription uses Quality\n")
        sys.exit(64)
    model_name = "large-v3"
    beam_size = 10
    vad = True

    model_dir = os.environ.get("WHISPER_MODELS_PATH", "/opt/whisper-models")
    model_path = os.path.join(model_dir, model_name)
    if not os.path.isdir(model_path) or not os.path.isfile(os.path.join(model_path, "model.bin")):
        sys.stderr.write(f"sandbox_unavailable: model asset missing for {model_name} at {model_path}\n")
        sys.exit(70)

    try:
        from faster_whisper import WhisperModel
    except ImportError as e:
        sys.stderr.write(f"sandbox_unavailable: faster-whisper not installed: {e}\n")
        sys.exit(70)

    try:
        model = WhisperModel(
            model_path,
            device="cpu",
            compute_type="int8_float32",
            local_files_only=True,
            cpu_threads=2,
        )
    except Exception as e:
        sys.stderr.write(f"sandbox_unavailable: failed to initialize WhisperModel: {e}\n")
        sys.exit(70)

    actual_compute_type = getattr(model.model, "compute_type", None)
    if actual_compute_type not in ['int8_float32']:
        raise RuntimeError("backend_compute_type_unverified")

    vad_parameters = dict(min_silence_duration_ms=500) if vad else None

    def decode(word_timestamps):
        segments_gen, info = model.transcribe(
            input_wav_path,
            beam_size=beam_size,
            vad_filter=vad,
            vad_parameters=vad_parameters,
            word_timestamps=word_timestamps,
            no_speech_threshold=0.6,
            condition_on_previous_text=False,
        )

        segments = []
        for s in segments_gen:
            txt = s.text.strip()
            if not txt:
                continue
            # Suppress hallucination on silence if no speech probability is high
            if getattr(s, "no_speech_prob", 0) > 0.8:
                continue
            segments.append({
                "id": len(segments),
                "start": float(s.start),
                "end": float(s.end),
                "text": txt,
            })
        return segments, info

    pcm_duration = frames / framerate
    timing = {"policy": "bounded-token-timestamps-v1", "pcmFrames": frames,
              "sampleRate": framerate, "pcmDurationSeconds": pcm_duration,
              "decoderSegments": [], "alignmentSegments": None, "corrections": []}
    timing_warnings = []
    try:
        segments, info = decode(False)
        timing["decoderDurationSeconds"] = info.duration
        timing["decoderSegments"] = [dict(s) for s in segments]
        # Token timestamps have a 20 ms quantum. Large overruns are decoded again
        # with acoustic word alignment, never clipped to manufacture valid output.
        needs_alignment = any(math.isfinite(s["end"]) and
                              s["end"] - pcm_duration > 0.020 + 1e-9 for s in segments)
        structurally_valid = all(
            math.isfinite(s["start"]) and math.isfinite(s["end"])
            and 0 <= s["start"] < pcm_duration and s["end"] > s["start"]
            and (i == 0 or s["start"] >= segments[i - 1]["end"])
            for i, s in enumerate(segments))
        if needs_alignment and structurally_valid:
            try:
                aligned, _ = decode(True)
                timing["alignmentSegments"] = [dict(s) for s in aligned]
                if (len(aligned) == len(segments) and
                        all(a["text"] == s["text"] for a, s in zip(aligned, segments))):
                    segments = aligned
                    timing_warnings.append("timestamp_alignment_recomputed")
                else:
                    timing_warnings.append("timestamp_alignment_unusable")
            except Exception:
                timing["alignmentFailure"] = "alignment_decode_failed"
                timing_warnings.append("timestamp_alignment_unusable")
        # Only a positive interval with a small finite token quantization overrun
        # can be bounded. Preserve malformed/large intervals for Worker rejection.
        for segment in segments:
            start, end = segment["start"], segment["end"]
            if (math.isfinite(start) and math.isfinite(end) and 0 <= start < pcm_duration
                    and end > start and 0 < end - pcm_duration <= 0.020 + 1e-9):
                segment["end"] = math.floor(pcm_duration * 1000) / 1000
                timing["corrections"].append({"segmentId": segment["id"],
                    "decoderEnd": end, "boundedEnd": segment["end"]})
                timing_warnings.append("timestamp_quantization_bounded")
            segment["start"] = round(segment["start"], 3)
            segment["end"] = round(segment["end"], 3)
    except Exception as e:
        sys.stderr.write(f"transcription_failed: faster-whisper error: {e}\n")
        sys.exit(2)

    strict_transcript = " ".join(s["text"] for s in segments).strip()
    scoring_view = normalize_scoring_text(strict_transcript)

    warnings = list(dict.fromkeys(timing_warnings))
    if info.duration < 0.1:
        warnings.append("short_audio_duration")
    if info.language_probability and info.language_probability < 0.5:
        warnings.append("low_language_confidence")
    if not segments:
        warnings.append("silence_detected")

    st_bytes = strict_transcript.encode("utf-8")
    sc_bytes = scoring_view.encode("utf-8")
    st_sha256 = hashlib.sha256(st_bytes).hexdigest()
    sc_sha256 = hashlib.sha256(sc_bytes).hexdigest()

    result = {
        "schemaVersion": "transcribe-v1",
        "transcript": strict_transcript,
        "normalizedScoringView": scoring_view,
        "segments": segments,
        "language": info.language,
        "languageProbability": round(info.language_probability, 4) if info.language_probability else None,
        "durationSeconds": round(pcm_duration, 3),
        "profile": profile,
        "model": model_name,
        "computeType": "int8_float32",
        "vad": vad,
        "beamSize": beam_size,
    }

    evidence = {
        "schemaVersion": "transcribe-evidence-v1",
        "actualComputeType": actual_compute_type,
        "adapter": {
            "id": "faster-whisper-large-v3",
            "revision": "faster-whisper-large-v3-adapter-v1",
        },
        "runtime": {
            "package": "faster-whisper-runtime",
            "version": "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0",
            "audioDecoder": {"id": "pyav", "revision": package_version("av")},
        },
        "model": {
            "name": model_name,
            "revision": MODEL_REVISIONS[model_name],
            "computeType": "int8_float32",
        },
        "vad": {
            "enabled": vad,
            "config": "silero-vad-v6" if vad else None,
        },
        "beamSize": beam_size,
        "language": info.language,
        "languageProbability": round(info.language_probability, 4) if info.language_probability else None,
        "durationSeconds": round(pcm_duration, 3),
        "segmentCount": len(segments),
        "timing": timing,
        "strictTranscriptSha256": st_sha256,
        "strictTranscriptSizeBytes": len(st_bytes),
        "scoringViewSha256": sc_sha256,
        "scoringViewSizeBytes": len(sc_bytes),
        "sandboxNetwork": sandbox_network,
        "transcribedAt": datetime.now(timezone.utc).isoformat(),
    }

    output = {
        "result": result,
        "evidence": evidence,
        "strictTranscript": strict_transcript,
        "normalizedScoringView": scoring_view,
        "warnings": warnings,
    }

    with open(output_json_path, "w", encoding="utf-8") as out:
        json.dump(output, out, ensure_ascii=False, separators=(",", ":"))

    if output_txt_path:
        with open(output_txt_path, "w", encoding="utf-8") as out:
            out.write(strict_transcript)


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--runtime-probe":
        runtime_probe()
    elif len(sys.argv) in (4, 5):
        profile_arg = sys.argv[1]
        input_wav = sys.argv[2]
        output_json = sys.argv[3]
        output_txt = sys.argv[4] if len(sys.argv) == 5 else None
        transcribe(profile_arg, input_wav, output_json, output_txt)
    else:
        sys.stderr.write("Usage: whisper_transcribe.py <profile> <input_wav> <output_json> [output_txt]\n")
        sys.stderr.write("       whisper_transcribe.py --runtime-probe\n")
        sys.exit(64)
