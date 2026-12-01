import sys
from pathlib import Path

# Ensure top-level pipeline modules are importable when pytest collects tests
# from the tests/ directory in GitHub Actions.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import av_features
import score_clips


def test_score_interval_rewards_audio_and_scene_activity():
    features = {
        "audio": [(0.0, 0.1), (0.5, 0.9), (1.0, 0.8), (1.5, 0.2)],
        "scene_changes": [0.5, 1.0],
    }
    audio, visual, cuts = av_features.score_interval(features, 0.0, 2.0)
    assert 0.0 < audio < 1.0
    assert visual > 0.0
    assert cuts == 2


def test_score_interval_handles_no_media_features():
    audio, visual, cuts = av_features.score_interval(
        {"audio": [], "scene_changes": []}, 10.0, 30.0
    )
    assert (audio, visual, cuts) == (0.0, 0.0, 0)


def test_audio_visual_segment_score_records_reasons():
    sentences = [{
        "start": 0.0, "end": 4.0,
        "text": "That was an amazing moment.",
        "words": [
            {"word": "That", "start": 0.0, "end": 0.4},
            {"word": "was", "start": 0.4, "end": 0.8},
            {"word": "an", "start": 0.8, "end": 1.0},
            {"word": "amazing", "start": 1.0, "end": 2.0},
            {"word": "moment.", "start": 2.0, "end": 3.0},
        ],
    }]
    features = {
        "audio": [(0.5, 0.9), (1.0, 0.9), (1.5, 0.9)],
        "scene_changes": [1.0, 2.0],
    }
    segment = score_clips._make_segment(sentences, 0, 0, features)
    assert "audio_energy" in segment["signals"]
    assert segment["signals"]["scene_changes"] == 2
    assert segment["selection_reasons"]



def test_dramatic_dialogue_can_clear_gate_without_canned_viral_keywords():
    lines = [
        "Listen to him.",
        "Silence!",
        "When you first came here, you asked for judgment.",
        "And I pass it now!",
        "We don't want judgment!",
        "He's here!",
        "We don't want judgment!",
        "Exile!",
        "No!",
    ]
    sentences = []
    for index, text in enumerate(lines):
        start = float(index * 2)
        tokens = text.split()
        words = []
        for token_index, token in enumerate(tokens):
            word_start = start + token_index * 0.12
            words.append({
                "word": token,
                "start": word_start,
                "end": word_start + 0.1,
            })
        sentences.append({
            "start": start,
            "end": start + 1.2,
            "text": text,
            "words": words,
        })

    features = {
        "audio": [(float(t), 0.52) for t in range(18)],
        "scene_changes": [float(t) for t in range(1, 18)],
    }
    segment = score_clips._make_segment(sentences, 0, len(sentences) - 1, features)

    assert segment["signals"]["dialogue_dynamics"] >= 6.5
    assert segment["overall"] >= 5.5
    assert "sustained dramatic dialogue" in segment["selection_reasons"]


def _sentence(start, end, text):
    words = text.split()
    tokens = []
    duration = max(0.1, (end - start) / max(1, len(words)))
    for index, word in enumerate(words):
        word_start = start + index * duration
        tokens.append({"word": word, "start": word_start,
                       "end": min(end, word_start + duration * 0.8)})
    return {"start": start, "end": end, "text": text, "words": tokens}


def test_long_inactive_gap_splits_unrelated_transcript_moments():
    first = _sentence(0.0, 5.0, "The first moment is complete.")
    second = _sentence(13.0, 18.0, "A completely different moment begins.")
    assert score_clips._is_natural_break(first, second, None)
    window = score_clips._grow_window([first, second], 0, [False, False], 8, 30)
    assert window == (0, 0)


