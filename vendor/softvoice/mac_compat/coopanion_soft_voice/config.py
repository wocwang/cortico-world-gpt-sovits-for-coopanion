"""Bundled reference asset metadata (adapted from coopanion-soft-voice v0.5.8, MIT)."""
import hashlib
from pathlib import Path

REFERENCE_SHA256 = '4d47133ec965474fb546110c521541d0a6d610f8b84a02b1a575404c6fa63f20'
REFERENCE_TEXT = '今天也辛苦啦，先休息一小会儿，我会乖乖等你。'


def reference():
    path = Path(__file__).parent / 'assets' / 'soft-child-design-2.wav'
    if hashlib.sha256(path.read_bytes()).hexdigest() != REFERENCE_SHA256:
        raise ValueError('Accepted reference WAV checksum mismatch; restore the packaged asset.')
    return path.resolve()
