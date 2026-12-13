"""在独立临时库中验证混音导入、选段分谱、缓存和 WAV 回听，不接触正式项目。"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import io
import tempfile
import time
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf

from songeval import __version__, part_audio
from songeval.api import create_app


def recording(seconds: int) -> bytes:
    rate = 44100
    t = np.arange(rate * (seconds + 1), dtype="d") / rate
    bass = 0.14 * np.sin(2 * np.pi * 110 * t)
    voice = 0.08 * np.sin(2 * np.pi * 349 * t + 0.7 * np.sin(28 * t))
    chord = sum(np.sin(2 * np.pi * f * t) for f in (164.81, 261.63, 329.63))
    chord *= 0.05 * np.exp(-2.8 * (t % 0.54))
    beat = np.random.default_rng(2026).standard_normal(len(t))
    beat *= 0.13 * np.exp(-40 * (t % 0.28))
    stereo = np.column_stack(
        (bass + voice + chord + 0.45 * beat, bass + voice + 0.3 * chord + beat)
    )
    stream = io.BytesIO()
    sf.write(stream, stereo, rate, format="WAV", subtype="PCM_16")
    return stream.getvalue()


async def check(client: httpx.AsyncClient, seconds: int) -> None:
    source = recording(seconds)
    upload = await client.post(
        "/intakes/upload",
        data={"project_id": "smoke", "title": "Synthetic mix"},
        files={"files": ("mix.wav", source, "audio/wav")},
    )
    upload.raise_for_status()
    path = "/intake-jobs/" + upload.json()["id"]
    async with asyncio.timeout(90):
        while True:
            job = (await client.get(path)).raise_for_status().json()
            if job["status"] == "succeeded":
                break
            if job["status"] in {"failed", "canceled", "interrupted"}:
                raise RuntimeError("合成样本导入失败")
            await asyncio.sleep(0.1)
    project = job["result"]["project_url"]
    page = (await client.get(project)).raise_for_status()
    assert 'name="local-parts"' in page.text
    context = (await client.get(project + "/workspace-context?compact=true")).json()
    audio = context["candidates"][0]["audio_url"]
    assert audio.startswith(project + "/artifacts/") and audio.endswith("/audio")
    endpoint = audio.removesuffix("/audio") + "/local-parts"
    span = {"start_s": 0.5, "end_s": seconds + 0.5}
    start = time.perf_counter()
    result = (await client.post(endpoint, json=span)).raise_for_status().json()
    elapsed = time.perf_counter() - start
    assert result["method"] == "demucs" and len(result["parts"]) >= 2
    start = time.perf_counter()
    again = (await client.post(endpoint, json=span)).raise_for_status().json()
    repeat = time.perf_counter() - start
    assert result == again
    hashes = set()
    for i, part in enumerate(result["parts"]):
        wav = await client.get(f"{endpoint}/{result['id']}/{i}.wav")
        wav.raise_for_status()
        assert wav.headers["X-Separation"] == "demucs"
        assert "no-store" in wav.headers["Cache-Control"]
        samples, rate = sf.read(io.BytesIO(wav.content), dtype="float32")
        assert samples.shape == (seconds * rate, 2)
        assert np.isfinite(samples).all() and np.any(samples)
        assert part["name"] and part["notes"]
        hashes.add(hashlib.sha256(wav.content).digest())
    assert len(hashes) == len(result["parts"])
    assert (await client.get(audio)).raise_for_status().content == source
    print(
        f"v{__version__}  Demucs  {seconds}s  {len(hashes)} WAV  "
        f"首次 {elapsed:.3f}s  重复 {repeat * 1000:.1f}ms"
    )


async def main(seconds: int) -> None:
    if not __debug__:
        raise RuntimeError("验收需要启用 Python 断言")
    if not part_audio.local_enabled():
        raise RuntimeError("请先配置 SONG_EVAL_DEMUCS_MODEL 和 separation 依赖")
    origin = "https://music.example.ts.net:8444"
    with tempfile.TemporaryDirectory(prefix="song-eval-onnx-") as root:
        db = Path(root) / "probe.sqlite"
        app = create_app(db, media_dir=db.parent / "media", tailscale_origin=origin)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=origin,
                headers={"Origin": origin, "Sec-Fetch-Site": "same-origin"},
                trust_env=False,
            ) as client,
        ):
            await check(client, seconds)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, choices=range(1, 31), default=7)
    asyncio.run(main(parser.parse_args().seconds))
