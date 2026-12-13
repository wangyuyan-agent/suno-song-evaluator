"""远程试听只读通道。保留原文件下载语义，分轨按样本边界无损切片。"""

from __future__ import annotations

import io
import logging
import math
import os
import re
import struct
import threading
import wave
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import Receive, Scope, Send

from . import part_audio
from .db import Database
from .media_cache import FileVersion, MediaCache

BLOCK_SECONDS = 2
MAX_BLOCKS = math.ceil(part_audio.MAX_SECONDS / BLOCK_SECONDS)


class AuditionFile(FileResponse):
    """为远程播放器限制单次开放尾请求。让暂停、跳转时被放弃的长响应尽快让路。"""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        headers = Headers(scope=scope)
        # 只限制浏览器音频的开放尾范围。If-Range 校验继续由 FileResponse 完成。
        if (
            scope["app"].state.remote_playback
            and scope["method"] == "GET"
            and headers.get("sec-fetch-dest") == "audio"
            and (match := re.fullmatch(r"bytes=(\d{1,16})-", headers.get("range", "")))
        ):
            start = int(match[1])
            # 第一次只需文件头和首音。后续允许更长的连续读取。
            size = (128 if not start else 256) * 1024
            scope = dict(scope)
            MutableHeaders(scope=scope)["range"] = f"bytes={start}-{start + size - 1}"
        await super().__call__(scope, receive, send)


# 仅缓存短盲听样本的无损编码。缓存键跟随文件版本，每次命中前仍然核对会话归属。
_blind_flac = MediaCache[bytes | None](12, 8 << 20, lambda b: len(b) if b else 0)


def blind_flac(path: Path) -> bytes | None:
    version = FileVersion.read(path)
    if version.size > (8 << 20):
        return None

    def encode():
        try:
            with sf.SoundFile(path) as f:
                # 只对应用生成的 PCM16 做无损编码。旧格式、非标准录音仍走原文件。
                if (
                    f.format != "WAV"
                    or f.subtype != "PCM_16"
                    or f.channels not in (1, 2)
                    or not 0 < f.frames * f.channels * 2 <= version.size
                ):
                    return None
                samples = f.read(dtype="int16", always_2d=True)
                rate = f.samplerate
            buf = io.BytesIO()
            sf.write(buf, samples, rate, format="FLAC", subtype="PCM_16")
            return buf.getvalue() if version.current() else None
        except (OSError, ValueError, RuntimeError):
            return None

    return _blind_flac.get(version, encode)


def media_bytes(
    request: Request, audio: bytes, media_type: str, cache: str, *, limit: int = 0
) -> Response:
    """内存音频支持单个范围、浏览器短探测和拖动定位。"""
    size = len(audio)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": cache}
    status = 200
    match = re.fullmatch(
        r"bytes=(\d{0,16})-(\d{0,16})", request.headers.get("range", "")
    )
    if (
        match
        and any(match.groups())
        and request.method == "GET"
        and "if-range" not in request.headers
    ):
        a, b = match.groups()
        start = int(a) if a else max(0, size - int(b))
        end = min(int(b), size - 1) if a and b else size - 1
        if limit and a and not b and request.headers.get("sec-fetch-dest") == "audio":
            end = min(end, start + limit - 1)
        if start > end:
            return Response(
                status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"}
            )
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        status = 206
        audio = audio[start : end + 1]
    headers["Content-Length"] = str(len(audio))
    return Response(
        audio if request.method == "GET" else b"",
        status_code=status,
        media_type=media_type,
        headers=headers,
    )


def _block(wav: wave.Wave_read, block: int, flac: bool) -> bytes:
    # 只切本机已经过统一增益处理的 PCM。各声部的分块位置严格相同。
    rate = wav.getframerate()
    frames = BLOCK_SECONDS * rate
    pos = block * frames
    if pos < 0 or pos >= wav.getnframes():
        raise HTTPException(416, "声部片段已超出选段。")
    wav.setpos(pos)
    pcm = wav.readframes(frames)
    buf = io.BytesIO()
    samples = np.frombuffer(pcm, dtype="<i2").reshape(-1, wav.getnchannels())
    sf.write(buf, samples, rate, format="FLAC" if flac else "WAV", subtype="PCM_16")
    return buf.getvalue()


def voice_response(
    request: Request, track: bytes, method: str, block: int | None
) -> Response:
    headers = {"Cache-Control": "private, no-store", "X-Separation": method}
    if block is None:
        return Response(track, media_type="audio/wav", headers=headers)
    flac = request.headers.get("accept") == "audio/flac"
    with wave.open(io.BytesIO(track), "rb") as wav:
        body = _block(wav, block, flac)
    headers["Vary"] = "Accept"
    return Response(
        body,
        media_type="audio/flac" if flac else "audio/wav",
        headers=headers,
    )


