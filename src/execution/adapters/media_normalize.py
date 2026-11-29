import hashlib
import json
import os
import socket
import subprocess
import sys
import wave
from datetime import datetime, timezone


def assert_network_denied() -> str:
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except PermissionError:
        return "Denied"
    probe.close()
    raise RuntimeError("network_sandbox_not_enforced")


def probe_input(input_path: str) -> tuple[str | None, float | None]:
    cmd = [
        "/usr/bin/ffprobe",
        "-v", "error",
        "-show_entries", "format=format_name,duration",
        "-of", "json",
        input_path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode == 0:
            data = json.loads(proc.stdout)
            format_info = data.get("format", {})
            format_name = format_info.get("format_name")
            duration_str = format_info.get("duration")
            duration = float(duration_str) if duration_str is not None else None
            return format_name, duration
    except Exception:
        pass
    return None, None


def normalize(input_path: str, output_wav_path: str, output_json_path: str, bounds: list[str]) -> None:
    sandbox_network = assert_network_denied()

    if not os.path.isfile(input_path) or os.path.getsize(input_path) == 0:
        sys.stderr.write("media_validation_failed: input file missing or empty\n")
        sys.exit(1)

    input_format, input_duration = probe_input(input_path)
    if input_format is None:
        sys.stderr.write("media_validation_failed: input media format unreadable or corrupt\n")
        sys.exit(1)

    seek_args = []
    duration_args = []
    excerpt_duration = None
    if bounds:
        start, end = map(int, bounds)
        if start < 0 or end <= start or (input_duration is not None and end > input_duration + 0.1):
            sys.stderr.write("media_validation_failed: excerpt outside input duration\n")
            sys.exit(1)
        excerpt_duration = end - start
        seek_args = ["-ss", str(start)]
        duration_args = ["-t", str(excerpt_duration)]

    cmd = [
        "/usr/bin/ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel", "error",
        *seek_args,
        "-i", input_path,
        *duration_args,
        "-vn",
        "-acodec", "pcm_s16le",
        "-ar", "16000",
        "-ac", "1",
        "-f", "wav",
        "-y",
        output_wav_path,
    ]

    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        stderr_lower = proc.stderr.lower()
        if (
            "invalid data found" in stderr_lower
            or "header missing" in stderr_lower
            or "corrupt" in stderr_lower
            or "error opening input" in stderr_lower
            or "could not find codec parameters" in stderr_lower
            or "invalid argument" in stderr_lower
        ):
            sys.stderr.write(f"media_validation_failed: {proc.stderr.strip()}\n")
        else:
            sys.stderr.write(f"media_normalization_failed: {proc.stderr.strip()}\n")
        sys.exit(2)

    if not os.path.isfile(output_wav_path) or os.path.getsize(output_wav_path) < 44:
        sys.stderr.write("media_validation_failed: output wav file truncated or missing\n")
        sys.exit(3)

    try:
        with wave.open(output_wav_path, "rb") as wf:
            channels = wf.getnchannels()
            sample_width = wf.getsampwidth()
            framerate = wf.getframerate()
            frames = wf.getnframes()
            comptype = wf.getcomptype()
    except Exception as e:
        sys.stderr.write(f"media_validation_failed: invalid wav header: {e}\n")
        sys.exit(4)

    if channels != 1 or sample_width != 2 or framerate != 16000 or comptype != "NONE":
        sys.stderr.write(
            f"media_validation_failed: expected mono 16kHz 16-bit PCM, got "
            f"channels={channels}, sample_width={sample_width}, framerate={framerate}, comptype={comptype}\n"
        )
        sys.exit(5)

    duration_seconds = round(frames / 16000.0, 4)
    if excerpt_duration is not None and abs(duration_seconds - excerpt_duration) > 0.1:
        sys.stderr.write("media_validation_failed: excerpt duration differs from requested duration\n")
        sys.exit(5)
    file_size_bytes = os.path.getsize(output_wav_path)

    hasher = hashlib.sha256()
    with open(output_wav_path, "rb") as f:
        while chunk := f.read(65536):
            hasher.update(chunk)
    file_sha256 = hasher.hexdigest()

    evidence = {
        "schemaVersion": "media-normalize-evidence-v1",
        "sampleRate": 16000,
        "channels": 1,
        "codec": "pcm_s16le",
        "sizeBytes": file_size_bytes,
        "sha256": file_sha256,
        "durationSeconds": duration_seconds,
        "sandboxNetwork": sandbox_network,
        "normalizedAt": datetime.now(timezone.utc).isoformat(),
    }
    if input_format is not None:
        evidence["inputFormat"] = input_format

    output = {
        "result": {
            "schemaVersion": "media-normalize-v1",
            "sampleRate": 16000,
            "channels": 1,
            "codec": "pcm_s16le",
            "format": "wav",
            "durationSeconds": duration_seconds,
            "sizeBytes": file_size_bytes,
            "sha256": file_sha256,
        },
        "evidence": evidence,
    }

    with open(output_json_path, "w", encoding="utf-8") as out:
        json.dump(output, out, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    if len(sys.argv) not in (4, 6):
        sys.stderr.write("Usage: media_normalize.py <input> <output_wav> <output_json> [start end]\n")
        sys.exit(64)
    normalize(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:])
