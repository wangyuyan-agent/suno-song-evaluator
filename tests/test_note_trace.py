"""随听谱只使用合成输入，验证实音、空白与原时间轴。"""

from __future__ import annotations

import shutil
import subprocess

import numpy as np
import pytest
import soundfile as sf

from songeval.note_trace import RATE, WINDOW, Note, read_window, trace


def _tone(pitch: int, seconds: float = 1.0, rate: int = RATE) -> np.ndarray:
    t = np.arange(round(seconds * rate)) / rate
    return (0.32 * np.sin(2 * np.pi * 440 * 2 ** ((pitch - 69) / 12) * t)).astype(
        "float32"
    )


@pytest.mark.parametrize("pitch", [36, 44, 54, 55, 60, 69, 75, 84])
def test_note_name_and_register_do_not_add_an_octave(pitch: int):
    assert trace(_tone(pitch), 30.5, 31.5) == [Note(pitch, 30.5, 31.5)]


def test_two_registers_and_real_pauses():
    samples = np.r_[
        _tone(45) + _tone(69),
        np.zeros(RATE // 2, dtype="float32"),
        _tone(62),
    ]
    notes = trace(samples, 4.25, 6.75)
    assert [n.midi for n in notes] == [45, 69, 62]
    for note in notes[:2]:
        assert note.start_s == pytest.approx(4.25, abs=0.04)
        assert note.end_s == pytest.approx(5.25, abs=0.08)
    assert notes[-1].start_s == pytest.approx(5.75, abs=0.06)
    assert notes[-1].end_s <= 6.75


def test_no_spurious_notes():
    for samples in (
        np.zeros(RATE),
        np.random.default_rng(0).normal(0, 0.4, 2 * RATE),
        np.full(RATE, np.nan),
        np.arange(RATE) % 2000 == 0,
        _tone(64, 0.01),
    ):
        assert trace(samples.astype("float32"), 0, 2) == []


def test_segment_boundary_cache_and_source_replacement(tmp_path):
    path = tmp_path / "long.wav"
    rate = 44100
    samples = np.r_[np.zeros((WINDOW - 1) * rate), _tone(60, 1.8, rate)]
    sf.write(path, samples, rate)
    first = read_window(path, 0)
    second = read_window(path, 1)
    assert second["start_s"] == first["end_s"] == WINDOW
    assert second["end_s"] == pytest.approx(WINDOW + 0.8)
    for chunk in first, second:
        (note,) = chunk["notes"]
        assert note.midi == 60
        assert note.start_s < WINDOW < note.end_s
    with pytest.raises(ValueError):
        read_window(path, 2)
    sf.write(path, _tone(77), RATE)
    assert read_window(path, 0)["notes"] == [Note(77, 0.0, 1.0)]


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="需要本地 FFmpeg")
def test_m4a_fallback_uses_only_the_requested_window(tmp_path):
    path = tmp_path / "tones.wav"
    m4a = tmp_path / "tones.m4a"
    samples = np.r_[_tone(60, WINDOW), _tone(72, 1.2)]
    sf.write(path, samples, RATE)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-c:a", "aac", str(m4a)],
        check=True,
    )
    window = read_window(m4a, 1)
    assert window["start_s"] == WINDOW
    assert window["end_s"] == pytest.approx(WINDOW + 1.2, abs=0.15)
    assert any(n.midi == 72 and n.end_s > WINDOW + 1 for n in window["notes"])


def test_polyphony_keeps_chords_without_splitting_by_register(tmp_path):
    from songeval.note_trace import excerpt_notes, polyphonic

    chord = sum(_tone(m) for m in (60, 64, 67)) / 3
    assert polyphonic(chord) == [Note(m, 0, 1) for m in (60, 64, 67)]
    assert polyphonic(_tone(88)) == [Note(88, 0, 1)]
    assert polyphonic(_tone(29)) == [Note(29, 0, 1)]
    assert polyphonic(np.zeros(2 * RATE)) == []
    assert polyphonic(np.full(RATE, np.nan)) == []
    path = tmp_path / "chord.wav"
    sf.write(path, np.r_[_tone(46, 1.55), chord, _tone(80)], RATE)
    assert excerpt_notes(path, 1.55, 2.55) == [Note(m, 0, 1) for m in (60, 64, 67)]
    with pytest.raises(ValueError):
        excerpt_notes(path, 0, 31)
