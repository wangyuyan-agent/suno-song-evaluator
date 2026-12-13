"""分谱回听使用本地合成信号。验证选段、串音、静音、缓存和原件校验。"""

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from threading import Event
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf

from songeval import demucs_worker, local_score, part_audio
from songeval.media_cache import MediaCache
from songeval.util import file_sha256


@pytest.fixture(autouse=True)
def no_local_weights(monkeypatch):
    monkeypatch.delenv("SONG_EVAL_DEMUCS_MODEL", raising=False)


def _parts(pitches, start, end):
    return [
        {"name": name, "notes": [{"midi": p, "start_s": start, "end_s": end}]}
        for p, name in zip(pitches, ("主唱", "木吉他", "低音拨弦"), strict=True)
    ]


@pytest.mark.parametrize("channels", [1, 2])
@pytest.mark.parametrize("pitches", [(72, 64, 45), (64, 52, 40)])
def test_separate_preserves_each_fundamental_and_suppresses_others(channels, pitches):
    # 第二组音互为八度，不能让低音掩膜把高音当成自己的泛音。
    rate = part_audio.RATE
    hz = 440 * 2 ** ((np.array(pitches) - 69) / 12)
    t = np.arange(rate * 2 + 107) / rate
    tones = np.sin(2 * np.pi * t[:, None] * hz)
    pan = (
        np.array([[1, 1], [0.75, 0.25], [0.9, 0.95]])
        if channels == 2
        else np.ones((3, 1))
    )
    source = (0.16 * tones @ pan).astype("f")
    output = part_audio.separate(source, _parts(pitches, 51, 53.1), 51)
    assert len(output) == 3
    for i, stem in enumerate(output):
        assert stem.shape == source.shape
        assert np.isfinite(stem).all()
        active = slice(rate // 4, -rate // 4)
        scores = np.abs(stem[active].mean(axis=1) @ tones[active])
        assert scores[i] > 0.03 * len(tones[active])
        assert np.max(np.delete(scores, i)) < 0.12 * scores[i]
        # 每一秒内的音量稳定，帧组边界无空洞。
        levels = stem[: 2 * rate, 0].reshape(20, -1).std(axis=1)
        assert levels.min() >= levels.max() * 0.8


def test_silent_and_unscored_regions_stay_silent():
    rate = part_audio.RATE
    parts = _parts([69, 57, 45], 32, 32.55)
    x = np.sin(2 * np.pi * 440 * np.arange(rate * 2) / rate).astype("f")[:, None]
    for o in part_audio.separate(x, parts, 31.5):
        assert not np.any(o[: rate // 5])
        assert not np.any(o[-rate // 5 :])
    assert not np.any(part_audio.separate(np.zeros_like(x), parts, 31.5))


def test_local_score_skips_bleed_and_keeps_a_bass_line_in_register():
    rate = part_audio.RATE
    t = np.arange(rate * 2) / rate
    bass = np.sin(2 * np.pi * 82.407 * t) + 0.7 * np.sin(2 * np.pi * 329.63 * t)
    bass *= np.where((t >= 1.2) & (t < 1.9), 0.15, 0.0008)
    opposite = np.column_stack((bass, -bass)).astype("f")
    assert local_score.audible(opposite, rate, 0.1)
    assert not local_score.audible(opposite[:rate], rate, 0.1)
    assert local_score.bounds(opposite, rate, 59.8, 61.8) == pytest.approx((61, 61.7))
    notes = local_score.notes(opposite, rate, 59.8, 61.8, ((28, 55, 1600),))
    assert notes
    assert {n["midi"] for n in notes} == {40}


def test_cache_singleflight_rechecks_source_and_key(tmp_path, monkeypatch):
    rate = 44100
    t = np.arange(3 * rate) / rate
    path = tmp_path / "source.wav"
    samples = sum(0.15 * np.sin(2 * np.pi * f * t) for f in (440, 277.18, 110))
    sf.write(path, samples, rate)
    span = {"artifact_id": "sample", "start_s": 0.75, "end_s": 2.25}
    result = {
        "excerpts": [span],
        "audio_sha256": {"sample": file_sha256(path)},
        "parts": _parts([69, 61, 45], 0.75, 2.25),
    }
    calls = []
    original = part_audio.separate

    def count(*args):
        calls.append(1)
        return original(*args)

    monkeypatch.setattr(part_audio, "separate", count)
    with ThreadPoolExecutor(max_workers=4) as executor:
        responses = list(
            executor.map(lambda i: part_audio.part_clip(path, result, i), [0, 1, 2, 1])
        )
    assert len(calls) == 1
    assert len({data for data, _ in responses}) == 3
    for data, method in responses:
        assert method == "score"
        wave, sr = sf.read(BytesIO(data))
        assert sr == part_audio.RATE and len(wave) == 1.5 * sr
        assert 0.01 < wave.std() < 0.3
    result["parts"][0]["notes"][0]["midi"] = 71
    part_audio.part_clip(path, result, 0)
    assert len(calls) == 2
    sf.write(path, -samples, rate)
    with pytest.raises(part_audio.SourceChanged):
        part_audio.part_clip(path, result, 0)
    assert len(calls) == 2
    for index in (-1, 3):
        with pytest.raises(ValueError, match="声部不可用"):
            part_audio.part_clip(path, result, index)
    span["end_s"] = 55
    with pytest.raises(ValueError, match="乐句"):
        part_audio.part_clip(path, result, 0)


@pytest.mark.parametrize("length", [9000, demucs_worker.FRAMES + 42000])
def test_inference_keeps_stereo_alignment_at_edges_and_overlap(length, monkeypatch):
    # 单元测试只替换神经网络，实际执行定长补齐、归一化和交叉淡化。
    class Echo:
        def run(self, names, data):
            assert names == [demucs_worker.OUT_FREQ, demucs_worker.OUT_TIME]
            assert data["mix"].shape == (1, 2, demucs_worker.FRAMES)
            return None, np.repeat(data["mix"][:, None], 6, axis=1)

    monkeypatch.setattr(demucs_worker, "_encode", lambda x: None)
    monkeypatch.setattr(demucs_worker, "_decode", lambda z: 0)
    stereo = np.random.default_rng(27).uniform(-1.2, 1.2, (length, 2)).astype("f")
    stems = demucs_worker.infer(Echo(), stereo)
    assert stems.shape == (6, length, 2)
    for channel in stems:
        np.testing.assert_allclose(channel, stereo, rtol=1e-6, atol=1e-6)
    with pytest.raises(ValueError, match="无效"):
        demucs_worker.infer(Echo(), stereo[:2, :1])


def test_separation_maps_instruments_in_score_order_and_splits_shared_heads(
    monkeypatch,
):
    names = ("主唱", "鼓", "木吉他", "钢琴", "低音拨弦", "弦乐")
    stems = np.zeros((6, 4410, 2), dtype="f")
    stems[:] = np.arange(1, 7)[:, None, None]
    calls = []

    def divide(wave, score, start):
        calls.append([part["name"] for part in score])
        assert start == 21
        return [wave / len(score) for _ in score]

    monkeypatch.setattr(part_audio, "separate", divide)
    score = [{"name": name} for name in names]
    assigned = part_audio._assign(stems, score, 21)
    np.testing.assert_allclose(
        [s.mean() for s in assigned], [4, 1, 5, 6, 2, 3], rtol=0.002
    )
    assert calls == [["弦乐"]]
    shared = part_audio._assign(stems, [score[0], {"name": "和声"}], 21)
    assert calls[-1] == ["主唱", "和声"]
    np.testing.assert_allclose(shared[0] + shared[1], assigned[0])


def test_worker_keeps_server_environment_private_and_limits_allocator(
    tmp_path, monkeypatch
):
    model = tmp_path / "weights.onnx"
    model.write_bytes(b"placeholder")
    monkeypatch.setenv("SONG_EVAL_ASTRA_API_KEY", "test-only")
    monkeypatch.setenv("OPENBLAS_NUM_THREADS", "32")
    monkeypatch.setenv("MALLOC_ARENA_MAX", "64")
    monkeypatch.setattr(part_audio.sys, "platform", "linux")

    def run(args, *, env, input, capture_output, timeout, check):
        assert args[1] == "-I" and args[-1] == str(model)
        assert "SONG_EVAL_ASTRA_API_KEY" not in env
        assert env["OPENBLAS_NUM_THREADS"] == "1"
        assert env["MALLOC_ARENA_MAX"] == "2"
        assert env["MALLOC_TRIM_THRESHOLD_"] == env["MALLOC_MMAP_THRESHOLD_"]
        assert capture_output and check and 0 < timeout <= 120
        # 输入经管道传入，六轨共用同一时基。
        return SimpleNamespace(stdout=input * demucs_worker.STEMS)

    monkeypatch.setattr(part_audio.subprocess, "run", run)
    tone = np.ones((11025, 1), dtype="f")
    waves = part_audio._demix(part_audio.FileVersion.read(model), tone, 44100)
    assert waves.shape == (6, len(tone), 2)
    assert np.all(waves == 1)


@pytest.mark.parametrize(("limit", "budget"), [(4, 100), (10, 12)])
def test_temporary_clips_do_not_flush_recent_saved_scores(
    tmp_path, monkeypatch, limit, budget
):
    path = tmp_path / "source.wav"
    path.write_bytes(b"track")
    model = part_audio.FileVersion.read(path)
    cache = MediaCache(limit, budget, lambda s: len(s.tracks[0]))
    monkeypatch.setattr(part_audio, "_model_version", lambda: model)
    monkeypatch.setattr(part_audio, "_cache", cache)
    mock = part_audio.Stems((b"pcm",), "demucs")
    monkeypatch.setattr(part_audio, "_group_score", lambda *_: mock)
    for i in range(4):
        cache.get(i, lambda: mock)
    # 刚重听过第 0 段。只要没有临时片段，已存分谱能借满全部空间。
    assert all(cache.get_if_ready(i) for i in (1, 2, 3, 0))
    args = (("set", "clip"), path, "")
    tokens = [part_audio.prepare_local(*args, i, i + 1)["id"] for i in range(7)]
    assert [cache.get_if_ready(i) for i in range(4)] == [mock, None, None, mock]
    clips = [part_audio.local_stems(*args, token) for token in tokens]
    assert clips == [None] * 5 + [mock, mock]
    # 新片段实在太大时，仍须遵守绝对容量上限。
    large = part_audio.Stems((bytes(budget),), "demucs")
    monkeypatch.setattr(part_audio, "_group_score", lambda *_: large)
    last = part_audio.prepare_local(*args, 10, 11)["id"]
    assert part_audio.local_stems(*args, last) == large
    assert cache.get_if_ready(0) is None and cache.get_if_ready(3) is None
    assert part_audio.local_stems(*args, tokens[-1]) is None


def test_one_temporary_score_can_wait_for_saved_score_without_parallel_workers(
    tmp_path, monkeypatch
):
    path = tmp_path / "clip.wav"
    path.write_bytes(b"local")
    model = part_audio.FileVersion.read(path)
    monkeypatch.setattr(part_audio, "_model_version", lambda: model)
    waiting = Event()
    lock = part_audio._render_lock
    acquire = lock.acquire

    def wait(*, timeout):
        assert 0.25 < timeout <= 15
        waiting.set()
        return acquire(timeout=timeout)

    def render(*_):
        assert not acquire(blocking=False)
        return part_audio.Stems((b"sample",), "demucs")

    monkeypatch.setattr(part_audio, "_group_score", render)

    def request(offset):
        return part_audio.prepare_local(("set", "clip"), path, "", offset, offset + 1)

    with ThreadPoolExecutor(max_workers=1) as pool:
        with lock:
            monkeypatch.setattr(lock, "acquire", wait)
            first = pool.submit(request, 0)
            assert waiting.wait(2)
            with pytest.raises(part_audio.Busy):
                request(1)
            assert not first.done()
        assert first.result(timeout=2)["method"] == "demucs"
    monkeypatch.setattr(lock, "acquire", lambda **_: False)
    with pytest.raises(part_audio.Busy):
        request(1)
    monkeypatch.setattr(lock, "acquire", wait)
    assert request(1)["method"] == "demucs"


def test_model_integrity_and_fallback_are_explicit(tmp_path, monkeypatch):
    model = tmp_path / "model.onnx"
    model.write_bytes(b"wrong file")
    with pytest.raises(ValueError, match="长度"):
        demucs_worker._session(model)
    monkeypatch.setattr(demucs_worker, "SIZE_BYTES", model.stat().st_size)
    with pytest.raises(ValueError, match="摘要"):
        demucs_worker._session(model)
    monkeypatch.setenv("SONG_EVAL_DEMUCS_MODEL", str(model))
    path = tmp_path / "voice.wav"
    sf.write(path, np.zeros(32000, dtype="f"), 32000)
    result = {
        "excerpts": [{"artifact_id": "a", "start_s": 0, "end_s": 1}],
        "audio_sha256": {"a": file_sha256(path)},
        "parts": _parts([69, 64, 45], 0, 1),
    }
    assert part_audio.part_clip(path, result, 0)[1] == "score"
    # 替换权重后，旧的降级结果不应继续被复用。
    model.write_bytes(b"verified in mock")
    monkeypatch.setattr(
        part_audio, "_demix", lambda *args: np.zeros((6, 44100, 2), dtype="f")
    )
    assert part_audio.part_clip(path, result, 0)[1] == "demucs"
