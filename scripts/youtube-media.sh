#!/bin/sh
export PYTHONPATH=/opt/youtube-media
exec /opt/pypdf/bin/python -s -m yt_dlp --no-cache-dir --js-runtimes node "$@"
