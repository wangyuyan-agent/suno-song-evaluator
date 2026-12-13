"""在本机从混音估计可试听的声部。只处理选定的乐句，不上传或落盘音频。"""

from __future__ import annotations

import importlib.util
import io
import logging
import math
import os
import re
import subprocess
import sys
import threading
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy import fft, ndimage, signal

from . import audio, demucs_worker, local_score
from .astra_parts import MAX_SECONDS
from .media_cache import FileVersion, MediaCache
from .util import content_hash, file_sha256

# 时域合成保留录音的相位和立体声，按约一秒的帧组计算，限制多声部临时数组。
RATE = 32000
SIZE = 3072
HOP = SIZE // 8
_WINDOW = signal.windows.hann(SIZE, sym=False).astype(np.float32)
_OVERLAP = float(np.dot(_WINDOW, _WINDOW) / HOP)
_BINS = np.arange(SIZE // 2 + 1, dtype=np.float32)
_HARMONICS = np.arange(1, 9, dtype=np.float32)


class SourceChanged(ValueError):
    """分谱和当前录音已不匹配。"""


@dataclass(frozen=True)
class Stems:
    tracks: tuple[bytes, ...]
    method: str
    parts: tuple[dict, ...] = ()


_cache = MediaCache[Stems](10, 48 << 20, lambda c: sum(map(len, c.tracks)))
_render_lock = threading.BoundedSemaphore(1)
_local_slot = threading.Lock()


def _voice(name: str) -> bool:
    return bool(
        re.search(
            r"唱|[人男女童]声|和声|和音|哼鸣|vocal|voice|choir|\bvox\b", name, re.I
        )
    )


def _tuning(magnitude: np.ndarray, f0: float, vocal: bool) -> np.ndarray:
    """在记谱音高附近沿多个倍频共同跟踪微小偏音和滑音，避免把单个强泛音当基音。"""
    steps = np.arange(-8, 9, dtype=np.float32) * (0.125 if vocal else 0.06)
    candidates = f0 * np.exp2(steps / 12)
    positions = np.minimum(candidates[:, None] * _HARMONICS, SIZE // 2 - 1)
    lo = positions.astype(np.int32)
    frac = positions - lo
    value = magnitude[:, lo] * (1 - frac) + magnitude[:, lo + 1] * frac
    scores = (np.sqrt(value) / np.sqrt(_HARMONICS)).sum(axis=2)
    scores *= 1 - (0.12 if vocal else 0.48) * np.square(steps)
    best = candidates[np.argmax(ndimage.gaussian_filter1d(scores, 1, axis=0), axis=1)]
    return ndimage.gaussian_filter1d(best, 0.8)


def _score_weight(
    part: dict, times: np.ndarray, magnitude: np.ndarray, center: np.ndarray
) -> np.ndarray:
    vocal = _voice(part["name"])
    low = bool(re.search("低音|贝斯|bass", part["name"], re.I))
    weight = np.zeros_like(magnitude)
    active = np.zeros(len(times), dtype=np.float32)
    # 人声的辅音可能先于稳定音高，弦振动也可能延续到记谱边界之后。
    attack, release = (0.14, 0.16) if vocal else (0.048, 0.32)
    for note in part["notes"]:
        start, end = note["start_s"], note["end_s"]
        if end + release < times[0] or start - attack > times[-1]:
            continue
        index = slice(
            np.searchsorted(times, start - attack),
            np.searchsorted(times, end + release, side="right"),
        )
        t = times[index]
        if not len(t):
            continue
        shape = np.clip(
            np.minimum((t - start) / attack + 1, (end - t) / release + 1), 0, 1
        ).astype("f")
        shape *= shape * (3 - 2 * shape)
        np.maximum(active[index], shape, out=active[index])
        base = (440 * SIZE / RATE) * 2 ** ((note["midi"] - 69) / 12)
        pitch = _tuning(magnitude[index], base, vocal)[:, None]
        harmonic = np.maximum(1, np.rint(_BINS / pitch))
        delta = (_BINS - harmonic * pitch) / (
            1.04 + _BINS * (0.013 if vocal else 0.005)
        )
        # 钟形软掩膜保留音高两侧的谱泄漏，同一件乐器的和弦取包络。
        band = 1 / (1 + delta * delta) ** 2
        # 尤其在八度、五度重叠时，优先把实测基音交给对应声部。
        # 不压掉无人竞争的泛音，以保留拨弦的亮度和人声共鸣。
        band *= np.where(
            harmonic == 1, 10, 1 / (1 + (harmonic - 1) * (0.4 if low else 0.09))
        )
        band *= shape[:, None]
        np.maximum(weight[index], band, out=weight[index])
    if vocal:
        weight *= 0.18 + 1.75 * center**3
        air = 0.16 * np.clip((_BINS - 220) / 240, 0, 1)
        weight += active[:, None] * center**5 * (air + 0.001)
    elif low:
        weight *= 0.1 + 1.45 / (1 + (_BINS / 32) ** 2)
    else:
        weight *= 0.8 + 1.8 * (1 - center)
        weight += active[:, None] * (1 - center) ** 2 * 0.045
    return weight


def separate(samples: np.ndarray, parts: list[dict], start: float) -> list[np.ndarray]:
    """将已对齐的乐句按谱面引导的时频掩膜分离，未被可靠归属的残差不强塞给独听声部。"""
    frames = len(samples)
    padded = np.pad(samples, ((SIZE // 2, SIZE // 2 + HOP), (0, 0)))
    windows = np.lib.stride_tricks.sliding_window_view(padded, SIZE, axis=0)[::HOP]
    outputs = [np.zeros_like(padded) for _ in parts]
    for first in range(0, len(windows), 96):
        last = min(first + 96, len(windows))
        begin, finish = max(first - 5, 0), min(last + 5, len(windows))
        span = slice(first - begin, last - begin)
        times = np.arange(begin, finish) * (HOP / RATE) + start
        spectrum = fft.rfft(windows[begin:finish] * _WINDOW, axis=-1)
        mid = np.abs(spectrum.mean(axis=1))
        if samples.shape[1] == 2:
            side = np.abs(spectrum[:, 0] - spectrum[:, 1]) * 0.5
            center = mid / (mid + side + 1e-7)
            magnitude = mid + side
        else:
            center = np.full_like(mid, 0.84)
            magnitude = mid
        weights = [_score_weight(p, times, magnitude, center) for p in parts]
        # 所有轨共用分母。用同一时间轴合听时，同一频点不会重复放大。
        normalization = sum(weights) + (0.07 if len(parts) == 1 else 0.029)
        for p, weight, out in zip(parts, weights, outputs, strict=True):
            mask = ndimage.gaussian_filter(weight / normalization, (0.8, 0.45))[span]
            chosen = spectrum[span] * mask[:, None, :]
            if _voice(p["name"]) and samples.shape[1] == 2:
                chosen = 0.35 * chosen + 0.65 * chosen.mean(axis=1, keepdims=True)
            rebuilt = fft.irfft(chosen, axis=-1) * (_WINDOW / _OVERLAP)
            # 同一组内相距八个步长的窗彼此不重叠。
            for k in range(min(SIZE // HOP, last - first)):
                values = (
                    rebuilt[k :: SIZE // HOP]
                    .transpose(0, 2, 1)
                    .reshape(-1, samples.shape[1])
                )
                lo = (first + k) * HOP
                out[lo : lo + len(values)] += values
    return [o[SIZE // 2 : SIZE // 2 + frames] for o in outputs]


def _resample(samples: np.ndarray, rate: int, target: int) -> np.ndarray:
    if rate == target:
        return samples
    ratio = math.gcd(rate, target)
    return signal.resample_poly(samples, target // ratio, rate // ratio, axis=0)


def _model_version() -> FileVersion | None:
    # 仅显式启用本机权重。既不加载远程文件，也不在启动服务时分配推理内存。
    name = os.getenv("SONG_EVAL_DEMUCS_MODEL", "").strip()
    if name:
        try:
            return FileVersion.read(Path(name))
        except OSError:
            logging.getLogger(__name__).warning("本地模型不可用，使用乐谱引导分离")
    return None


def _worker_environment() -> dict[str, str]:
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR") if k in os.environ}
    env["OPENBLAS_NUM_THREADS"] = "1"
    if sys.platform == "linux":
        # 推理进程会反复申请大张量。让 glibc 及时释放，不影响主进程的分配器。
        env.update(
            MALLOC_ARENA_MAX="2",
            MALLOC_MMAP_THRESHOLD_="131072",
            MALLOC_TRIM_THRESHOLD_="131072",
        )
    return env


def _demix(model: FileVersion, samples: np.ndarray, rate: int) -> np.ndarray:
    # 短进程按选段隔离推理内存，不继承服务中的 API 密钥。只在管道传递 PCM。
    stereo = _resample(samples, rate, demucs_worker.RATE)
    if stereo.shape[1] == 1:
        stereo = np.repeat(stereo, 2, axis=1)
    if len(stereo) > demucs_worker.MAX_FRAMES:
        raise ValueError("声部分离选段超长")
    result = subprocess.run(
        [sys.executable, "-I", demucs_worker.__file__, str(model.path)],
        env=_worker_environment(),
        input=stereo.astype("<f4", copy=False).tobytes(),
        capture_output=True,
        timeout=120,
        check=True,
    )
    if not model.current():
        raise ValueError("分离模型已改变")
    waves = np.frombuffer(result.stdout, dtype="<f4").reshape(
        demucs_worker.STEMS, len(stereo), 2
    )
    if not np.isfinite(waves).all():
        raise ValueError("无效的分离结果")
    return waves


# 该固定模型的输出按鼓、贝斯、其他、人声、吉他、钢琴排序。
DRUMS, BASS, OTHER, VOCALS, GUITAR, PIANO = range(6)


def _head(name: str) -> int:
    if _voice(name):
        return VOCALS
    for pattern, index in (
        ("鼓|打击|drum|percussion", DRUMS),
        ("低音拨弦|低音弹拨|贝斯|bass", BASS),
        ("吉他|拨弦|弹拨|guitar", GUITAR),
        ("钢琴|键盘|piano", PIANO),
    ):
        if re.search(pattern, name, re.I):
            return index
    return OTHER


def _assign(stems: np.ndarray, parts: list[dict], start: float) -> list[np.ndarray]:
    groups: dict[int, list[int]] = {}
    for index, part in enumerate(parts):
        groups.setdefault(_head(part["name"]), []).append(index)
    tracks = {}
    for head, indices in groups.items():
        wave = _resample(stems[head], demucs_worker.RATE, RATE)
        if len(indices) == 1 and head != OTHER:
            tracks[indices[0]] = wave
            continue
        # 例如两行都是人声时，只在单独的人声轨内重新分配，避免重复叠加。
        group = [parts[i] for i in indices]
        tracks.update(zip(indices, separate(wave, group, start), strict=True))
    return [tracks[i] for i in range(len(parts))]


def _read(
    version: FileVersion, digest: str, start: float, end: float
) -> tuple[np.ndarray, int]:
    if not digest or file_sha256(version.path) != digest:
        raise SourceChanged("原录音已改变，不能与这份分谱对齐。请重新听辨或导入分轨。")
    clip = audio.read_excerpt(version.path, start, end)
    if abs(clip.duration_s - (end - start)) > 0.05 or not clip.samples.size:
        raise ValueError("录音长度与乐句不一致")
    samples = clip.samples[:, :2]
    if not np.all(np.isfinite(samples)):
        raise ValueError("录音含无效采样")
    return samples, clip.sample_rate_hz


def _render(
    version: FileVersion,
    result: dict,
    span: dict,
    digest: str,
    model: FileVersion | None,
) -> Stems:
    start, end = span["start_s"], span["end_s"]
    samples, rate = _read(version, digest, start, end)
    parts = result["parts"]
    method = "score"
    waves = []
    if model:
        try:
            waves = _assign(_demix(model, samples, rate), parts, start)
            method = "demucs"
        except (OSError, ValueError, subprocess.SubprocessError):
            logging.getLogger(__name__).warning("模型分离失败，已改用本地乐谱估计")
    if not waves:
        waves = separate(_resample(samples, rate, RATE), parts, start)
    if not version.current():
        raise SourceChanged("分离期间原录音已改变。请重新核对分谱。")
    return Stems(_encode_tracks(waves), method)


def _encode_tracks(waves: list[np.ndarray]) -> tuple[bytes, ...]:
    # 统一增益，保留原来各声部之间的响度差。试听不影响分析报告。
    gain = 0.97 / max(0.97, *(float(np.abs(w).max()) for w in waves))
    tracks = []
    for wave in waves:
        stream = io.BytesIO()
        sf.write(stream, wave * gain, RATE, format="WAV", subtype="PCM_16")
        tracks.append(stream.getvalue())
    return tuple(tracks)


def part_stems(path: Path, result: dict) -> Stems:
    """按源文件、时间段和谱面复用同一次分离，各次请求仍单独核对播放权限。"""
    span = result["excerpts"][0]
    start, end = span["start_s"], span["end_s"]
    parts = result["parts"]
    if not (
        0 <= start < end
        and 0.5 <= end - start <= MAX_SECONDS + 1e-6
        and 1 <= len(parts) <= 6
    ):
        raise ValueError("乐句或声部不可用")
    version = FileVersion.read(path)
    digest = result["audio_sha256"].get(span["artifact_id"])
    model = _model_version()
    key = (version, digest, start, end, content_hash(parts), model)

    def compute():
        with _render_lock:
            return _render(version, result, span, digest, model)

    return _cache.get(key, compute)


def part_clip(path: Path, result: dict, index: int) -> tuple[bytes, str]:
    if not 0 <= index < len(result["parts"]):
        raise ValueError("乐句或声部不可用")
    playback = part_stems(path, result)
    return playback.tracks[index], playback.method


class Busy(RuntimeError):
    """另一个乐句正在占用分离引擎。"""


def local_enabled() -> bool:
    model = _model_version()
    if not model or model.size != demucs_worker.SIZE_BYTES:
        return False
    try:
        return all(
            importlib.util.find_spec(name)
            for name in ("onnxruntime", "google.protobuf")
        )
    except ImportError:
        return False


def _group_score(
    model: FileVersion, source: FileVersion, digest: str, start: float, end: float
) -> Stems:
    samples, rate = _read(source, digest, start, end)
    reference = float(np.sqrt(np.mean(samples**2)))
    if reference < 1e-5:
        return Stems((), "demucs")
    stems = _demix(model, samples, rate)
    parts = []
    waves = []
    # 各声部独立估算音高。低音保留低八度，主唱的强泛音不再另起一条旋律。
    for head, name, bands in (
        (VOCALS, "人声", ((40, 82, 960),)),
        (GUITAR, "吉他", ((40, 85, 1056),)),
        (PIANO, "钢琴", ((31, 54, 1440), (55, 86, 768))),
        (BASS, "贝斯", ((28, 55, 1600),)),
        (DRUMS, "鼓", ()),
        (OTHER, "其他伴奏", ((36, 84, 960),)),
    ):
        if not local_score.audible(stems[head], demucs_worker.RATE, reference):
            continue
        wave = _resample(stems[head], demucs_worker.RATE, RATE)
        waves.append(wave)
        entry, release = local_score.bounds(wave, RATE, start, end)
        notes = local_score.notes(wave, RATE, start, end, bands)
        parts.append(
            {
                "name": name,
                "percussion": head == DRUMS,
                "entry_s": entry,
                "release_s": release,
                "notes": [
                    n
                    for n in notes
                    if n["end_s"] > entry - 0.12 and n["start_s"] < release + 0.12
                ],
            }
        )
    if not source.current():
        raise SourceChanged("分离期间录音发生变化，请重新核对。")
    return Stems(_encode_tracks(waves) if waves else (), "demucs", tuple(parts))


def prepare_local(
    scope: tuple[str, str], path: Path, digest: str, start: float, end: float
) -> dict:
    """用户主动选择一段原曲，临时分轨并测谱，不需要生成听评记录。"""
    model = _model_version()
    if (
        not model
        or not 0 <= start < end
        or not 0.5 <= end - start <= MAX_SECONDS + 1e-6
    ):
        raise ValueError("本机分离需要 0.5 至 30 秒的选段和有效权重")
    source = FileVersion.read(path)
    token = content_hash([scope, digest, start, end, repr(source), repr(model)])
    key = (scope, source, digest, model, token)

    def compute():
        # 已存分谱可能正在预热。只让一次主动分离等它做完，避免浏览器
        # 多轮重试都碰上后台任务。同段请求由缓存合并，其他选段不排队。
        message = "正在分离另一段录音，请稍后再试。"
        if not _local_slot.acquire(blocking=False):
            raise Busy(message)
        try:
            if not _render_lock.acquire(timeout=15):
                raise Busy(message)
            try:
                return _group_score(model, source, digest, start, end)
            finally:
                _render_lock.release()
        finally:
            _local_slot.release()

    stems = _cache.get(key, compute, temporary=True)
    return {"id": token, "parts": stems.parts, "method": stems.method}


def local_stems(
    scope: tuple[str, str], path: Path, digest: str, token: str
) -> Stems | None:
    # 每次回听检查项目、版本和模型。链接过期时只允许重新点选，不在 GET 中重新推理。
    key = (scope, FileVersion.read(path), digest, _model_version(), token)
    return _cache.get_if_ready(key)
