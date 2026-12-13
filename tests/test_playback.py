"""远程试听传输、缓存和预热的回归测试。"""

from __future__ import annotations

import io
import sqlite3
import struct
import threading
from contextlib import nullcontext
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from songeval import playback


def test_audio_tail_ranges_are_bounded_and_reassemble_exactly(tmp_path):
    song = tmp_path / "demo.mp3"
    raw = bytes(range(256)) * 3200
    song.write_bytes(raw)
    app = FastAPI()
    app.state.remote_playback = True

    @app.get("/a")
    def recording() -> playback.AuditionFile:
        return playback.AuditionFile(song)

    h = {"sec-fetch-dest": "audio", "range": "bytes=0-"}
    with TestClient(app) as client:
        parts = bytearray()
        while len(parts) < len(raw):
            offset = len(parts)
            r = client.get("/a", headers={**h, "range": f"bytes={offset}-"})
            assert r.status_code == 206
            assert 0 < len(r.content) <= (256 if offset else 128) * 1024
            parts.extend(r.content)
            assert (
                r.headers["content-range"]
                == f"bytes {offset}-{len(parts) - 1}/{len(raw)}"
            )
        assert parts == raw
        assert client.get("/a", headers={**h, "range": "bytes=0-1"}).content == raw[:2]
        explicit = client.get("/a", headers={**h, "range": "bytes=5-600000"})
        assert explicit.content == raw[5:600001]
        assert (
            client.get("/a", headers={**h, "range": "bytes=-17"}).content == raw[-17:]
        )
        assert (
            client.get("/a", headers={**h, "range": "bytes=990000-"}).status_code == 416
        )
        expired = client.get("/a", headers={**h, "if-range": '"old"'})
        assert expired.status_code == 200 and expired.content == raw
        assert client.get("/a", headers={"range": "bytes=0-"}).content == raw
        assert client.get("/a", headers={"sec-fetch-dest": "audio"}).content == raw
        app.state.remote_playback = False
        assert client.get("/a", headers=h).content == raw


@pytest.mark.parametrize("accept", ["audio/flac", "audio/wav", "*/*"])
@pytest.mark.parametrize("channels", [1, 2])
def test_voice_blocks_preserve_samples_and_headers(accept, channels):
    rate = playback.part_audio.RATE
    samples = np.random.default_rng(19).integers(
        -32768,
        32768,
        size=(rate * 2 * playback.BLOCK_SECONDS + 357, channels),
        dtype=np.int16,
    )
    stream = io.BytesIO()
    sf.write(stream, samples, rate, format="WAV", subtype="PCM_16")
    raw = stream.getvalue()
    request = Request({"type": "http", "headers": [(b"accept", accept.encode())]})
    assert playback.voice_response(request, raw, "score", None).body == raw
    chunks = []
    for i in range(3):
        r = playback.voice_response(request, raw, "score", i)
        assert r.headers["x-separation"] == "score"
        assert r.headers["vary"] == "Accept"
        assert r.headers["cache-control"] == "private, no-store"
        assert r.headers["content-type"] == (
            "audio/flac" if accept == "audio/flac" else "audio/wav"
        )
        decoded, hz = sf.read(io.BytesIO(r.body), dtype="int16", always_2d=True)
        assert hz == rate
        chunks.append(decoded)
    np.testing.assert_array_equal(np.concatenate(chunks), samples)
    with pytest.raises(HTTPException) as exc:
        playback.voice_response(request, raw, "score", 3)
    assert exc.value.status_code == 416