def test_active_audio_or_visuals_can_bridge_transcript_silence():
    first = _sentence(0.0, 5.0, "The performance continues.")
    second = _sentence(13.0, 18.0, "The next lyric arrives.")
    audio_features = {"audio": [(t, 0.8) for t in range(5, 14)],
                      "scene_changes": []}
    visual_features = {"audio": [(t, 0.05) for t in range(5, 14)],
                       "scene_changes": [8.0]}
    assert not score_clips._is_natural_break(first, second, audio_features)
    assert not score_clips._is_natural_break(first, second, visual_features)


def test_quiet_gap_with_av_features_is_a_natural_boundary():
    first = _sentence(0.0, 5.0, "The first scene ends.")
    second = _sentence(13.0, 18.0, "A new scene starts.")
    quiet = {"audio": [(t, 0.02) for t in range(5, 14)],
             "scene_changes": []}
    assert score_clips._is_natural_break(first, second, quiet)


def test_long_creator_pause_is_boundary_even_with_ambient_activity():
    first = _sentence(0.0, 5.0, "Here is what I learned.")
    second = _sentence(17.0, 22.0, "Let me explain the next part.")
    # Low-to-moderate normalized ambience should not glue separate thoughts.
    ambient = {"audio": [(t, 0.35) for t in range(5, 17)],
               "scene_changes": [8.0]}
    assert score_clips._is_natural_break(first, second, ambient)


def test_sustained_high_activity_can_bridge_long_performance_gap():
    first = _sentence(0.0, 5.0, "The music keeps going.")
    second = _sentence(17.0, 22.0, "And then the chorus returns.")
    performance = {"audio": [(t, 0.9) for t in range(5, 17)],
                   "scene_changes": [float(t) for t in range(6, 17, 3)]}
    assert not score_clips._is_natural_break(first, second, performance)


def test_creator_value_rewards_explanation_and_personal_context():
    useful = "I learned this because you can compare the first result with the second."
    generic = "That was a very interesting and wonderful moment."
    assert score_clips._creator_value_score(useful) > score_clips._creator_value_score(generic)



def test_static_talking_head_keeps_transcript_score_without_visual_cuts():
    sentences = [_sentence(
        0.0, 8.0,
        "I learned this because you can make a better decision when you understand the real reason."
    )]
    no_activity = {"audio": [(float(t), 0.0) for t in range(8)],
                   "scene_changes": []}
    segment = score_clips._make_segment(sentences, 0, 0, no_activity)
    assert segment["signals"]["scene_activity"] == 0.0
    assert segment["signals"]["audio_energy"] == 0.0
    assert segment["overall"] == round(segment["signals"]["transcript"], 1)


def test_audio_visual_activity_only_adds_to_transcript_baseline():
    sentences = [_sentence(
        0.0, 8.0,
        "I learned this because you can make a better decision when you understand the real reason."
    )]
    quiet = {"audio": [(float(t), 0.0) for t in range(8)],
             "scene_changes": []}
    active = {"audio": [(float(t), 0.9) for t in range(8)],
              "scene_changes": [1.0, 3.0, 5.0]}
    quiet_segment = score_clips._make_segment(sentences, 0, 0, quiet)
    active_segment = score_clips._make_segment(sentences, 0, 0, active)
    assert active_segment["overall"] >= quiet_segment["overall"]
    assert quiet_segment["overall"] >= quiet_segment["signals"]["transcript"]



def test_candidate_contact_sheets_sample_three_frames(tmp_path):
    import base64
    import shutil
    import subprocess

    import numpy as np
    import pytest

    if not shutil.which("ffmpeg"):
        pytest.skip("FFmpeg is not installed")
    video = tmp_path / "sample.mp4"
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10:duration=5",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(video),
        ],
        check=True,
        capture_output=True,
    )

    sheets = av_features.extract_candidate_contact_sheets(
        video, [{"start": 0.0, "end": 5.0}]
    )

    assert len(sheets) == 1
    assert sheets[0]
    encoded = base64.b64decode(sheets[0])
    image = av_features.cv2.imdecode(
        np.frombuffer(encoded, dtype=np.uint8), av_features.cv2.IMREAD_COLOR
    )
    assert image is not None
    assert image.shape[1] >= image.shape[0] * 3
