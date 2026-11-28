import math
import struct
import sys
import wave


def generate_test_wav(output_path: str, duration_seconds: float = 1.0, sample_rate: int = 44100) -> None:
    num_frames = int(duration_seconds * sample_rate)
    with wave.open(output_path, "wb") as wf:
        wf.setnchannels(2)  # Stereo
        wf.setsampwidth(2)  # 16-bit
        wf.setframerate(sample_rate)
        # Generate 440 Hz tone (A4)
        frames = bytearray()
        for i in range(num_frames):
            sample = int(12000 * math.sin(2 * math.pi * 440.0 * i / sample_rate))
            frames.extend(struct.pack("<hh", sample, sample))
        wf.writeframes(frames)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: generate_test_media.py <output_wav_path> [duration_seconds]")
        sys.exit(1)
    duration = float(sys.argv[2]) if len(sys.argv) > 2 else 1.0
    generate_test_wav(sys.argv[1], duration)
