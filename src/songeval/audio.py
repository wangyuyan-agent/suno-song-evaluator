from __future__ import annotations

import json
import math
import subprocess
import tempfile
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy import signal

from .enums import EvaluationStatus
from .models import (
    AudioMetrics,
    CropVerification,
    DifferenceHotspot,
    EncodingFingerprint,
    EndingDiagnostics,
    PairwiseComparison,
    StructureAnalysis,
    StructureBoundary,
    StructureSegment,
)
from .util import dbfs, file_sha256

AUDIO_TOOL_TIMEOUT_S = 120
# 声道滤波、立体声和频谱分析共用四个工作线程，避免项目多时按曲目创建线程。
_audio_workers = ThreadPoolExecutor(max_workers=4, thread_name_prefix="song-dsp")


@dataclass(frozen=True)
class DecodedAudio:
    samples: np.ndarray
    sample_rate_hz: int

    @property
    def channels(self) -> int:
        return 1 if self.samples.ndim == 1 else int(self.samples.shape[1])

    @property
    def duration_s(self) -> float:
        return len(self.samples) / self.sample_rate_hz

    @property
    def mono(self) -> np.ndarray:
        if self.samples.ndim == 1:
            return self.samples
        if self.channels == 1:
            return self.samples[:, 0]
        if self.channels == 2 and self.samples.dtype.kind == "f":
            # 保留原有精度，仅省去对每个立体声采样点的通用归约。
            result = self.samples[:, 0] + self.samples[:, 1]
            result *= 0.5
            return result
        return np.mean(self.samples, axis=1)


@dataclass(frozen=True)
class FeatureSeries:
    times_s: np.ndarray
    chroma: np.ndarray
    onset: np.ndarray
    energy_db: np.ndarray
    centroid_hz: np.ndarray
    duration_s: float
    hop_s: float


def _ffprobe(path: Path) -> dict:
    media_path = path.resolve()
    try:
        completed = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration,format_name:stream=codec_name,sample_rate,channels,"
                "channel_layout,bits_per_raw_sample,bits_per_sample",
                "-of",
                "json",
                "--",
                str(media_path),
            ],
            check=True,
            capture_output=True,
            text=True,
            timeout=AUDIO_TOOL_TIMEOUT_S,
        )
        return json.loads(completed.stdout)
    except FileNotFoundError as error:
        raise ValueError(
            "ffprobe is required to inspect this audio format; install ffmpeg"
        ) from error
    except subprocess.TimeoutExpired as error:
        raise ValueError(
            f"audio inspection timed out after {AUDIO_TOOL_TIMEOUT_S} seconds: {path}"
        ) from error
    except (
        subprocess.CalledProcessError,
        json.JSONDecodeError,
        KeyError,
    ) as error:
        raise ValueError(f"not a decodable audio file: {path}") from error


def probe_encoding(path: str | Path) -> tuple[EncodingFingerprint, float]:
    media_path = Path(path)
    try:
        info = sf.info(media_path)
        subtype = info.subtype or ""
        digits = "".join(character for character in subtype if character.isdigit())
        bit_depth = int(digits) if digits else None
        encoding = EncodingFingerprint(
            container=info.format,
            codec=info.subtype,
            sample_rate_hz=info.samplerate,
            bit_depth=bit_depth,
            channels=info.channels,
            channel_layout="mono"
            if info.channels == 1
            else "stereo"
            if info.channels == 2
            else None,
        )
        return encoding, float(info.frames / info.samplerate)
    except (RuntimeError, TypeError):
        payload = _ffprobe(media_path)
        stream = next(
            (
                item
                for item in payload.get("streams", [])
                if item.get("sample_rate") is not None
            ),
            {},
        )
        bits = stream.get("bits_per_raw_sample") or stream.get("bits_per_sample")
        encoding = EncodingFingerprint(
            container=payload.get("format", {}).get("format_name"),
            codec=stream.get("codec_name"),
            sample_rate_hz=int(stream["sample_rate"])
            if stream.get("sample_rate")
            else None,
            bit_depth=int(bits) if bits and str(bits).isdigit() else None,
            channels=stream.get("channels"),
            channel_layout=stream.get("channel_layout"),
        )
        try:
            return encoding, float(payload["format"]["duration"])
        except (KeyError, TypeError, ValueError) as error:
            raise ValueError(f"not a decodable audio file: {media_path}") from error


