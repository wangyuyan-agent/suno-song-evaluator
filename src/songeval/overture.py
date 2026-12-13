"""首页原创小序。共用一份谱，试听不依赖 Web Audio 或外部音源。"""

from __future__ import annotations

import io
import wave
from functools import lru_cache

import numpy as np

RATE = 24000
SCORE = {
    "bpm": 84,
    "voices": [
        [
            (62, 0.5),
            (65, 0.5),
            (69, 1),
            (72, 0.5),
            (70, 0.5),
            (69, 1),
            (67, 0.5),
            (69, 0.5),
            (65, 0.5),
            (64, 0.5),
            (62, 1.5),
            (64, 0.5),
            (65, 0.5),
            (69, 0.5),
            (67, 0.5),
            (64, 0.5),
            (62, 2),
        ],
        [
            (50, 1),
            (57, 1),
            (53, 1),
            (57, 1),
            (46, 1),
            (53, 1),
            (48, 1),
            (55, 1),
            (50, 1),
            (57, 1),
            (50, 2),
        ],
    ],
}


@lru_cache(maxsize=1)
def render() -> bytes:
    """轻触键与延音。每个音的起点由绝对拍数换算，避免逐音取整产生漂移。"""
    beat = 60 / SCORE["bpm"]
    length = max(sum(d for _, d in line) for line in SCORE["voices"])
    samples = np.zeros(round((length * beat + 0.75) * RATE))
    for hand, line in enumerate(SCORE["voices"]):
        pos = 0.0
        for midi, units in line:
            start = round(pos * beat * RATE)
            duration = units * beat
            t = np.arange(round((duration + 0.62) * RATE)) / RATE
            phase = (2 * np.pi * 440 * 2 ** ((midi - 69) / 12)) * t
            tone = np.zeros_like(t)
            for harmonic, level in enumerate(
                (1, 0.42, 0.21, 0.084, 0.042, 0.025, 0.013), 1
            ):
                # 琴弦的高次分音略偏高、衰减更快。复弦之间保留少许拍频。
                p = phase * harmonic * (1 + 0.000085 * harmonic**2)
                pair = 0.72 * np.sin(p) + 0.28 * np.sin(p * 1.0014)
                tone += pair * level * np.exp(-t * (0.94 + 0.64 * (harmonic - 1)))
            envelope = (1 - np.exp(-t * 330)) * np.exp(
                -np.maximum(t - duration + 0.04, 0) * 13
            )
            velocity = (0.52 if hand else 0.83) * (1.09 if pos % 2 == 0 else 0.96)
            samples[start : start + len(t)] += velocity * tone * envelope
            pos += units
    # 少量早期反射，保留音头和最后一拍的自然收尾。
    dry = samples.copy()
    for seconds, gain in (
        (0.036, 0.065),
        (0.053, 0.045),
        (0.086, 0.03),
        (0.121, 0.021),
    ):
        offset = round(seconds * RATE)
        samples[offset:] += dry[:-offset] * gain
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        wav.writeframes(
            (samples * (23300 / np.max(np.abs(samples)))).astype("<i2").tobytes()
        )
    return output.getvalue()
