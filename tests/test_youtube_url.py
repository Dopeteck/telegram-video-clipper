import pytest

from youtube_url import normalize_youtube_url


@pytest.mark.parametrize(
    ("pasted", "expected"),
    [
        (
            "https://www.youtube.com/watch?v=6uSskUaDL90",
            "https://www.youtube.com/watch?v=6uSskUaDL90",
        ),
        (
            "[https://www.youtube.com/watch?v=6uSskUaDL90](https://www.youtube.com/watch?v=6uSskUaDL90)",
            "https://www.youtube.com/watch?v=6uSskUaDL90",
        ),
        (
            "[Open this video](https://youtu.be/6uSskUaDL90?si=abc)",
            "https://youtu.be/6uSskUaDL90?si=abc",
        ),
        (
            "<https://m.youtube.com/watch?v=abc123>",
            "https://m.youtube.com/watch?v=abc123",
        ),
        (
            "https://music.youtube.com/watch?v=abc123",
            "https://music.youtube.com/watch?v=abc123",
        ),
    ],
)
def test_normalize_youtube_url_accepts_raw_and_wrapped_links(pasted, expected):
    assert normalize_youtube_url(pasted) == expected


@pytest.mark.parametrize(
    "pasted",
    [
        "",
        "not a URL",
        "https://example.com/watch?v=abc",
        "https://evil-youtube.com/watch?v=abc",
        "[YouTube](https://example.com/malicious)",
        "javascript:alert(1)",
        "https://user:password@youtube.com/watch?v=abc",
    ],
)
def test_normalize_youtube_url_rejects_non_youtube_or_malformed_input(pasted):
    with pytest.raises(ValueError):
        normalize_youtube_url(pasted)
