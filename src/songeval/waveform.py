"""仅给播放器传输等时宽峰值，不保留 PCM，也不将音频发给外部服务。"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio import PeakEnvelope, SequentialAudio, load_audio
from .media_cache import FileVersion, MediaCache


@dataclass(frozen=True, slots=True)
class Waveform:
    peaks: bytes
    seconds: float


_cache = MediaCache[Waveform](512, 384 << 10, lambda wave: len(wave.peaks))


def remember_waveform(source: FileVersion, peaks: bytes, seconds: float) -> None:
    """分析完成后直接复用同一条波形，页面仍需重新核对文件身份。"""
    _cache.get((source, 0.0, None), lambda: Waveform(peaks, seconds))


def _envelope(length: int, rate: int, read) -> Waveform:
    envelope = PeakEnvelope(length)
    for i in range(0, length, 131072):
        samples = read(i, min(131072, length - i))
        envelope.add(np.abs(samples))
    return Waveform(envelope.finish(), length / rate)


def _decode(source: FileVersion, start: float, end: float | None) -> Waveform:
    def span(rate: int, length: int) -> tuple[int, int]:
        first = min(length, round(min(start, length / rate) * rate))
        last = (
            length
            if end is None
            else min(length, round(min(end, length / rate) * rate))
        )
        return first, last - first

    try:
        with SequentialAudio(source.path) as stream:
            first, size = span(stream.samplerate, len(stream))
            if first:
                stream.seek(first)

            def read(_offset, frames):
                return stream.read(frames, dtype="float32", always_2d=True)

            waveform = _envelope(size, stream.samplerate, read)
    except (RuntimeError, TypeError):
        audio = load_audio(source.path)
        first, size = span(audio.sample_rate_hz, len(audio.samples))
        waveform = _envelope(
            size,
            audio.sample_rate_hz,
            lambda i, n: audio.samples[first + i : first + i + n],
        )
    if not source.current():
        raise ValueError("生成波形时音频有变动")
    return waveform


def read_waveform(path: Path, start: float = 0.0, end: float | None = None) -> Waveform:
    if (
        not np.isfinite(start)
        or start < 0
        or (end is not None and (not np.isfinite(end) or end <= start))
    ):
        raise ValueError("无效的波形区间")
    source = FileVersion.read(path)
    return _cache.get((source, start, end), lambda: _decode(source, start, end))