def _block_weights(
    tracks: tuple[bytes, ...], blocks: int, first: int, flac: bool
) -> str:
    """估计各时间块的相对传输量，不预编码整段，也不保留额外的音频副本。"""
    weights = [0] * blocks
    for track in tracks:
        with wave.open(io.BytesIO(track), "rb") as wav:
            step = wav.getframerate() * BLOCK_SECONDS
            channels = wav.getnchannels()
            for index in range(blocks):
                frames = min(step, wav.getnframes() - index * step)
                if not flac or frames < 256:
                    weights[index] += frames * channels * 2
                    continue
                # 每 256 帧只抽 16 帧。预测残差越小，FLAC 通常能写得越短。
                samples = np.frombuffer(wav.readframes(step), dtype="<i2")
                windows = samples[: frames // 256 * 256 * channels].reshape(
                    -1, 256, channels
                )
                delta = np.diff(windows[:, :16].astype(np.int32), n=2, axis=1)
                if channels == 2:
                    # 左右声道高度相关时，编码器也可以只写一个声道和差值。
                    side = delta[:, :, :1] - delta[:, :, 1:]
                    delta = np.concatenate((delta, side), axis=2)
                residual = np.abs(delta).mean(axis=(0, 1))
                bits = np.log2(1 + 6 * np.sort(residual)[:channels]).sum()
                weights[index] += max(256, round(bits * frames / 8))
    return ",".join(map(str, weights[first:] + weights[:first]))


def score_stream(
    request: Request, stems: part_audio.Stems, first: int, voice: int
) -> StreamingResponse:
    """一次传完当前乐句。先交给浏览器同一时段的各声部，再交付后续时段。"""
    tracks = stems.tracks
    if not 0 <= voice < len(tracks) <= 6:
        raise HTTPException(404, "找不到这个乐句的声部。")
    with wave.open(io.BytesIO(tracks[0]), "rb") as wav:
        frames = wav.getnframes()
        rate = wav.getframerate()
    blocks = math.ceil(frames / (rate * BLOCK_SECONDS))
    if not 0 <= first < blocks <= MAX_BLOCKS:
        raise HTTPException(416, "声部片段已超出选段。")
    flac = request.headers.get("accept") == "audio/flac"

    def packets() -> Iterator[bytes]:
        # 只保留一块编码结果。断开请求后不再编码后续块，也不再额外缓存整套音频。
        with ExitStack() as stack:
            files = [
                stack.enter_context(wave.open(io.BytesIO(t), "rb")) for t in tracks
            ]
            for offset in range(blocks):
                block = (first + offset) % blocks
                for n in range(len(files)):
                    index = (voice + n) % len(files)
                    audio = _block(files[index], block, flac)
                    # 网络字节序：声部序号、时间块序号、独立 FLAC/WAV 文件字节数。
                    yield struct.pack(">BBI", index, block, len(audio)) + audio

    return StreamingResponse(
        packets(),
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "private, no-store",
            "Vary": "Accept",
            "X-Separation": stems.method,
            "X-Voice-Count": str(len(tracks)),
            "X-Frame-Count": str(frames),
            "X-Sample-Rate": str(rate),
            "X-Block-Seconds": str(BLOCK_SECONDS),
            "X-Block-Weights": _block_weights(tracks, blocks, first, flac),
            "X-Voice-Codec": "flac" if flac else "wav",
        },
    )


@contextmanager
def warm_parts(db: Database, render: Callable[[str, str, int], tuple[bytes, str]]):
    """仅显式启用的服务预热近期已存分谱。串行复用同一缓存，绝不自动提交听评。"""
    n = os.getenv("SONG_EVAL_WARM_PARTS", "0").strip()
    if not re.fullmatch("[1-6]", n) or not part_audio.local_enabled():
        yield
        return
    stopping = threading.Event()
    with db.transaction() as conn:
        items = conn.execute(
            """SELECT project_id, id FROM astra_jobs
               WHERE mode='parts' AND state='succeeded'
               ORDER BY created_at DESC, rowid DESC LIMIT ?""",
            (int(n),),
        ).fetchall()

    def prime():
        # 先让健康检查、首屏请求和外部试听获得执行机会。
        for project, job in items:
            if stopping.wait(1):
                break
            try:
                # 第一个声部会同时生成该选段其余声部。每次都重新检查文件和谱面。
                render(project, job, 0)
            except Exception as error:
                logging.getLogger(__name__).warning(
                    "跳过暂不可用的已存分谱预热 (%s)", type(error).__name__
                )

    thread = threading.Thread(target=prime, name="warm-parts", daemon=True)
    thread.start()
    try:
        yield
    finally:
        stopping.set()
        thread.join(timeout=2)
