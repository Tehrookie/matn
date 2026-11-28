"""Exercise faster-whisper's real audio decoder without loading a model."""

import io
import json
import wave
from importlib.metadata import version

from faster_whisper.audio import decode_audio


audio = io.BytesIO()
with wave.open(audio, "wb") as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(16000)
    output.writeframes(b"\x00\x00" * 1600)
audio.seek(0)

decoded = decode_audio(audio, sampling_rate=16000)
assert decoded.shape == (1600,), decoded.shape
assert not decoded.any(), "Silent PCM must decode to silence"
print(json.dumps({
    "fasterWhisper": version("faster-whisper"),
    "pyav": version("av"),
    "decodedSamples": len(decoded),
    "modelLoaded": False,
}))
