"""Validation of inline profile thumbnails.

Photos are stored as data: URLs and drawn by every browser that opens the
chart, so what is accepted here is what everyone's browser must decode. Only
raster formats (an SVG is a document, not a photo), only if the bytes really
are that format, and only at thumbnail dimensions: a small file can still
declare an enormous canvas.
"""
from __future__ import annotations

import base64
import binascii
import re

MAX_DIMENSION = 1024

_DATA_URL = re.compile(r"data:image/(jpeg|png|gif|webp);base64,([A-Za-z0-9+/]+={0,2})")


def _jpeg_size(data: bytes) -> tuple[int, int] | None:
    pos = 2
    while pos + 9 <= len(data):
        if data[pos] != 0xFF:
            return None
        marker = data[pos + 1]
        if marker == 0xFF:  # fill byte
            pos += 1
            continue
        # Start-of-frame markers carry the size; C4, C8 and CC are other tables.
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            return int.from_bytes(data[pos + 7 : pos + 9], "big"), int.from_bytes(data[pos + 5 : pos + 7], "big")
        pos += 2 + int.from_bytes(data[pos + 2 : pos + 4], "big")
    return None


def _webp_size(data: bytes) -> tuple[int, int] | None:
    chunk = data[12:16]
    if chunk == b"VP8X":
        return int.from_bytes(data[24:27], "little") + 1, int.from_bytes(data[27:30], "little") + 1
    if chunk == b"VP8L":
        bits = int.from_bytes(data[21:25], "little")
        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if chunk == b"VP8 ":
        return (
            int.from_bytes(data[26:28], "little") & 0x3FFF,
            int.from_bytes(data[28:30], "little") & 0x3FFF,
        )
    return None


def _size(kind: str, data: bytes) -> tuple[int, int] | None:
    """(width, height), or None when the bytes are not that format."""
    if kind == "jpeg" and data.startswith(b"\xff\xd8\xff"):
        return _jpeg_size(data)
    if len(data) < 30:
        return None
    if kind == "png" and data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR":
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if kind == "gif" and data[:6] in (b"GIF87a", b"GIF89a"):
        return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")
    if kind == "webp" and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return _webp_size(data)
    return None


def validate_photo(value: str | None) -> str | None:
    """Pydantic validator body: the value unchanged, or ValueError."""
    if not value:
        return value
    match = _DATA_URL.fullmatch(value)
    if match is None:
        raise ValueError("photo_url must be an inline JPEG, PNG, GIF or WebP image")
    try:
        data = base64.b64decode(match[2], validate=True)
    except binascii.Error:
        raise ValueError("photo_url is not valid base64")
    size = _size(match[1], data)
    if size is None or min(size) < 1:
        raise ValueError(f"photo_url is not a readable {match[1]} image")
    if max(size) > MAX_DIMENSION:
        raise ValueError(f"photo_url must be at most {MAX_DIMENSION} pixels on each side")
    return value
