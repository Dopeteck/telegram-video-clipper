"""Normalize pasted YouTube URLs before passing them to yt-dlp."""

import re
from urllib.parse import urlsplit


_MARKDOWN_LINK = re.compile(r"^\[[^\]]+\]\((https?://[^)\s]+)\)$")

_ALLOWED_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
}


def normalize_youtube_url(value: str) -> str:
    """Return a clean HTTP(S) YouTube URL from a raw or Markdown-wrapped link."""
    candidate = str(value or "").strip()
    if not candidate:
        raise ValueError("YouTube URL is empty")

    markdown_match = _MARKDOWN_LINK.fullmatch(candidate)
    if markdown_match:
        candidate = markdown_match.group(1).strip()

    if candidate.startswith("<") and candidate.endswith(">"):
        candidate = candidate[1:-1].strip()

    try:
        parsed = urlsplit(candidate)
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError as exc:
        raise ValueError("YouTube URL is malformed") from exc

    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValueError("YouTube URL must start with http:// or https://")
    if host not in _ALLOWED_HOSTS or parsed.username or parsed.password or port:
        raise ValueError("URL host is not an approved YouTube domain")
    if not parsed.path or any(char.isspace() for char in candidate):
        raise ValueError("YouTube URL is malformed")

    return candidate
