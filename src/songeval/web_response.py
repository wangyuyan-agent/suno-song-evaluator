"""仅静态界面文件允许版本化缓存。私有项目响应只压缩，不写入浏览器缓存。"""

from __future__ import annotations

import gzip
import hashlib
from dataclasses import dataclass
from functools import lru_cache

from fastapi import Request
from fastapi.responses import HTMLResponse, JSONResponse, Response

from .media_cache import FileVersion


def _gzip_ok(request: Request) -> bool:
    accepts_all = False
    for item in request.headers.get("accept-encoding", "").lower().split(","):
        encoding, *params = item.strip().split(";")
        if encoding.strip() not in ("gzip", "*"):
            continue
        try:
            allowed = all(
                0 < float(p.partition("=")[2]) <= 1
                for p in params
                if p.partition("=")[0].strip() == "q"
            )
        except ValueError:
            allowed = False
        if encoding.strip() == "gzip":
            return allowed
        accepts_all = allowed
    return accepts_all


def _private(request: Request, response: Response) -> Response:
    headers = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
    if len(response.body) < 1024 or not _gzip_ok(request):
        response.headers.update(headers)
        return response
    headers["Content-Encoding"] = "gzip"
    return Response(
        gzip.compress(response.body, compresslevel=5, mtime=0),
        headers=headers,
        media_type=response.media_type,
    )


def private_json(request: Request, data: dict | list[dict]) -> Response:
    return _private(request, JSONResponse(data))


def private_html(request: Request, markup: str) -> Response:
    return _private(request, HTMLResponse(markup))


@dataclass(frozen=True, slots=True)
class Asset:
    raw: bytes
    version: str

    def response(self, request: Request, media_type: str) -> Response:
        packed = _gzip_ok(request)
        tag = '"' + self.version + ("-gzip" if packed else "") + '"'
        versioned = request.query_params.get("v") == self.version
        headers = {
            "Vary": "Accept-Encoding",
            "Cache-Control": "private, max-age=31536000, immutable"
            if versioned
            else "no-cache",
            "ETag": tag,
        }
        tags = request.headers.get("if-none-match", "").split(",")
        if any(t.strip().removeprefix("W/") in {tag, "*"} for t in tags):
            return Response(status_code=304, headers=headers)
        if packed:
            headers["Content-Encoding"] = "gzip"
        return Response(
            _pack(self.raw) if packed else self.raw,
            headers=headers,
            media_type=media_type,
        )


@lru_cache(maxsize=32)
def _pack(data: bytes) -> bytes:
    return gzip.compress(data, compresslevel=6, mtime=0)


@lru_cache(maxsize=32)
def asset(version: FileVersion) -> Asset:
    raw = version.path.read_bytes()
    return Asset(raw, hashlib.sha256(raw).hexdigest()[:20])