@pytest.mark.parametrize("codec", ["flac", "wav"])
@pytest.mark.parametrize(
    ("voices", "channels", "tail"), [(1, 1, 1), (3, 2, 357), (6, 2, 0)]
)
def test_score_stream_is_time_ordered_lossless_and_complete(
    codec, voices, channels, tail
):
    rate = playback.part_audio.RATE
    step = playback.BLOCK_SECONDS * rate
    frames = step * 2 + tail
    source = np.random.default_rng(11).integers(
        -30000, 30000, size=(voices, frames, channels), dtype=np.int16
    )
    tracks = []
    for samples in source:
        out = io.BytesIO()
        sf.write(out, samples, rate, format="WAV", subtype="PCM_16")
        tracks.append(out.getvalue())
    stems = playback.part_audio.Stems(tuple(tracks), "demucs")
    app = FastAPI()

    @app.get("/buffer")
    def serve(request: Request, first: int, voice: int):
        return playback.score_stream(request, stems, first, voice)

    with TestClient(app) as client:
        response = client.get(
            f"/buffer?first=1&voice={voices - 1}", headers={"Accept": "audio/" + codec}
        )
        assert response.status_code == 200
        assert response.headers["cache-control"] == "private, no-store"
        assert response.headers["vary"] == "Accept"
        assert response.headers["content-type"] == "application/octet-stream"
        assert response.headers["x-separation"] == "demucs"
        assert response.headers["x-voice-codec"] == codec
        assert int(response.headers["x-frame-count"]) == frames
        assert int(response.headers["x-sample-rate"]) == rate
        assert int(response.headers["x-voice-count"]) == voices
        assert int(response.headers["x-block-seconds"]) == playback.BLOCK_SECONDS
        stream = io.BytesIO(response.content)
        blocks = (frames + step - 1) // step
        weights = [int(n) for n in response.headers["x-block-weights"].split(",")]
        assert len(weights) == blocks and min(weights) > 0
        if codec == "wav":
            sizes = [step, tail, step] if tail else [step, step]
            assert weights == [size * voices * channels * 2 for size in sizes]
        elif tail:
            assert weights[1] < min(weights[0], weights[2])
        for n in range(blocks * voices):
            index, block, length = struct.unpack(">BBI", stream.read(6))
            assert index == (voices - 1 + n) % voices
            assert block == (1 + n // voices) % blocks
            payload = stream.read(length)
            assert len(payload) == length <= 512 * 1024
            assert payload.startswith(b"fLaC" if codec == "flac" else b"RIFF")
            decoded, hz = sf.read(io.BytesIO(payload), dtype="int16", always_2d=True)
            assert hz == rate
            np.testing.assert_array_equal(
                decoded, source[index, block * step : (block + 1) * step]
            )
        assert stream.read() == b""
        assert client.get(f"/buffer?first={blocks}&voice=0").status_code == 416
        assert client.get(f"/buffer?first=0&voice={voices}").status_code == 404


def test_flac_weights_follow_transmission_order_and_signal_complexity():
    rate = playback.part_audio.RATE
    step = playback.BLOCK_SECONDS * rate
    audio = np.zeros((step * 2, 2), dtype=np.int16)
    audio[step:] = np.random.default_rng(3).integers(-2000, 2000, (step, 2))
    out = io.BytesIO()
    sf.write(out, audio, rate, format="WAV", subtype="PCM_16")
    track = out.getvalue()
    quiet, loud = map(int, playback._block_weights((track,), 2, 0, True).split(","))
    assert 0 < quiet < loud
    assert (
        playback._block_weights((track, track), 2, 1, True) == f"{2 * loud},{2 * quiet}"
    )


@pytest.mark.parametrize("n", ["0", "-1", "7", "all"])
def test_bad_warm_limits_do_not_access_jobs(monkeypatch, n):
    monkeypatch.setenv("SONG_EVAL_WARM_PARTS", n)
    monkeypatch.setattr(playback.part_audio, "local_enabled", lambda: True)
    with playback.warm_parts(None, None):
        pass


def test_warm_is_bounded_sequential_and_skips_missing_recordings(monkeypatch):
    monkeypatch.setenv("SONG_EVAL_WARM_PARTS", "2")
    monkeypatch.setattr(playback.part_audio, "local_enabled", lambda: True)
    done = threading.Event()
    calls = []

    def render(project, job, i):
        calls.append((project, job, i))
        if job == "missing":
            raise OSError()
        done.set()
        return b"", "demucs"

    conn = sqlite3.connect(":memory:")
    try:
        conn.executescript("""
        CREATE TABLE astra_jobs(project_id,id,mode,state,created_at);
        INSERT INTO astra_jobs VALUES
          ('p','old','parts','succeeded',1),
          ('p','new','parts','succeeded',2),
          ('p','failed','parts','failed',3),
          ('p','missing','parts','succeeded',4),
          ('p','review','review','succeeded',5);
        """)
        db = SimpleNamespace(transaction=lambda: nullcontext(conn))
        with playback.warm_parts(db, render):
            assert done.wait(timeout=5)
        assert calls == [("p", "missing", 0), ("p", "new", 0)]
    finally:
        conn.close()


def test_blind_flac_is_lossless_versioned_and_has_browser_ranges(tmp_path):
    path = tmp_path / "clip.wav"
    data = np.random.default_rng(8).integers(-30000, 30000, (96000, 2), dtype=np.int16)
    sf.write(path, data, 48000, subtype="PCM_16")
    encoded = playback.blind_flac(path)
    assert (
        encoded and encoded.startswith(b"fLaC") and playback.blind_flac(path) is encoded
    )
    decoded, rate = sf.read(io.BytesIO(encoded), dtype="int16")
    assert rate == 48000
    np.testing.assert_array_equal(data, decoded)
    app = FastAPI()

    @app.api_route("/sample", methods=["HEAD", "GET"])
    def sample(request: Request):
        return playback.media_bytes(
            request, encoded, "audio/flac", "no-store", limit=131072
        )

    with TestClient(app) as client:
        raw = bytearray()
        assert int(client.head("/sample").headers["content-length"]) == len(encoded)
        while len(raw) < len(encoded):
            r = client.get(
                "/sample",
                headers={"Sec-Fetch-Dest": "audio", "Range": f"bytes={len(raw)}-"},
            )
            assert r.status_code == 206
            assert 0 < len(r.content) <= 131072
            assert r.headers["cache-control"] == "no-store"
            raw.extend(r.content)
        assert raw == encoded
        assert client.get("/sample", headers={"Range": "bytes=0-1"}).content == b"fL"
        assert (
            client.get("/sample", headers={"Range": "bytes=-12"}).content
            == encoded[-12:]
        )
        assert (
            client.get(
                "/sample", headers={"Range": "bytes=3-7", "If-Range": "old"}
            ).content
            == encoded
        )
        assert (
            client.get("/sample", headers={"Range": f"bytes={len(raw)}-"}).status_code
            == 416
        )

    sf.write(path, data[:500], 48000, subtype="PCM_16")
    assert playback.blind_flac(path) != encoded
    sf.write(path, data, 48000, subtype="PCM_24")
    assert playback.blind_flac(path) is None
