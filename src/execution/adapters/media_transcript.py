import html
import json
import math
import re
import sys
from itertools import islice
from pathlib import Path
from urllib.parse import urlsplit

MAX_BYTES = 4 * 1024 * 1024
FORMATS = ("json3", "vtt", "srt")
TIMING = re.compile(r"^(\S+)\s+-->\s+(\S+)")


def seconds(value):
    parts = value.replace(",", ".").split(":")
    return sum(float(part) * 60 ** scale for scale, part in enumerate(reversed(parts)))


def cues(raw, extension):
    if extension == "json3":
        for event in json.loads(raw).get("events", []):
            if "tStartMs" not in event or "dDurationMs" not in event:
                continue
            start = event["tStartMs"] / 1000
            yield start, start + event["dDurationMs"] / 1000, "".join(
                segment.get("utf8", "") for segment in event.get("segs", [])
            )
    else:
        for block in re.split(r"\r?\n[ \t]*\r?\n", raw):
            lines = block.splitlines()
            for index, line in enumerate(lines):
                match = TIMING.match(line.strip())
                if match:
                    yield seconds(match[1]), seconds(match[2]), "\n".join(lines[index + 1:])
                    break


def transcript(raw, extension, bounds):
    if extension == "txt":
        return raw.strip() if not bounds else ""
    lines = []
    for start, end, source in cues(raw, extension):
        if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start:
            continue
        if bounds and (end <= bounds["startSeconds"] or start >= bounds["endSeconds"]):
            continue
        line = " ".join(html.unescape(re.sub(r"<[^>]*>", "", source)).split())
        if line and (not lines or lines[-1] != line):
            lines.append(line)
    return "\n".join(lines)


def language_order(tracks, preferred):
    return sorted(tracks, key=lambda tag: (
        tag != preferred, not tag.endswith("-orig"),
        tag.split("-", 1)[0] not in {"ar", "en"}, tag,
    ))


def caption_candidates(info):
    preferred = info.get("language") or next(
        (item["language"] for item in reversed(info.get("formats") or []) if item.get("language")), ""
    )
    for kind, key in (("manual", "subtitles"), ("automatic", "automatic_captions")):
        tracks = info.get(key) or {}
        languages = language_order(tracks, preferred)
        original = [tag for tag in languages if tag.endswith("-orig")]
        if kind == "automatic" and info.get("extractor") == "youtube":
            languages = original or [tag for tag in languages if tag == preferred]
        for tag in languages:
            if tag in {"live_chat", "comments"}:
                continue
            entries = tracks[tag]
            for extension in FORMATS:
                entry = next((item for item in entries if item.get("ext") == extension
                              and item.get("protocol") in (None, "http", "https")), None)
                if entry:
                    yield kind, tag.removesuffix("-orig"), extension, entry


def read_caption(downloader, url, expected=None):
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("unsupported caption address")
    with downloader.urlopen(url) as response:
        content_type = (response.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if content_type in {"text/html", "application/xhtml+xml"} or expected and content_type not in expected:
            raise ValueError("unsupported caption media type")
        raw = response.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("caption too large")
    return raw.decode("utf-8-sig")


class QuietLogger:
    def debug(self, _message): pass
    def warning(self, _message): pass
    def error(self, _message): pass


def find_transcript(output, config_path, proxy, timeout):
    # Reuse the pinned extractor and the broker selected by the Worker.
    sys.path.insert(0, "/opt/youtube-media")
    from yt_dlp import YoutubeDL

    config = json.loads(Path(config_path).read_text())
    source = sys.stdin.readline().strip()
    bounds = config.get("audioRange")
    options = {
        "cachedir": False, "noplaylist": True, "extract_flat": "in_playlist",
        "skip_download": True, "ignore_no_formats_error": True, "ignoreconfig": True,
        "proxy": proxy, "socket_timeout": min(int(timeout), 12), "retries": 0,
        "js_runtimes": {"node": {}}, "logger": QuietLogger(),
        **({"cookiefile": config["cookiePath"]} if config.get("cookiePath") else {}),
        **({"http_headers": config["headers"]} if config.get("headers") else {}),
    }
    extension = Path(urlsplit(source).path).suffix.removeprefix(".").lower()
    unavailable = False
    with YoutubeDL(options) as downloader:
        if extension in {"vtt", "srt", "txt"} and not (extension == "txt" and bounds):
            expected = {"text/plain"} if extension == "txt" else None
            try:
                text = transcript(read_caption(downloader, source, expected), extension, bounds)
                if text:
                    return publish(output, text, "provided", None)
            except Exception:
                return {"state": "unavailable"}
        else:
            info = downloader.extract_info(source, download=False)
            if info and info.get("_type") not in {"playlist", "multi_video"}:
                duration = info.get("duration")
                if bounds and isinstance(duration, (int, float)) and bounds["endSeconds"] > duration + 0.1:
                    return {"state": "out_of_bounds"}
                for kind, language, extension, entry in islice(caption_candidates(info), 5):
                    try:
                        raw = entry.get("data") or read_caption(downloader, entry.get("url") or "")
                        if len(raw) > MAX_BYTES:
                            raise ValueError("caption too large")
                        text = transcript(raw, extension, bounds)
                        if text:
                            return publish(output, text, kind, language)
                    except Exception:
                        unavailable = True
    return {"state": "unavailable" if unavailable else "not_found"}


def publish(output, text, kind, language):
    encoded = text.encode("utf-8")
    if len(encoded) > MAX_BYTES:
        return {"state": "unavailable"}
    Path(output).write_bytes(encoded)
    return {"state": "found", "kind": kind, "language": language}


if __name__ == "__main__":
    try:
        print(json.dumps(find_transcript(*sys.argv[1:])))
    except Exception:
        # Provider errors may contain private subtitle URLs or credentials.
        print('{"state":"unavailable"}')