def load_audio(path: str | Path, always_2d: bool = True) -> DecodedAudio:
    media_path = Path(path).resolve()
    try:
        samples, sample_rate = sf.read(
            media_path,
            dtype="float32",
            always_2d=always_2d,
        )
        if len(samples) == 0:
            raise ValueError(f"audio contains no decodable frames: {media_path}")
        return DecodedAudio(samples=samples, sample_rate_hz=int(sample_rate))
    except (RuntimeError, TypeError):
        encoding, _ = probe_encoding(media_path)
        sample_rate = encoding.sample_rate_hz or 48_000
        channels = encoding.channels or 2
        if channels <= 0:
            raise ValueError(f"not a decodable audio file: {media_path}") from None
        try:
            with tempfile.TemporaryFile() as decoded:
                subprocess.run(
                    [
                        "ffmpeg",
                        "-nostdin",
                        "-v",
                        "error",
                        "-i",
                        str(media_path),
                        "-f",
                        "f32le",
                        "-acodec",
                        "pcm_f32le",
                        "-ac",
                        str(channels),
                        "-ar",
                        str(sample_rate),
                        "-",
                    ],
                    check=True,
                    stdout=decoded,
                    stderr=subprocess.PIPE,
                    timeout=AUDIO_TOOL_TIMEOUT_S,
                )
                decoded_size = decoded.tell()
                frame_size = channels * np.dtype("<f4").itemsize
                if decoded_size == 0:
                    raise ValueError(
                        f"audio contains no decodable frames: {media_path}"
                    )
                if decoded_size % frame_size:
                    raise ValueError(f"not a decodable audio file: {media_path}")
                decoded.seek(0)
                flat = np.fromfile(decoded, dtype="<f4", count=decoded_size // 4)
        except FileNotFoundError as error:
            raise ValueError(
                "ffmpeg is required to decode this audio format; install ffmpeg"
            ) from error
        except subprocess.TimeoutExpired as error:
            raise ValueError(
                f"audio decoding timed out after {AUDIO_TOOL_TIMEOUT_S} seconds: "
                f"{media_path}"
            ) from error
        except subprocess.CalledProcessError as error:
            raise ValueError(f"not a decodable audio file: {media_path}") from error
        samples = flat.reshape((-1, channels))
        if not always_2d and channels == 1:
            samples = samples[:, 0]
        if len(samples) == 0:
            raise ValueError(
                f"audio contains no decodable frames: {media_path}"
            ) from None
        return DecodedAudio(samples=samples, sample_rate_hz=sample_rate)


class SequentialAudio(sf.SoundFile):
    """显式顺序读取，不让 SoundFile 在每次 read 后重新定位有状态的 MP3 解码器。"""

    def seekable(self) -> bool:
        return False


def read_excerpts(
    path: str | Path, spans: set[tuple[float, float]]
) -> dict[tuple[float, float], DecodedAudio]:
    """压缩音频从头顺序解码到最后一个窗口，保留与整曲解码相同的状态。"""
    try:
        with SequentialAudio(path) as stream:
            rate = stream.samplerate
            ranges = {}
            results = {}
            for span in sorted(spans):
                start = max(0, round(span[0] * rate))
                end = min(len(stream), round(span[1] * rate))
                if end <= start:
                    results[span] = DecodedAudio(
                        np.empty((0, stream.channels), dtype="f"), rate
                    )
                else:
                    ranges[span] = (start, end)
            if stream.format in {"WAV", "WAVEX", "RF64", "FLAC", "AIFF"}:
                for span, (start, end) in ranges.items():
                    stream.seek(start)
                    results[span] = DecodedAudio(
                        stream.read(end - start, dtype="float32", always_2d=True), rate
                    )
                return results
            if not ranges:
                return results
            # 只保留需要的短片段。按时间顺序前进，重叠窗口分享同一批样本。
            chunks: dict[tuple[float, float], list[np.ndarray]] = {
                span: [] for span in ranges
            }
            frames = max(end for _, end in ranges.values())
            for offset in range(0, frames, 131072):
                block = stream.read(
                    min(131072, frames - offset), dtype="float32", always_2d=True
                )
                for span, (start, end) in ranges.items():
                    lo = max(0, start - offset)
                    hi = min(len(block), end - offset)
                    if hi > lo:
                        chunks[span].append(block[lo:hi].copy())
            for span, pieces in chunks.items():
                if not pieces:
                    raise ValueError("未能完整读取录音片段")
                results[span] = DecodedAudio(
                    pieces[0] if len(pieces) == 1 else np.concatenate(pieces), rate
                )
            return results
    except (RuntimeError, TypeError):
        # 对 libsndfile 不支持的格式保留原有 ffmpeg 时间轴与解码规则。
        audio = load_audio(path)
        rate = audio.sample_rate_hz
        return {
            (start, end): DecodedAudio(
                audio.samples[
                    max(0, round(start * rate)) : max(0, round(end * rate))
                ].copy(),
                rate,
            )
            for start, end in spans
        }


def read_excerpt(path: str | Path, start_s: float, end_s: float) -> DecodedAudio:
    span = start_s, end_s
    return read_excerpts(path, {span})[span]


def _resample_mono(audio: DecodedAudio, target_rate: int) -> np.ndarray:
    return _resample(audio.mono, audio.sample_rate_hz, target_rate)


def _resample(values: np.ndarray, rate: int, target_rate: int) -> np.ndarray:
    if rate == target_rate:
        return np.asarray(values, dtype=np.float64)
    gcd = math.gcd(rate, target_rate)
    up, down = target_rate // gcd, rate // gcd
    if len(values) <= 524288 or max(up, down) > 8192 or values.ndim != 1:
        return signal.resample_poly(np.asarray(values, dtype=np.float64), up, down)

    # 保持 scipy 默认 FIR 和整曲采样相位，不为整个长文件创建 float64 输入副本。
    # 左右各扩展一个滤波半径，起点、步长及扩展长度均落在 down 的整数倍。
    taps = _lowpass(max(up, down))
    overlap = _fir_overlap(rate, target_rate)
    step = (524288 // down) * down
    result = np.empty((len(values) * up + down - 1) // down)

    def part_range(lo: int, hi: int):
        for first in range(lo, hi, step):
            last = min(len(values), first + step)
            offset = max(0, first - overlap)
            part = np.asarray(values[offset : last + overlap], dtype=np.float64)
            filtered = signal.resample_poly(part, up, down, window=taps)
            begin, end = first * up // down, (last * up + down - 1) // down
            shift = offset * up // down
            result[begin:end] = filtered[begin - shift : end - shift]

    # 两段写入互不重叠的区间。工作线程数量与歌曲长度无关。
    middle = ((len(values) + 2 * step - 1) // (2 * step)) * step
    left = _audio_workers.submit(part_range, 0, middle)
    part_range(middle, len(values))
    left.result()
    return result


def _silence_edges(
    mono: np.ndarray, sample_rate: int, threshold_dbfs: float = -55.0
) -> tuple[float, float]:
    threshold = 10 ** (threshold_dbfs / 20.0)

    def skip(values: np.ndarray) -> float:
        for start in range(0, len(values), 65536):
            block = np.asarray(values[start : start + 65536], dtype=np.float64)
            active = np.abs(block) >= threshold
            if np.any(active):
                return (start + int(np.argmax(active))) / sample_rate
        return len(values) / sample_rate

    return skip(mono), skip(mono[::-1])


@lru_cache(maxsize=1)
def _peak_kernel() -> tuple[np.ndarray, float, float]:
    # 同 resample_poly(x,4,1) 的零相位低通滤波器，四相共用 21 个相邻样本。
    taps = signal.firwin(81, 0.25, window=("kaiser", 5.0)) * 4
    kernel = np.pad(taps, (0, 3)).reshape(21, 4)[::-1].copy()
    # 每一相分成相邻两点的线性插值和零和残差。残差等于相邻一阶差分
    # 与累积系数的点积，因此可用最大差分给出上界，绝不以采样峰值代替真峰值。
    sums = kernel.sum(axis=0)
    phase = np.arange(4) / 4
    residual = kernel.copy()
    residual[10] -= sums * (1 - phase)
    residual[11] -= sums * phase
    bound = np.abs(residual.cumsum(axis=0)).sum(axis=0).max()
    kernel.setflags(write=False)
    return kernel, float(np.abs(sums).max()) + 1e-12, float(bound) + 1e-12


def _peak_block(chunk: np.ndarray, peak: float) -> float:
    kernel, gain, slope = _peak_kernel()
    width = 128
    padded = np.pad(chunk, (10, 10 + (-len(chunk)) % width))
    view = np.lib.stride_tricks.sliding_window_view
    levels = view(np.abs(padded), width + 20)[::width].max(axis=1)
    changes = view(np.abs(np.diff(padded)), width + 19)[::width].max(axis=1)
    candidates = levels * gain + changes * slope >= peak
    if not candidates.any():
        return peak
    windows = view(padded, 21)[: len(chunk)]
    if np.count_nonzero(candidates) * 4 < len(candidates):
        windows = windows[np.repeat(candidates, width)[: len(chunk)]]
    result = windows @ kernel
    return max(peak, float(result.max()), -float(result.min()))


def _streaming_true_peak(
    samples: np.ndarray,
    sample_rate: int,
    oversample: int = 4,
    block_s: float = 2.0,
    *,
    leading: int = 0,
    trailing: int = 0,
    peak: float = 0.0,
) -> float:
    values = np.asarray(samples)
    if values.ndim == 1:
        values = values[:, None]
    if not len(values):
        return 0.0
    block = max(1, int(block_s * sample_rate))
    # Small overlap avoids losing interpolation peaks at block boundaries.
    overlap = min(64, block // 4)
    for channel_index in range(values.shape[1]):
        channel = values[:, channel_index]
        start = leading
        while start < len(channel) - trailing:
            end = min(len(channel) - trailing, start + block)
            chunk_start = max(0, start - overlap)
            chunk_end = min(len(channel), end + overlap)
            chunk = np.asarray(channel[chunk_start:chunk_end], dtype=np.float64)
            if oversample == 4:
                peak = _peak_block(chunk, peak)
            else:
                oversampled = signal.resample_poly(chunk, oversample, 1)
                peak = max(peak, float(np.max(np.abs(oversampled))))
            start = end
    return peak


def _rms_db(values: np.ndarray) -> float:
    if not len(values):
        return -120.0
    return dbfs(float(np.sqrt(np.mean(np.square(values)))))


def diagnose_ending(
    mono: np.ndarray,
    sample_rate: int,
    *,
    trailing_silence_s: float,
) -> EndingDiagnostics:
    """Describe the decoded file boundary without claiming an audible defect."""
    values = np.asarray(mono[-max(2, 2 * sample_rate) :], dtype=np.float64)
    if sample_rate <= 0 or len(values) < max(2, int(0.25 * sample_rate)):
        return EndingDiagnostics(
            classification="indeterminate",
            status=EvaluationStatus.INDETERMINATE,
            trailing_silence_s=trailing_silence_s,
            final_100ms_rms_dbfs=-120.0,
            preceding_1s_rms_dbfs=-120.0,
            final_to_preceding_db=0.0,
            boundary_sample_peak_dbfs=-120.0,
            evidence=("audio is too short for a stable ending diagnostic",),
        )
    final_frames = max(1, int(round(0.100 * sample_rate)))
    preceding_frames = max(1, int(round(1.000 * sample_rate)))
    final = values[-final_frames:]
    final_10ms_frames = max(1, int(round(0.010 * sample_rate)))
    final_10ms = values[-final_10ms_frames:]
    preceding_90ms = values[
        max(0, len(values) - final_frames) : max(0, len(values) - final_10ms_frames)
    ]
    preceding_end = max(0, len(values) - final_frames)
    preceding_start = max(0, preceding_end - preceding_frames)
    preceding = values[preceding_start:preceding_end]
    final_db = _rms_db(final)
    final_10ms_db = _rms_db(final_10ms)
    preceding_90ms_db = _rms_db(preceding_90ms)
    preceding_db = _rms_db(preceding)
    delta_db = final_db - preceding_db
    boundary_db = dbfs(float(abs(values[-1])))
    evidence = (
        f"trailing silence={trailing_silence_s:.4f}s",
        f"final 100ms RMS={final_db:.2f} dBFS",
        f"final 10ms RMS={final_10ms_db:.2f} dBFS",
        f"preceding 90ms RMS={preceding_90ms_db:.2f} dBFS",
        f"preceding window RMS={preceding_db:.2f} dBFS",
        f"final/preceding={delta_db:+.2f} dB",
        f"last decoded sample={boundary_db:.2f} dBFS",
    )
    if trailing_silence_s >= 0.250:
        classification = "silence_tail"
        status = EvaluationStatus.PASS
    elif (
        final_db <= -45.0
        or delta_db <= -18.0
        or final_10ms_db <= -45.0
        or final_10ms_db - preceding_90ms_db <= -12.0
    ):
        classification = "natural_decay"
        status = EvaluationStatus.PASS
    elif final_db > -35.0 and delta_db > -8.0:
        classification = (
            "likely_abrupt_boundary"
            if boundary_db > -24.0
            else "active_audio_at_boundary"
        )
        status = EvaluationStatus.INDETERMINATE
    else:
        classification = "indeterminate"
        status = EvaluationStatus.INDETERMINATE
    return EndingDiagnostics(
        classification=classification,
        status=status,
        trailing_silence_s=trailing_silence_s,
        final_100ms_rms_dbfs=final_db,
        preceding_1s_rms_dbfs=preceding_db,
        final_to_preceding_db=delta_db,
        boundary_sample_peak_dbfs=boundary_db,
        evidence=evidence,
    )


class PeakEnvelope:
    """各声道等时峰值。保留反相信号、单侧独奏和跨块的尾部瞬态。"""

    def __init__(self, frames: int, bins: int = 768):
        if frames <= 0:
            raise ValueError("所选区间没有可用的声音样本")
        bins = min(bins, frames)
        self.edges = np.arange(bins + 1, dtype=np.int64) * frames // bins
        self.values = np.zeros(bins, dtype=np.float32)
        self.offset = 0

    def add(self, absolute: np.ndarray) -> None:
        stop = self.offset + len(absolute)
        if not len(absolute) or stop > self.edges[-1]:
            raise ValueError("音频区间读取不完整")
        first = self.edges.searchsorted(self.offset, side="right") - 1
        last = self.edges.searchsorted(stop)
        starts = self.edges[first:last] - self.offset
        starts[0] = 0
        peaks = np.maximum.reduceat(absolute.ravel(), starts * absolute.shape[1])
        previous = self.values[first:last]
        np.maximum(previous, peaks, out=previous)
        self.offset = stop

    def finish(self) -> bytes:
        if self.offset != self.edges[-1]:
            raise ValueError("音频区间读取不完整")
        return np.rint(np.clip(self.values, 0, 1) * 255).astype(np.uint8).tobytes()


class _MonoStatistics:
    """6 秒一批，恰好对齐 1.5 秒响度步长。跨批只保留结尾及相邻样本。"""

    def __init__(self, rate: int):
        self.rate = rate
        self.frames = self.leading = self.trailing = 0
        self.total = 0.0
        self.tail = np.empty(0, dtype=np.float32)
        self.levels = []
        self.loud = self.quiet = 0

    def add(self, values: np.ndarray):
        self.total += float(np.sum(values, dtype=np.float64))
        leading, trailing = _silence_edges(values, self.rate)
        if self.leading == self.frames:
            self.leading += round(leading * self.rate)
        silent = round(trailing * self.rate)
        self.trailing = self.trailing + silent if silent == len(values) else silent
        block = 3 * self.rate
        hop = max(1, block // 2)
        data = np.concatenate((self.tail[-hop:], values)) if self.frames else values
        for start in range(0, len(data) - block + 1, hop):
            rms = np.sqrt(
                np.mean(np.square(data[start : start + block], dtype=np.float64))
            )
            level = dbfs(float(rms))
            if level > -70:
                self.levels.append(level)
        # 跨批次的第一处跳变也计入。
        offset = len(data) - len(values) - int(bool(self.frames))
        for start in range(offset, len(data) - 1, 65536):
            window = data[start : start + 65537]
            delta = np.subtract(window[1:], window[:-1], dtype=np.float64)
            np.abs(delta, out=delta)
            self.loud += np.count_nonzero(delta > 0.25)
            self.quiet += np.count_nonzero(delta <= 0.0096)
        self.frames += len(values)
        tail = max(2, 2 * self.rate)
        if len(values) < tail and len(self.tail):
            self.tail = np.concatenate((self.tail[-(tail - len(values)) :], values))
        else:
            self.tail = values[-tail:].copy()

    def lra(self):
        if len(self.levels) < 4:
            return None
        return float(np.percentile(self.levels, 95) - np.percentile(self.levels, 10))

    def clicks(self, last: np.ndarray, reread: Callable[[], np.ndarray]) -> int:
        # 过半差分在 [0, 0.0096] 内时，中位数和 MAD 都不超过 0.0096。
        # 因此 median + 25 * MAD < 0.25。其他情况才需要整轨精确中位数。
        if not self.loud or self.quiet * 2 > self.frames - 1:
            return int(self.loud)
        return _clicks(last if self.frames == len(last) else reread(), self.loud)


def _clicks(mono: np.ndarray, loud: int) -> int:
    diffs = np.subtract(mono[1:], mono[:-1], dtype=np.float64)
    np.abs(diffs, out=diffs)
    median = float(np.median(diffs, overwrite_input=True))
    diffs -= median
    np.abs(diffs, out=diffs)
    mad = float(np.median(diffs, overwrite_input=True)) + 1e-12
    threshold = max(0.25, median + 25.0 * mad)
    if threshold == 0.25:
        return int(loud)
    del diffs
    count = 0
    for start in range(0, len(mono) - 1, 65536):
        window = mono[start : start + 65537]
        diff = np.subtract(window[1:], window[:-1], dtype=np.float64)
        count += np.count_nonzero(np.abs(diff) > threshold)
    return int(count)


class _Stereo:
    """分块合并双声道的协方差。每块各自居中，避免常量信号大数相减。"""

    def __init__(self):
        self.frames = 0
        self.left_mean = self.right_mean = 0.0
        self.left_power = self.right_power = self.covariance = 0.0
        self.mid_power = self.side_power = 0.0

    def add(self, samples: np.ndarray):
        if samples.shape[1] != 2:
            return
        for start in range(0, len(samples), 65536):
            left, right = samples[start : start + 65536].T.astype(np.float64, order="C")
            total = self.frames + len(left)
            weight = len(left) / total
            factor = self.frames * weight
            self.mid_power += _power(left + right)
            self.side_power += _power(left - right)
            ml = float(left.mean())
            mr = float(right.mean())
            dl, dr = ml - self.left_mean, mr - self.right_mean
            self.left_mean += dl * weight
            self.right_mean += dr * weight
            left -= ml
            right -= mr
            self.left_power += _power(left) + dl * dl * factor
            self.right_power += _power(right) + dr * dr * factor
            self.covariance += float(np.einsum("i,i->", left, right)) + dl * dr * factor
            self.frames = total

    def metrics(self) -> tuple[float | None, float | None]:
        if not self.frames:
            return None, None
        correlation = None
        if min(self.left_power, self.right_power) > 1e-24 * self.frames:
            ratio = self.covariance / math.sqrt(self.left_power * self.right_power)
            correlation = max(-1.0, min(1.0, ratio))
        mid = math.sqrt(self.mid_power / self.frames) * 0.5
        side = math.sqrt(self.side_power / self.frames) * 0.5
        return correlation, dbfs(side / max(mid, 1e-12))


def _power(values: np.ndarray) -> float:
    return float(np.einsum("i,i->", values, values))


class _ChannelMeter:
    """K 加权滤波器有连续状态。窗口跨块时保留最后 300 ms 的平方值。"""

    def __init__(self, filters, rate: int, count: int):
        self.filters = [(stage.b, stage.a, stage.passband_gain) for stage in filters]
        self.states = [np.zeros(max(len(b), len(a)) - 1) for b, a, _ in self.filters]
        self.carry = np.empty(0, dtype=np.float32)
        self.hop = rate // 10
        self.powers = np.empty(count)
        self.first = 0

    def add(self, samples: np.ndarray, final: bool):
        values = samples
        for i, (b, a, gain) in enumerate(self.filters):
            output, self.states[i] = signal.lfilter(b, a, values, zi=self.states[i])
            if gain != 1:
                output *= gain
            values = output.astype(samples.dtype, copy=False)
        block = np.concatenate((self.carry, np.square(values)))
        width = self.hop * 4
        scale = 1.0 / width
        # 沿用 pyloudnorm 在不同 NumPy 版本里的单窗口乘法精度。
        dtype = np.asarray(scale * samples.dtype.type(1)).dtype
        if len(block) >= width:
            rows = np.lib.stride_tricks.sliding_window_view(block, width)[:: self.hop]
            last = self.first + len(rows)
            self.powers[self.first : last] = np.multiply(
                np.sum(rows, axis=1), scale, dtype=dtype
            )
            self.first = last
            block = block[len(rows) * self.hop :]
        if final and self.first < len(self.powers):
            # 末尾不足一窗时分母仍为完整窗口宽度。
            self.powers[self.first] = np.sum(block) * scale
            self.first += 1
        self.carry = block.copy()


def _gated_loudness(powers: np.ndarray) -> float | None:
    weights = np.asarray([1.0, 1.0, 1.0, 1.41, 1.41])[: len(powers)]

    def loudness(means):
        with np.errstate(divide="ignore"):
            return -0.691 + 10 * np.log10(np.sum(weights * means, axis=-1))

    levels = loudness(powers.T)
    absolute = levels >= -70.0
    if not absolute.any():
        return None
    adaptive = loudness(powers[:, absolute].copy(order="C").mean(axis=1)) - 10
    valid = (levels > -70.0) & (levels > adaptive)
    if not valid.any():
        return None
    return float(loudness(powers[:, valid].copy(order="C").mean(axis=1)))


def _inspect(
    frames: int,
    rate: int,
    channels: int,
    read: Callable[[int, int], np.ndarray],
    replay: Callable[[], np.ndarray],
    with_features: bool,
    artifact_id: str,
    analysis_run_id: str,
    acquisition_degraded: bool,
) -> tuple[AudioMetrics, FeatureSeries | None, bytes | None]:
    if not frames:
        raise ValueError("audio contains no decodable frames")
    meter = pyln.Meter(rate)
    filters = getattr(meter, "_filters", {})
    streaming = (
        not rate % 10
        and frames >= 8 * rate
        and channels <= 5
        and filters
        and all(hasattr(stage, "passband_gain") for stage in filters.values())
    )
    count = int(np.round((frames / rate - 0.4) / 0.1)) + 1
    meters = (
        [_ChannelMeter(filters.values(), rate, count) for _ in range(channels)]
        if streaming
        else []
    )
    stats = _MonoStatistics(rate)
    spectrum = _Spectrogram(frames, rate) if with_features else None
    envelope = PeakEnvelope(frames) if with_features else None
    halo = _fir_overlap(rate, 11025) if spectrum and streaming else 64
    peak = true_peak = 0.0
    clipped_count = 0
    stereo = _Stereo()
    batch = 6 * rate if streaming else frames
    # 每批恰好包含三个 2 秒真峰值块和整倍数的响度步长。
    # 前后留出真峰值和 FIR 的有效半径。曲中各批的起点对齐重采样相位。
    pending = None
    tasks = []
    integrated_lufs = None
    for first in range(0, frames, batch):
        last = min(first + batch, frames)
        stop = min(last + halo, frames)
        offset = first if pending is None else first + halo
        data = read(offset, stop - offset) if stop > offset else None
        if pending is not None:
            data = np.concatenate((pending, data)) if data is not None else pending
        left = min(first, halo)
        if data is None or len(data) != stop - first + left:
            raise ValueError("音频提前结束，无法核验完整时长")
        block = data[left : left + last - first]
        pending = data[left + last - first - halo :].copy() if last < frames else None
        # 上一批的 K 加权、频谱计算可以和这一批的顺序解码重叠。
        # 同一个滤波器只在前一次完成后才继续，不跨批并发写入状态。
        for task in tasks:
            task.result()
        tasks.clear()
        if streaming:
            for channel, m in enumerate(meters):
                if channels == 2:
                    tasks.append(
                        _audio_workers.submit(m.add, block[:, channel], last == frames)
                    )
                else:
                    m.add(block[:, channel], last == frames)
        else:
            # 短录音、非整数步长或库的滤波器接口变化时沿用公开接口。
            try:
                value = float(meter.integrated_loudness(block))
                if np.isfinite(value):
                    integrated_lufs = value
            except (ValueError, ZeroDivisionError):
                pass
        values = DecodedAudio(data, rate).mono
        mono = values[left : left + len(block)]
        if spectrum is not None:
            tasks.append(
                _audio_workers.submit(
                    spectrum.add_source, values, rate, left, len(block)
                )
            )
        stats.add(mono)
        absolute = np.abs(block)
        if envelope:
            envelope.add(absolute)
        peak = max(peak, float(absolute.max()))
        clipped_count += np.count_nonzero(absolute >= 0.9999)
        true_peak = _streaming_true_peak(
            data, rate, leading=left, trailing=stop - last, peak=true_peak
        )
        if streaming and channels == 2:
            tasks.append(_audio_workers.submit(stereo.add, block))
        else:
            stereo.add(block)
    for task in tasks:
        task.result()
    if meters:
        if any(m.first != count for m in meters):
            raise ValueError("响度窗口不完整")
        integrated_lufs = _gated_loudness(np.stack([m.powers for m in meters]))
    stereo_correlation, side_to_mid_db = stereo.metrics()
    clipped = float(clipped_count / (frames * channels))
    initial, trailing = stats.leading / rate, stats.trailing / rate
    ending = diagnose_ending(stats.tail, rate, trailing_silence_s=trailing)
    macro_click_count = stats.clicks(mono, replay)
    warnings: list[str] = []
    if initial > 2.0:
        warnings.append("long_initial_silence")
    if trailing > 3.0:
        warnings.append("long_trailing_silence")
    if clipped > 1e-5:
        warnings.append("decoded_clipping_hint")
    if macro_click_count:
        warnings.append("macro_click_candidates_require_listening")
    if ending.classification in {
        "active_audio_at_boundary",
        "likely_abrupt_boundary",
    }:
        warnings.append("active_audio_at_file_boundary_requires_listening")
    if acquisition_degraded:
        warnings.append("format_sensitive_absolute_claims_disabled")

    return (
        AudioMetrics(
            artifact_id=artifact_id,
            analysis_run_id=analysis_run_id,
            measured_file_duration_s=frames / rate,
            sample_rate_hz=rate,
            channels=channels,
            peak_dbfs=dbfs(peak),
            true_peak_dbfs=dbfs(true_peak),
            integrated_lufs=integrated_lufs,
            approximate_lra_lu=stats.lra(),
            clipped_sample_ratio=clipped,
            dc_offset=stats.total / frames,
            initial_silence_s=initial,
            trailing_silence_s=trailing,
            macro_click_count=macro_click_count,
            stereo_correlation=stereo_correlation,
            side_to_mid_db=side_to_mid_db,
            acquisition_degraded=acquisition_degraded,
            warnings=tuple(warnings),
            technical_checks={
                "decode": EvaluationStatus.PASS,
                "silence_edges": (
                    EvaluationStatus.FAIL
                    if initial > 2.0 or trailing > 3.0
                    else EvaluationStatus.PASS
                ),
                "hard_cut_or_macro_glitch": (
                    EvaluationStatus.INDETERMINATE
                    if macro_click_count
                    or ending.status == EvaluationStatus.INDETERMINATE
                    else EvaluationStatus.PASS
                ),
                "ending_boundary": ending.status,
                "decoded_clipping": (
                    EvaluationStatus.INDETERMINATE
                    if clipped > 1e-5
                    else EvaluationStatus.PASS
                ),
                "vocal_timbre_change": EvaluationStatus.NOT_EVALUATED,
            },
            evidence_gaps=(
                "vocal timbre change requires separated-vocal or human evidence",
            ),
            ending=ending,
        ),
        spectrum.finish() if spectrum else None,
        envelope.finish() if envelope else None,
    )


def inspect_recording(
    path: str | Path,
    artifact_id: str,
    analysis_run_id: str,
    acquisition_degraded: bool,
    *,
    with_features: bool = True,
) -> tuple[AudioMetrics, FeatureSeries | None, bytes | None]:
    """分批计算客观指标和可选频谱，仅在差分不能排除异常时回读单声道。"""
    try:
        with SequentialAudio(path) as stream:

            def replay() -> np.ndarray:
                stream.seek(0)
                samples = np.empty(len(stream), dtype=np.float32)
                for first in range(0, len(samples), 131072):
                    data = stream.read(
                        min(131072, len(samples) - first),
                        dtype="float32",
                        always_2d=True,
                    )
                    samples[first : first + 131072] = DecodedAudio(
                        data, stream.samplerate
                    ).mono
                return samples

            return _inspect(
                len(stream),
                stream.samplerate,
                stream.channels,
                lambda _offset, n: stream.read(n, dtype="float32", always_2d=True),
                replay,
                with_features,
                artifact_id,
                analysis_run_id,
                acquisition_degraded,
            )
    except sf.LibsndfileError:
        audio = load_audio(path)
        return _inspect(
            len(audio.samples),
            audio.sample_rate_hz,
            audio.channels,
            lambda start, n: audio.samples[start : start + n],
            lambda: audio.mono,
            with_features,
            artifact_id,
            analysis_run_id,
            acquisition_degraded,
        )


def measure_audio(
    path: str | Path,
    artifact_id: str,
    analysis_run_id: str,
    acquisition_degraded: bool,
) -> AudioMetrics:
    return inspect_recording(
        path, artifact_id, analysis_run_id, acquisition_degraded, with_features=False
    )[0]


def extract_features(
    path: str | Path,
    target_rate: int = 11_025,
    n_fft: int = 1024,
    hop_length: int = 512,
) -> FeatureSeries:
    audio = load_audio(path)
    return feature_series(
        audio.mono, audio.sample_rate_hz, target_rate, n_fft, hop_length
    )


@lru_cache(maxsize=8)
def _lowpass(factor: int) -> np.ndarray:
    taps = signal.firwin(20 * factor + 1, 1 / factor, window=("kaiser", 5.0))
    taps.setflags(write=False)
    return taps


def _fir_overlap(rate: int, target: int) -> int:
    divisor = math.gcd(rate, target)
    up, down = target // divisor, rate // divisor
    return max(math.ceil(64 / down), math.ceil(10 * max(up, down) / (up * down))) * down


class _Spectrogram:
    """用一个未完成的分析窗和上一帧幅度跨批次计算频谱，不保留整轨 PCM。"""

    def __init__(
        self,
        frames: int,
        rate: int,
        target: int = 11025,
        size: int = 1024,
        hop: int = 512,
    ):
        if not 0 < hop <= size:
            raise ValueError("hop length must be in the analysis window")
        self.target, self.size, self.hop = target, size, hop
        self.duration = frames / rate
        self.window = signal.get_window("hann", size)
        self.freq = np.fft.rfftfreq(size, d=1.0 / target)
        valid = np.flatnonzero((self.freq >= 55.0) & (self.freq <= 5000.0))
        midi = np.rint(69 + 12 * np.log2(self.freq[valid] / 440.0)).astype(int)
        self.bins = [valid[midi % 12 == note] for note in range(12)]
        length = (frames * target + rate - 1) // rate
        count = max(1, 1 + (length - size) // hop)
        self.chroma = np.zeros((count, 12))
        self.energy = np.empty(count)
        self.centroid = np.empty(count)
        self.flux = np.zeros(count)
        self.index = 0
        self.tail = np.empty(0)
        self.previous = None

    def add_source(self, mono: np.ndarray, rate: int, left: int, length: int):
        divisor = math.gcd(rate, self.target)
        up, down = self.target // divisor, rate // divisor
        factor = max(up, down)
        values = np.asarray(mono, dtype=np.float64)
        if factor > 1:
            # 同一采样率只设计一次低通滤波器，罕见的长滤波器不常驻内存。
            window = _lowpass(factor) if factor <= 8192 else ("kaiser", 5.0)
            values = signal.resample_poly(values, up, down, window=window)
        begin = left * up // down
        self.add(values[begin : begin + (length * up + down - 1) // down])

    def add(self, mono: np.ndarray):
        if len(self.tail):
            mono = np.concatenate((self.tail, mono))
        size, hop = self.size, self.hop
        count = max(0, 1 + (len(mono) - size) // hop)
        for start in range(0, count, 256):
            length = min(256, count - start)
            first = self.index
            last = first + length
            _, _, spectrum = signal.stft(
                mono[start * hop : (start + length - 1) * hop + size],
                fs=self.target,
                window=self.window,
                nperseg=size,
                noverlap=size - hop,
                boundary=None,
                padded=False,
            )
            amplitude = np.abs(spectrum).T
            power = np.square(amplitude)
            energy = np.sqrt(np.mean(power, axis=1) + 1e-16)
            self.energy[first:last] = 20 * np.log10(energy + 1e-12)
            self.centroid[first:last] = np.sum(
                amplitude * self.freq[None, :], axis=1
            ) / (np.sum(amplitude, axis=1) + 1e-12)
            if self.previous is not None:
                delta = np.maximum(amplitude[0] - self.previous, 0)
                self.flux[first] = np.sqrt(np.mean(np.square(delta)))
            self.previous = amplitude[-1].copy()
            delta = np.diff(amplitude, axis=0)
            np.maximum(0, delta, out=delta)
            np.square(delta, out=delta)
            self.flux[first + 1 : last] = np.sqrt(np.mean(delta, axis=1))
            for pitch_class, indices in enumerate(self.bins):
                if len(indices):
                    self.chroma[first:last, pitch_class] = np.sum(
                        power[:, indices], axis=1
                    )
            self.index = last
        self.tail = mono[count * hop :].copy()

    def finish(self) -> FeatureSeries:
        if not self.index:
            self.add(np.zeros(self.size - len(self.tail)))
        if self.index != len(self.flux):
            raise ValueError("频谱窗口不完整")
        times = (np.arange(self.index) * self.hop + self.size / 2) / self.target
        norms = np.linalg.norm(self.chroma, axis=1, keepdims=True)
        return FeatureSeries(
            times_s=times,
            chroma=self.chroma / np.maximum(norms, 1e-12),
            onset=self.flux / max(float(np.percentile(self.flux, 95)), 1e-12),
            energy_db=self.energy,
            centroid_hz=self.centroid,
            duration_s=self.duration,
            hop_s=self.hop / self.target,
        )


def feature_series(
    samples: np.ndarray,
    rate: int,
    target_rate: int = 11_025,
    n_fft: int = 1024,
    hop_length: int = 512,
) -> FeatureSeries:
    spectrum = _Spectrogram(len(samples), rate, target_rate, n_fft, hop_length)
    spectrum.add(_resample(samples, rate, target_rate))
    return spectrum.finish()


def analyze_structure(
    features: FeatureSeries,
    artifact_id: str,
    analysis_run_id: str,
    min_segment_s: float = 8.0,
    max_boundaries: int = 24,
) -> StructureAnalysis:
    if len(features.times_s) < 4:
        return StructureAnalysis(
            artifact_id=artifact_id,
            analysis_run_id=analysis_run_id,
            boundaries=(
                StructureBoundary(time_s=0.0, confidence=1.0),
                StructureBoundary(time_s=features.duration_s, confidence=1.0),
            ),
            segments=(
                StructureSegment(
                    start_s=0.0,
                    end_s=features.duration_s,
                    repeat_group="A",
                    similarity_to_group=1.0,
                ),
            ),
            feature_hop_s=features.hop_s,
            warnings=("insufficient_frames_for_structure",),
        )
    energy = features.energy_db
    energy_z = (energy - np.median(energy)) / (np.std(energy) + 1e-9)
    onset_z = (features.onset - np.median(features.onset)) / (
        np.std(features.onset) + 1e-9
    )
    combined = np.column_stack((features.chroma, energy_z, onset_z))
    novelty = np.linalg.norm(np.diff(combined, axis=0), axis=1)
    smooth_frames = max(1, int(round(1.0 / features.hop_s)))
    if smooth_frames > 1:
        novelty = np.convolve(
            novelty,
            np.ones(smooth_frames) / smooth_frames,
            mode="same",
        )
    minimum_distance = max(1, int(round(min_segment_s / features.hop_s)))
    prominence = max(float(np.percentile(novelty, 65)) * 0.25, 1e-6)
    peaks, properties = signal.find_peaks(
        novelty,
        distance=minimum_distance,
        prominence=prominence,
    )
    if len(peaks) > max_boundaries - 2:
        order = np.argsort(properties["prominences"])[-(max_boundaries - 2) :]
        peaks = np.sort(peaks[order])
    scale = max(float(np.percentile(novelty, 95)), 1e-9)
    boundaries = [StructureBoundary(time_s=0.0, confidence=1.0)]
    for peak in peaks:
        boundaries.append(
            StructureBoundary(
                time_s=float(
                    features.times_s[min(peak + 1, len(features.times_s) - 1)]
                ),
                confidence=float(min(1.0, novelty[peak] / scale)),
            )
        )
    boundaries.append(
        StructureBoundary(time_s=float(features.duration_s), confidence=1.0)
    )
    summaries: list[np.ndarray] = []
    segments: list[StructureSegment] = []
    group_centroids: list[np.ndarray] = []
    group_members: list[int] = []
    boundary_times = [item.time_s for item in boundaries]
    for start_s, end_s in zip(boundary_times, boundary_times[1:], strict=False):
        mask = (features.times_s >= start_s) & (features.times_s < end_s)
        if not np.any(mask):
            summary = np.zeros(14, dtype=np.float64)
        else:
            summary = np.concatenate(
                (
                    np.mean(features.chroma[mask], axis=0),
                    np.array(
                        [
                            np.mean(onset_z[mask]),
                            np.mean(energy_z[mask]),
                        ]
                    ),
                )
            )
        summaries.append(summary)
        similarities = [
            float(
                np.dot(summary, centroid)
                / (
                    max(np.linalg.norm(summary), 1e-12)
                    * max(np.linalg.norm(centroid), 1e-12)
                )
            )
            for centroid in group_centroids
        ]
        if similarities and max(similarities) >= 0.82:
            group_index = int(np.argmax(similarities))
            similarity = similarities[group_index]
            count = group_members[group_index]
            group_centroids[group_index] = (
                group_centroids[group_index] * count + summary
            ) / (count + 1)
            group_members[group_index] += 1
        else:
            group_index = len(group_centroids)
            group_centroids.append(summary.copy())
            group_members.append(1)
            similarity = 1.0
        repeat_group = (
            chr(ord("A") + group_index) if group_index < 26 else f"G{group_index + 1}"
        )
        segments.append(
            StructureSegment(
                start_s=float(start_s),
                end_s=float(end_s),
                repeat_group=repeat_group,
                similarity_to_group=similarity,
            )
        )
    return StructureAnalysis(
        artifact_id=artifact_id,
        analysis_run_id=analysis_run_id,
        boundaries=tuple(boundaries),
        segments=tuple(segments),
        feature_hop_s=features.hop_s,
    )


def _interpolate_features(
    series: FeatureSeries, points: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    source = np.linspace(0.0, 1.0, len(series.times_s))
    target = np.linspace(0.0, 1.0, points)
    chroma = np.column_stack(
        [np.interp(target, source, series.chroma[:, index]) for index in range(12)]
    )
    chroma /= np.maximum(np.linalg.norm(chroma, axis=1, keepdims=True), 1e-12)
    onset = np.interp(target, source, series.onset)
    energy = np.interp(target, source, series.energy_db)
    onset = (onset - np.median(onset)) / (np.std(onset) + 1e-9)
    energy = (energy - np.median(energy)) / (np.std(energy) + 1e-9)
    return chroma, onset, energy


def _top_hotspots(
    pitch: np.ndarray,
    rhythm: np.ndarray,
    energy: np.ndarray,
    duration_a: float,
    duration_b: float,
    offset_a_s: float = 0.0,
    offset_b_s: float = 0.0,
    count: int = 6,
) -> tuple[DifferenceHotspot, ...]:
    families = (
        ("pitch_harmony", pitch),
        ("rhythm_onset", rhythm),
        ("energy_structure", energy),
    )
    candidates: list[tuple[float, str, int, int]] = []
    window = max(4, len(pitch) // 32)
    for family, values in families:
        for start in range(0, len(values), window):
            end = min(len(values), start + window)
            magnitude = float(np.mean(values[start:end]))
            candidates.append((magnitude, family, start, end))
    candidates.sort(reverse=True)
    chosen: list[DifferenceHotspot] = []
    used: list[tuple[int, int]] = []
    for magnitude, family, start, end in candidates:
        if any(
            not (end <= used_start or start >= used_end)
            for used_start, used_end in used
        ):
            continue
        a_start = offset_a_s + duration_a * start / len(pitch)
        a_end = offset_a_s + duration_a * end / len(pitch)
        b_start = offset_b_s + duration_b * start / len(pitch)
        b_end = offset_b_s + duration_b * end / len(pitch)
        chosen.append(
            DifferenceHotspot(
                a_start_s=float(a_start),
                a_end_s=float(a_end),
                b_start_s=float(b_start),
                b_end_s=float(b_end),
                feature_family=family,
                magnitude=magnitude,
                evidence=f"time-normalized {family} divergence",
            )
        )
        used.append((start, end))
        if len(chosen) == count:
            break
    return tuple(chosen)


def compare_feature_series(
    features_a: FeatureSeries,
    features_b: FeatureSeries,
    *,
    project_id: str,
    artifact_a_id: str,
    artifact_b_id: str,
    analysis_run_id: str,
    same_generation_event: bool,
    acquisition_warning: str | None = None,
    deterministic_relation: bool = False,
    excluded_difference_regions: Iterable[tuple[float, float]] = (),
    comparable_region_a_s: tuple[float, float] | None = None,
    comparable_region_b_s: tuple[float, float] | None = None,
    points: int = 384,
) -> PairwiseComparison:
    region_a = comparable_region_a_s or (0.0, features_a.duration_s)
    region_b = comparable_region_b_s or (0.0, features_b.duration_s)
    duration_a = region_a[1] - region_a[0]
    duration_b = region_b[1] - region_b[0]
    if duration_a <= 0 or duration_b <= 0:
        raise ValueError("comparable audio regions must have positive duration")
    comparable_a = _crop_feature_series(features_a, region_a)
    comparable_b = _crop_feature_series(features_b, region_b)
    a_chroma, a_onset, a_energy = _interpolate_features(comparable_a, points)
    b_chroma, b_onset, b_energy = _interpolate_features(comparable_b, points)
    pitch = 1.0 - np.sum(a_chroma * b_chroma, axis=1)
    rhythm = np.minimum(4.0, np.abs(a_onset - b_onset)) / 4.0
    energy = np.minimum(4.0, np.abs(a_energy - b_energy)) / 4.0
    return PairwiseComparison(
        project_id=project_id,
        artifact_a_id=artifact_a_id,
        artifact_b_id=artifact_b_id,
        analysis_run_id=analysis_run_id,
        comparable_region_a_s=region_a,
        comparable_region_b_s=region_b,
        pitch_harmony_distance=float(np.mean(pitch)),
        rhythm_onset_distance=float(np.mean(rhythm)),
        energy_structure_distance=float(np.mean(energy)),
        hotspots=_top_hotspots(
            pitch,
            rhythm,
            energy,
            duration_a,
            duration_b,
            offset_a_s=region_a[0],
            offset_b_s=region_b[0],
        ),
        same_generation_event=same_generation_event,
        parameter_attribution_allowed=not same_generation_event,
        acquisition_warning=acquisition_warning,
        deterministic_relation=deterministic_relation,
        excluded_difference_regions=tuple(excluded_difference_regions),
    )


def _crop_feature_series(
    features: FeatureSeries,
    interval_s: tuple[float, float],
) -> FeatureSeries:
    start, end = interval_s
    mask = (features.times_s >= start) & (features.times_s <= end)
    if not mask.any():
        raise ValueError(f"no feature frames in interval {interval_s}")
    return FeatureSeries(
        times_s=features.times_s[mask] - start,
        chroma=features.chroma[mask],
        onset=features.onset[mask],
        energy_db=features.energy_db[mask],
        centroid_hz=features.centroid_hz[mask],
        duration_s=end - start,
        hop_s=features.hop_s,
    )


def compare_audio_files(
    path_a: str | Path,
    path_b: str | Path,
    **kwargs,
) -> PairwiseComparison:
    return compare_feature_series(
        extract_features(path_a),
        extract_features(path_b),
        **kwargs,
    )


def loudness_match_gain_db(
    lufs_a: float | None, lufs_b: float | None
) -> tuple[float, float]:
    """Return non-positive gains; the louder item is attenuated to the quieter."""
    if lufs_a is None or lufs_b is None:
        return 0.0, 0.0
    target = min(lufs_a, lufs_b)
    return min(0.0, target - lufs_a), min(0.0, target - lufs_b)


def verify_deterministic_crop(
    parent_path: str | Path,
    child_path: str | Path,
    *,
    parent_artifact_id: str,
    child_artifact_id: str,
    analysis_run_id: str,
    correlation_threshold: float = 0.995,
    analysis_rate: int = 4_000,
    envelope_rate: int = 200,
) -> CropVerification:
    parent_audio = load_audio(parent_path)
    child_audio = load_audio(child_path)
    parent = _resample_mono(parent_audio, analysis_rate)
    child = _resample_mono(child_audio, analysis_rate)
    if len(child) > len(parent):
        raise ValueError("crop child cannot be longer than parent")

    coarse_gcd = math.gcd(analysis_rate, envelope_rate)
    parent_envelope = signal.resample_poly(
        parent,
        envelope_rate // coarse_gcd,
        analysis_rate // coarse_gcd,
    )
    child_envelope = signal.resample_poly(
        child,
        envelope_rate // coarse_gcd,
        analysis_rate // coarse_gcd,
    )
    parent_envelope = (parent_envelope - np.mean(parent_envelope)) / (
        np.std(parent_envelope) + 1e-12
    )
    child_envelope = (child_envelope - np.mean(child_envelope)) / (
        np.std(child_envelope) + 1e-12
    )
    correlation = signal.correlate(
        parent_envelope,
        child_envelope,
        mode="valid",
        method="fft",
    )
    lag_frames = int(np.argmax(correlation))
    coarse_lag_s = lag_frames / envelope_rate
    coarse_lag_samples = int(round(coarse_lag_s * analysis_rate))

    search_radius = int(round(0.025 * analysis_rate))
    max_lag = len(parent) - len(child)
    coarse_lag_samples = min(max(0, coarse_lag_samples), max_lag)
    best: tuple[float, int] = (-1.0, coarse_lag_samples)
    child_centered = child - np.mean(child)
    child_norm = np.linalg.norm(child_centered)
    for lag in range(
        max(0, coarse_lag_samples - search_radius),
        min(max_lag, coarse_lag_samples + search_radius) + 1,
    ):
        region = parent[lag : lag + len(child)]
        region_centered = region - np.mean(region)
        denominator = np.linalg.norm(region_centered) * child_norm
        value = (
            float(np.dot(region_centered, child_centered) / denominator)
            if denominator > 1e-12
            else -1.0
        )
        if value > best[0]:
            best = (value, lag)
    coefficient, lag_samples = best
    lag_s = lag_samples / analysis_rate
    return CropVerification(
        parent_artifact_id=parent_artifact_id,
        child_artifact_id=child_artifact_id,
        analysis_run_id=analysis_run_id,
        lag_s=float(lag_s),
        retained_region_correlation=float(coefficient),
        correlation_threshold=correlation_threshold,
        verified=coefficient >= correlation_threshold,
    )


def audio_identity(path: str | Path) -> tuple[str, EncodingFingerprint, float]:
    encoding, duration = probe_encoding(path)
    return file_sha256(path), encoding, duration
