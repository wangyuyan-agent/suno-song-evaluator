"""从已授权播放的原录音中提取两个音区的显著音高，供随听定位。"""

from __future__ import annotations

import math
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy import fft, ndimage, signal

from .audio import DecodedAudio, SequentialAudio
from .media_cache import FileVersion, MediaCache

# 单次只取一小块，转页时留出分析窗的上下文。原声部、拍号、调号均未知。
WINDOW = 24
RATE = 8000
HOP = 160
PADDING = 1
# 不同曲目可并行读谱，同时限制大窗口 FFT 的峰值内存。
_decoders = threading.BoundedSemaphore(2)
_windows = MediaCache[dict](48, 4 << 20, lambda r: 256 + 160 * len(r["notes"]))


@dataclass(frozen=True)
class Note:
    midi: int
    start_s: float
    end_s: float


def _strengths(samples: np.ndarray, low: int, high: int, width: int) -> np.ndarray:
    """在半音带中找基频候选，以局部峰、谐波和邻帧的持续性排除瞬态。"""
    frames = np.lib.stride_tricks.sliding_window_view(
        np.pad(samples, (width // 2, width // 2 - 1)), width
    )[::HOP]
    size = 4096 if low < 50 else 2048
    first = int(440 * 2 ** ((low - 70) / 12) * size / RATE)
    last = math.ceil(440 * 2 ** ((high - 68) / 12) * size / RATE) + 1
    taper = np.hanning(width).astype("f")
    scores = np.zeros((len(frames), high - low + 1), dtype="f")
    # 只对通过幅度和局部峰筛选的频点做对数插值与谐波查找。
    # 分批执行 FFT，整页仅留下每个半音的强度，不保留全频谱。
    batch = 128
    for start in range(0, len(frames), batch):
        spectrum = np.abs(fft.rfft(frames[start : start + batch] * taper, n=size))
        band = spectrum[:, first:last]
        local = (band > spectrum[:, first - 1 : last - 1]) & (
            band >= spectrum[:, first + 1 : last + 1]
        )
        local &= band > width * 0.00025
        local &= band > np.max(spectrum[:, 8:], axis=1, keepdims=True) * 0.095
        local &= band > np.median(band, axis=1, keepdims=True) * 3.4
        rows, cols = np.nonzero(local)
        if not len(rows):
            continue
        bins = cols + first
        peak = spectrum[rows, bins]
        a, b, c = [
            np.log(np.maximum(v, 1e-9))
            for v in (spectrum[rows, bins - 1], peak, spectrum[rows, bins + 1])
        ]
        delta = np.clip((a - c) / np.minimum(2 * (a - 2 * b + c), -1e-7), -0.5, 0.5)
        freq = (bins + delta) * RATE / size
        midi = np.rint(69 + 12 * np.log2(freq / 440)).astype(int)
        strength = peak.copy()
        for harmonic, weight in ((2, 0.62), (3, 0.38)):
            indices = np.rint(freq * harmonic * size / RATE).astype(int)
            # 高音的分音可能已越过奈奎斯特频率，不能折回可听频段。
            valid = indices < spectrum.shape[1]
            partial = spectrum[rows[valid], indices[valid]]
            strength[valid] += np.minimum(partial, peak[valid]) * weight
        keep = (midi >= low) & (midi <= high)
        np.maximum.at(scores, (start + rows[keep], midi[keep] - low), strength[keep])
    return scores


def _pitches(samples: np.ndarray, low: int, high: int, width: int) -> np.ndarray:
    scores = _strengths(samples, low, high, width)
    # 保持连续音高，不强行把无明显峰的帧填满。
    stable = ndimage.gaussian_filter1d(scores, sigma=1.7, axis=0)
    line = stable.argmax(axis=1) + low
    line[~scores.any(axis=1)] = 0
    return ndimage.median_filter(line, size=5)


def trace(
    samples: np.ndarray,
    start_s: float,
    end_s: float,
    *,
    bands: tuple[tuple[int, int, int], ...] = ((36, 54, 1440), (55, 84, 768)),
) -> list[Note]:
    """输入为单声道 RATE Hz，输出为源时间轴上的不量化估计。"""
    if len(samples) < HOP or not np.isfinite(samples).all():
        return []
    result = []
    for low, high, width in bands:
        line = _pitches(samples, low, high, width)
        edges = np.r_[0, np.flatnonzero(np.diff(line)) + 1, len(line)]
        for start, stop in zip(edges[:-1], edges[1:], strict=True):
            pitch = int(line[start])
            if not pitch or stop - start < 5:
                continue
            t0 = start_s + int(start) * HOP / RATE
            t1 = min(end_s, start_s + int(stop) * HOP / RATE)
            if t1 > t0:
                result.append(Note(pitch, round(t0, 3), round(t1, 3)))
    return sorted(result, key=lambda n: (n.start_s, n.midi))


def _soundfile(path: Path, offset: int, length: int) -> np.ndarray:
    with SequentialAudio(path) as media:
        rate = media.samplerate
        if (
            not 4000 <= rate <= 192000
            or media.channels > 8
            or offset * rate >= len(media)
        ):
            raise ValueError("unavailable audio window")
        media.seek(offset * rate)
        # 分块降至单声道，避免多声道高采样率输入扩大临时内存。
        pieces = []
        remain = length * rate
        while remain > 0:
            block = media.read(min(rate, remain), dtype="float32", always_2d=True)
            if not len(block):
                break
            pieces.append(DecodedAudio(block, rate).mono)
            remain -= len(block)
    if not pieces:
        raise ValueError("empty audio window")
    divisor = math.gcd(RATE, rate)
    return signal.resample_poly(
        np.concatenate(pieces), RATE // divisor, rate // divisor
    )


def _ffmpeg(path: Path, offset: int, length: int) -> np.ndarray:
    # M4A / AAC 等 libsndfile 无法打开的本地文件。只取固定窗口，禁止网络协议。
    try:
        decoded = subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-loglevel",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-format_whitelist",
                "mov,aac,mp3,wav,flac,ogg,matroska,webm,aiff",
                "-ss",
                str(offset),
                "-i",
                str(path),
                "-map",
                "0:a:0",
                "-t",
                str(length),
                "-ac",
                "1",
                "-ar",
                str(RATE),
                "-f",
                "f32le",
                "pipe:1",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=15,
            check=True,
        )
    except subprocess.SubprocessError as error:
        raise ValueError("audio window unavailable") from error
    return np.frombuffer(decoded.stdout, dtype="<f4")


def _read(path: Path, page: int) -> dict:
    start = page * WINDOW
    offset = max(0, start - PADDING)
    length = start + WINDOW + PADDING - offset
    try:
        mono = _soundfile(path, offset, length)
    except sf.LibsndfileError:
        mono = _ffmpeg(path, offset, length)
    stop = offset + len(mono) / RATE
    if stop <= start:
        raise ValueError("empty audio window")
    end = min(stop, start + WINDOW)
    notes = trace(mono, offset, stop)
    return {
        "start_s": start,
        "end_s": end,
        "notes": [n for n in notes if n.start_s < end and n.end_s > start],
    }


def read_window(path: Path, page: int) -> dict:
    """仅缓存估计音符。并发请求共用一次计算，不写入报告或听评数据库。"""
    source = FileVersion.read(path)

    def compute():
        with _decoders:
            value = _read(source.path, page)
        if not source.current():
            raise ValueError("读谱时录音发生变化")
        return value

    value = _windows.get((source, page), compute)
    return {**value, "notes": list(value["notes"])}


def polyphonic(samples: np.ndarray, limit: int = 180) -> list[Note]:
    """保留同一音区同时出现的稳定谱峰。这里不判定乐器，也不将泛音硬配为声部。"""
    if len(samples) < HOP or not np.isfinite(samples).all():
        return []
    tones = []
    for low, high, width in ((28, 54, 1600), (55, 88, 880)):
        strengths = _strengths(samples, low, high, width)
        # 分音区调节时间分辨率。去掉过弱的邻峰、短暂滑音与低频击打。
        smooth = ndimage.gaussian_filter1d(strengths, sigma=1.2, axis=0)
        stable = (smooth > 0.17 * smooth.max(axis=1, keepdims=True)) & (strengths > 0)
        stable &= smooth == ndimage.maximum_filter1d(smooth, size=3, axis=1)
        stable = ndimage.binary_closing(
            stable, structure=np.ones((3, 1)), border_value=0
        )
        norm = max(float(np.percentile(smooth.max(axis=1), 95)), 1e-6)
        for col in range(stable.shape[1]):
            edges = np.flatnonzero(np.diff(np.r_[False, stable[:, col], False]))
            for a, b in edges.reshape(-1, 2):
                if b - a < (8 if low < 50 else 5):
                    continue
                start = 0 if a <= 1 else int(a)
                end = len(stable) if b >= len(stable) - 1 else int(b)
                weight = float(smooth[a:b, col].mean()) / norm
                if weight < 0.065:
                    continue
                n = Note(
                    low + col, start * HOP / RATE, min(end * HOP, len(samples)) / RATE
                )
                tones.append((weight * math.sqrt(min(b - a, 25)), n))
    # 超长或密集片段按时间交错取峰，避免某个响亮的和弦占满整句。
    bins = {}
    for _, n in sorted(tones, key=lambda pair: -pair[0]):
        bins.setdefault(int(n.start_s * 2), []).append(n)
    selected = []
    while bins and len(selected) < limit:
        for key in list(bins):
            selected.append(bins[key].pop(0))
            if not bins[key]:
                del bins[key]
            if len(selected) == limit:
                break
    return sorted(selected, key=lambda n: (n.start_s, n.midi))


def excerpt_notes(path: Path, start: float, end: float) -> list[Note]:
    """精确裁剪后再测量，音符时间相对于已选片段。"""
    if not 0 < end - start <= 30.00001 or start < 0:
        raise ValueError("invalid excerpt")
    offset = int(start)
    length = math.ceil(end) - offset
    with _decoders:
        try:
            samples = _soundfile(path, offset, length)
        except sf.LibsndfileError:
            samples = _ffmpeg(path, offset, length)
        lo, hi = round((start - offset) * RATE), round((end - offset) * RATE)
        return polyphonic(samples[lo:hi])
