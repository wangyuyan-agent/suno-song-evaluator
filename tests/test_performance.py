"""小型、确定性的性能约束。计时比较交给 benchmarks，避免用 CI 主机速度作断言。"""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import numpy as np
import pyloudnorm as pyln
import pytest
import soundfile as sf
from scipy import signal

from songeval import analyzer, audio, note_trace, waveform
from songeval.media_cache import FileVersion, MediaCache


def test_media_cache_single_flight_size_limit_and_retry():
    cache = MediaCache[bytes](2, 5, len)
    arrived = Barrier(5)
    release = Event()
    calls = []

    def compute():
        calls.append(1)
        assert release.wait(3)
        return b"ab"

    def worker():
        arrived.wait(timeout=3)
        return cache.get("key", compute)

    with ThreadPoolExecutor(4) as pool:
        pending = [pool.submit(worker) for _ in range(4)]
        arrived.wait(timeout=3)
        release.set()
        assert all(f.result(timeout=3) == b"ab" for f in pending)
    assert calls == [1]
    cache.get("second", lambda: b"cd")
    assert cache.get("key", lambda: b"incorrect") == b"ab"
    cache.get("third", lambda: b"e")
    assert cache.get("second", lambda: b"new") == b"new"
    # 已超出字节限额，不能保留上一次的大对象。
    cache.get("next", lambda: b"1234")
    assert cache.get("second", lambda: b"z") == b"z"
    assert cache.get("too-big", lambda: b"123456") == b"123456"
    assert cache.get("too-big", lambda: b"x") == b"x"
    with pytest.raises(ZeroDivisionError):
        cache.get("failed", lambda: 1 // 0)
    assert cache.get("failed", lambda: b"ok") == b"ok"


def test_stamp_recognizes_replaced_link_even_with_same_size_and_time(tmp_path):
    first, second = tmp_path / "a", tmp_path / "b"
    first.write_bytes(b"ab")
    second.write_bytes(b"cd")
    st = first.stat()
    os.utime(second, ns=(st.st_atime_ns, st.st_mtime_ns))
    link = tmp_path / "active"
    link.symlink_to(first)
    version = FileVersion.read(link)
    assert version.current()
    alternate = tmp_path / "alt"
    alternate.symlink_to(second)
    alternate.replace(link)
    assert not version.current()
    assert FileVersion.read(link).current()


def test_reanalysis_uses_facts_but_refreshes_ids_and_detects_replacement(
    tone_a, tone_b, monkeypatch
):
    scans = []
    real = analyzer.inspect_recording

    def inspect(*args, **kwargs):
        scans.append(1)
        return real(*args, **kwargs)

    monkeypatch.setattr(analyzer, "inspect_recording", inspect)
    first = analyzer._recording_facts(tone_a, "a", "run-1", False)
    first.metrics.technical_checks.clear()
    second = analyzer._recording_facts(tone_a, "new", "run-2", False)
    assert scans == [1]
    assert second.metrics.technical_checks
    for value in (second.metrics, second.structure):
        assert value.artifact_id == "new" and value.analysis_run_id == "run-2"
    assert not second.features.chroma.flags.writeable
    assert second.features.chroma is first.features.chroma
    assert second.byte_cost() < 100_000
    # 首次看波形直接使用分析时取得的摘要，不允许再读音频。
    monkeypatch.setattr(waveform, "_decode", lambda *_: pytest.fail("重复解码"))
    original = waveform.read_waveform(tone_a)
    assert len(original.peaks) == 768
    old = tone_a.stat()
    tone_b.replace(tone_a)
    os.utime(tone_a, ns=(old.st_atime_ns, old.st_mtime_ns))
    new = analyzer._recording_facts(tone_a, "a", "run-3", False)
    assert len(scans) == 2 and not np.array_equal(
        new.features.chroma, second.features.chroma
    )
    assert waveform.read_waveform(tone_a) != original
    assert analyzer._recording_facts(
        tone_a, "a", "run-4", True
    ).metrics.acquisition_degraded
    assert len(scans) == 3


def test_note_cache_returns_independent_lists_and_observes_file_changes(
    tone_a, tone_b, monkeypatch
):
    calls = []
    real = note_trace._read

    def read(*args):
        calls.append(1)
        return real(*args)

    monkeypatch.setattr(note_trace, "_read", read)
    first = note_trace.read_window(tone_a, 0)
    notes = first["notes"][:]
    assert notes
    first["notes"].clear()
    assert note_trace.read_window(tone_a, 0)["notes"] == notes
    assert calls == [1]
    tone_b.replace(tone_a)
    assert note_trace.read_window(tone_a, 0)["notes"] != notes
    assert calls == [1, 1]


def test_waveform_respects_fractional_boundaries_both_channels_and_final_frame(
    tmp_path,
):
    sample_rate = 48000
    frames = sample_rate * 12 + 73
    values = np.zeros((frames, 2), dtype="f")
    values[0] = [1, -1]
    values[131072, 1] = -0.75
    values[-1, 1] = -0.5
    path = tmp_path / "stereo.wav"
    sf.write(path, values, sample_rate, subtype="FLOAT")
    edges = np.arange(769) * frames // 768
    expected = np.maximum.reduceat(np.abs(values).ravel(), 2 * edges[:-1])
    expected = np.rint(np.clip(expected, 0, 1) * 255).astype("u1").tobytes()
    assert waveform.read_waveform(path).peaks == expected
    assert waveform.read_waveform(path, (frames - 3) / sample_rate).peaks == bytes(
        [0, 0, 128]
    )
    assert waveform.read_waveform(path, 0, 1 / sample_rate).peaks == bytes([255])
    for a, b in [(-1, None), (1, 0), (0, float("nan")), (15, None)]:
        with pytest.raises(ValueError):
            waveform.read_waveform(path, a, b)


@pytest.mark.parametrize(
    "rate,channels,tail",
    [(16000, 1, 1), (44100, 2, -17), (48000, 2, 145), (96000, 2, 4)],
)
def test_streaming_analysis_matches_whole_signal(tmp_path, rate, channels, tail):
    # 6 秒处有跨块瞬态，12 秒处的截断或短尾考验预读边界和响度门限。
    n = 12 * rate + tail
    t = np.arange(n) / rate
    mono = (
        0.2 * np.sin(t * 440 * 2 * np.pi) + 0.1 * np.sin(t * 97 * 2 * np.pi)
    ).astype("f")
    mono[6 * rate - 1 : 6 * rate + 2] = [-0.9, 0.99, 0.8]
    source = np.column_stack([mono, mono * 0.7])[:, :channels]
    path = tmp_path / "track.wav"
    sf.write(path, source, rate, subtype="FLOAT")
    metrics, features, peaks = audio.inspect_recording(path, "a", "run", False)
    assert peaks == waveform.read_waveform(path).peaks
    assert metrics.integrated_lufs == pytest.approx(
        pyln.Meter(rate).integrated_loudness(source), abs=2e-7
    )
    mix = source.mean(axis=1).astype(float)
    delta = np.abs(np.diff(mix))
    m = np.median(delta)
    mad = np.median(np.abs(delta - m)) + 1e-12
    assert metrics.macro_click_count == np.count_nonzero(
        delta > max(0.25, m + 25 * mad)
    )
    assert metrics.dc_offset == pytest.approx(np.mean(mix), abs=1e-12)
    assert features is not None
    full = signal.resample_poly(mix, 11025, rate)
    reference = audio.feature_series(full, 11025)
    assert features.duration_s == n / rate
    for field in ("times_s", "chroma", "onset", "centroid_hz", "energy_db"):
        np.testing.assert_allclose(
            getattr(features, field), getattr(reference, field), rtol=1e-10, atol=1e-10
        )


def test_four_phase_true_peak_matches_polyphase_and_never_undercounts():
    rng = np.random.default_rng(3)
    for length in (1, 127, 128, 129, 8193, 40007):
        samples = rng.normal(scale=0.05, size=length)
        samples[length // 2] = 0.98
        if length > 127:
            samples[126:128] = [-0.91, 0.95]
        expected = np.max(np.abs(signal.resample_poly(samples, 4, 1)))
        for prior in (0, 0.5, 1.1, 2):
            assert audio._peak_block(samples, prior) == pytest.approx(
                max(prior, expected), abs=1e-11
            )
    assert audio._peak_block(np.zeros(1000), 0) == 0


def test_resampling_keeps_the_phase_at_chunk_boundaries():
    source = np.zeros(1_060_041, dtype="f")
    source[523000:525000:3] = 1
    source[-1] = -0.75
    np.testing.assert_array_equal(
        audio._resample(source, 48000, 11025),
        signal.resample_poly(source.astype(float), 11025, 48000),
    )
