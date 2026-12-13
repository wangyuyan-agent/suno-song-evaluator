"""从已分离的声音中测量明显的音高和击打，仅作为校听时的定位线索。"""

from __future__ import annotations

import numpy as np
from scipy import signal

from . import note_trace


def audible(wave: np.ndarray, rate: int, reference: float) -> bool:
    # 让短暂进入的乐器也有机会出现。拒绝其他通道中持续的低电平泄漏。
    power = np.mean(wave**2, axis=1)
    threshold = max(1e-5, reference)
    mean = float(power.mean())
    if mean < (threshold * 0.035) ** 2:
        return False
    size = rate // 5
    n = (len(power) // size) * size
    return mean >= (threshold * 0.06) ** 2 or bool(
        n and power[:n].reshape(-1, size).mean(axis=1).max() >= (threshold * 0.14) ** 2
    )


def bounds(
    wave: np.ndarray, rate: int, start: float, end: float
) -> tuple[float, float]:
    # 人声进入前可能有几秒微弱的吉他串音。只把有足够能量的帧用作独听入口，
    # 声音本身保持原样，合听和手动定位仍能听到整个乐句。
    size = rate // 20
    energy = np.add.reduceat(np.mean(wave**2, axis=1), np.arange(0, len(wave), size))
    active = np.flatnonzero(energy >= energy.max() * 0.008)
    return (
        round(start + int(active[0]) / 20, 5),
        min(end, round(start + (1 + int(active[-1])) / 20, 5)),
    )


def _attacks(samples: np.ndarray, start: float, end: float) -> list[dict]:
    # 10 ms 能量增长峰。用单线谱表示时点，不猜鼓组中的具体乐器和音高。
    size = note_trace.RATE // 100
    level = np.sqrt(
        np.mean(samples[: len(samples) // size * size].reshape(-1, size) ** 2, axis=1)
    )
    novelty = np.diff(level, prepend=0)
    peaks, _ = signal.find_peaks(
        np.r_[0, novelty, 0], distance=7, height=0.09 * float(novelty.max())
    )
    times = [round(start + (int(index) - 1) * 0.01, 4) for index in peaks]
    return [
        {"start_s": t, "end_s": min(end, t + 0.07), "midi": 60}
        for t in times
        if t < end
    ]


def notes(
    wave: np.ndarray,
    rate: int,
    start: float,
    end: float,
    bands: tuple[tuple[int, int, int], ...],
) -> list[dict]:
    mono = wave.mean(axis=1)
    if wave.shape[1] > 1 and np.mean(mono**2) < 0.08 * np.mean(wave**2):
        mono = wave[:, np.argmax(np.mean(wave**2, axis=0))]
    samples = signal.resample_poly(mono, note_trace.RATE, rate)
    if not bands:
        return _attacks(samples, start, end)
    return [
        {"midi": int(note.midi), "start_s": note.start_s, "end_s": note.end_s}
        for note in note_trace.trace(samples, start, end, bands=bands)
    ]
