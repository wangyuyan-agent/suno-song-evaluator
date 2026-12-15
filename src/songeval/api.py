from __future__ import annotations

import base64
import binascii
import contextlib
import hashlib
import html
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    JSONResponse,
    PlainTextResponse,
    Response,
)
from pydantic import BaseModel, Field, field_validator

from . import (
    __version__,
    astra_jobs,
    astra_production,
    note_trace,
    overture,
    part_audio,
    playback,
)
from .analyzer import ProjectAnalyzer
from .astra import AstraError
from .audio import audio_identity
from .db import Database
from .enums import Axis, PreservationIntent
from .importers import (
    SunoClipSnapshot,
    SunoImportError,
    SunoPublicClient,
    hydrate_local_artifacts,
)
from .intake import (
    PROJECT_ID_PATTERN,
    IntakeConflict,
    IntakeJob,
    IntakeJobStore,
    IntakeParent,
    IntakePaths,
    IntakeRequest,
    IntakeService,
    IntakeWorker,
    remove_orphan_upload_staging,
    remove_upload_staging,
)
from .listening import (
    BlindBundle,
    build_blind_session,
    build_listening_review,
    merge_project_reviews,
    prepare_blind_media,
)
from .llm import DeterministicNarrator, OpenAICompatibleNarrator
from .lyrics import confirm_burden_lyric_defect
from .media_cache import FileVersion
from .migration import recommend_suno_workflow
from .models import (
    AxisThreshold,
    ComplianceFloor,
    ListeningResponse,
    ListeningReviewRecord,
    LyricAnalysis,
    PreservationDirective,
    ProjectDecisionPolicy,
    ProjectManifest,
    ProjectRecord,
    ProjectReviewPacket,
    ReleaseArtifact,
    StoredAnalysisReport,
    StoredListeningBundle,
    StoredProjectReview,
    StoredReleaseDecision,
)
from .recommendation import record_user_override
from .reference_workflow import (
    register_local_reference,
    registered_directive_target_id,
)
from .reporting import render_markdown
from .util import expand_path, project_key, slugify
from .waveform import read_waveform
from .web_response import asset, private_html, private_json

logger = logging.getLogger(__name__)

WEB_ROOT = Path(__file__).with_name("web")
WEB_ASSETS = {
    "app.css": "text/css; charset=utf-8",
    "astra.js": "text/javascript; charset=utf-8",
    "astra.css": "text/css; charset=utf-8",
    "studio.js": "text/javascript; charset=utf-8",
    "studio.css": "text/css; charset=utf-8",
    "notation.js": "text/javascript; charset=utf-8",
    "parts.js": "text/javascript; charset=utf-8",
    "mix.js": "text/javascript; charset=utf-8",
    "timeline.js": "text/javascript; charset=utf-8",
    "timeline.css": "text/css; charset=utf-8",
    "frets.js": "text/javascript; charset=utf-8",
    "frets.css": "text/css; charset=utf-8",
    "separation.js": "text/javascript; charset=utf-8",
    "separation.css": "text/css; charset=utf-8",
    "stems.js": "text/javascript; charset=utf-8",
    "notation.css": "text/css; charset=utf-8",
    "app.js": "text/javascript; charset=utf-8",
    "icon.svg": "image/svg+xml",
}


class RequestBodyTooLarge(RuntimeError):
    pass


class RequestBodyLimitMiddleware:
    """Reject oversized request streams before multipart or JSON parsing."""

    def __init__(
        self,
        app,
        *,
        default_limit_bytes: int,
        upload_limit_bytes: int,
    ):
        self.app = app
        self.default_limit_bytes = default_limit_bytes
        self.upload_limit_bytes = upload_limit_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = (
            self.upload_limit_bytes
            if scope.get("path") == "/intakes/upload"
            else self.default_limit_bytes
        )
        headers = {key.lower(): value for key, value in scope.get("headers", ())}
        raw_length = headers.get(b"content-length")
        if raw_length is not None:
            with contextlib.suppress(ValueError):
                if int(raw_length) > limit:
                    response = JSONResponse(
                        status_code=413,
                        content={"detail": "request body exceeds the server limit"},
                    )
                    await response(scope, receive, send)
                    return

        consumed = 0
        exceeded = False
        replacement_sent = False
        response_started = False

        async def limited_receive():
            nonlocal consumed, exceeded
            message = await receive()
            if message["type"] == "http.request":
                consumed += len(message.get("body", b""))
                if consumed > limit:
                    exceeded = True
                    raise RequestBodyTooLarge
            return message

        async def tracked_send(message):
            nonlocal replacement_sent, response_started
            if exceeded and not response_started:
                if not replacement_sent:
                    replacement_sent = True
                    response = JSONResponse(
                        status_code=413,
                        content={"detail": "request body exceeds the server limit"},
                    )
                    await response(scope, receive, send)
                return
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracked_send)
        except RequestBodyTooLarge:
            if response_started or replacement_sent:
                raise
            response = JSONResponse(
                status_code=413,
                content={"detail": "request body exceeds the server limit"},
            )
            await response(scope, receive, send)


class SecurityHeadersMiddleware:
    """Apply browser isolation and no-store defaults in every topology."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def secured_send(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", ()))
                # 仅在发送时隐藏盲听文件的标识，仍允许 FileResponse 处理 If-Range。
                route = getattr(scope.get("route"), "path", "")
                if route.startswith("/listening-media/"):
                    headers = [
                        (k, v)
                        for k, v in headers
                        if k.lower() not in {b"last-modified", b"etag"}
                    ]
                present = {key.lower() for key, _ in headers}
                defaults = {
                    b"cache-control": b"no-store",
                    b"content-security-policy": (
                        b"default-src 'self'; script-src 'self'; "
                        b"style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                        b"media-src 'self' https://*.suno.ai https://*.suno.com; "
                        b"connect-src 'self'; object-src 'none'; base-uri 'none'; "
                        b"frame-ancestors 'none'; form-action 'self'"
                    ),
                    b"permissions-policy": (
                        b"camera=(), microphone=(), geolocation=()"
                    ),
                    b"referrer-policy": b"no-referrer",
                    b"x-content-type-options": b"nosniff",
                    b"x-frame-options": b"DENY",
                }
                headers.extend(
                    (key, value)
                    for key, value in defaults.items()
                    if key not in present
                )
                message["headers"] = headers
            await send(message)

        await self.app(scope, receive, secured_send)


def _basic_credentials(header: str | None) -> tuple[bytes, bytes] | None:
    if header is None:
        return None
    scheme, separator, encoded = header.partition(" ")
    if not separator or scheme.lower() != "basic" or not encoded:
        return None
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return None
    username, separator, password = decoded.partition(b":")
    if not separator:
        return None
    return username, password


def _configured_secret(
    *,
    value_env: str,
    file_env: str,
) -> str | None:
    direct = os.environ.get(value_env)
    secret_path = os.environ.get(file_env)
    if direct and secret_path:
        raise ValueError(f"configure only one of {value_env} or {file_env}")
    if direct:
        return direct
    if not secret_path:
        return None
    try:
        raw = Path(secret_path).expanduser().read_text(encoding="utf-8")
    except OSError as error:
        raise ValueError(f"unable to read the configured {file_env}") from error
    secret = raw.rstrip("\r\n")
    if not secret or "\n" in secret or "\r" in secret:
        raise ValueError(f"{file_env} must contain exactly one non-empty line")
    return secret


def _render_ui_shell(
    request: Request,
    *,
    page: Literal["projects", "workspace", "blind"],
    page_title: str,
    project_id: str | None = None,
    session_id: str | None = None,
    initial_view: Literal["overview", "named", "plan"] | None = None,
    workspace: dict | None = None,
    listening: dict | None = None,
) -> Response:
    bootstrap = {
        "page": page,
        "project_id": project_id,
        "session_id": session_id,
        "initial_view": initial_view,
        "playback_block_s": playback.BLOCK_SECONDS
        if request.app.state.remote_playback
        else 0,
    }
    if page == "projects":
        bootstrap["overture"] = overture.SCORE
    elif page == "workspace" and workspace is not None:
        bootstrap["workspace"] = workspace
    elif page == "blind" and listening is not None:
        bootstrap["listening"] = listening
    # 项目名和歌词可能含有 HTML 注释、标签或模板占位符。
    serialized = json.dumps(
        bootstrap,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    ).replace("<", "\\u003c")
    template = asset(FileVersion.read(WEB_ROOT / "index.html")).raw.decode("utf-8")
    # 首页仅需小序，盲听不需要具名乐谱、听评或制作工具。
    omitted = set()
    if page != "workspace":
        omitted.update(("astra.css", "astra.js", "parts.js", "mix.js", "studio.js"))
        omitted.update(("timeline.js", "timeline.css", "frets.js", "frets.css"))
    if page != "workspace" or not part_audio.local_enabled():
        omitted.update(("separation.js", "separation.css"))
    if page == "blind":
        omitted.update(("notation.css", "notation.js"))

    def versioned(match: re.Match) -> str:
        name = match[1]
        if name in omitted:
            return ""
        if name not in WEB_ASSETS:
            raise ValueError("unknown interface asset")
        version = asset(FileVersion.read(WEB_ROOT / name)).version
        return match[0].replace(f'/ui/{name}"', f'/ui/{name}?v={version}"')

    template = re.sub(
        r'^.*"/ui/([a-z]+\.[a-z]+)".*$', versioned, template, flags=re.MULTILINE
    )
    slots = {"__PAGE_TITLE__": html.escape(page_title), "__BOOTSTRAP__": serialized}
    markup = re.sub(r"__PAGE_TITLE__|__BOOTSTRAP__", lambda m: slots[m[0]], template)
    return private_html(request, markup)


class SeparationWindow(BaseModel, extra="forbid"):
    start_s: float = Field(ge=0, strict=True, allow_inf_nan=False)
    end_s: float = Field(gt=0, strict=True, allow_inf_nan=False)


class SunoFetchRequest(BaseModel):
    url: str


class SunoIntakeRequest(BaseModel):
    project_id: str = Field(pattern=PROJECT_ID_PATTERN)
    title: str = Field(min_length=1, max_length=160)
    url: str = Field(min_length=1, max_length=2048)
    selected_clip_ids: tuple[str, ...] = ()
    lyrics: str | None = Field(default=None, max_length=100_000)
    style: str | None = Field(default=None, max_length=10_000)
    exclude: str | None = Field(default=None, max_length=10_000)
    parents: tuple[IntakeParent, ...] = ()
    analyze_now: bool = True

    @field_validator("project_id", "title", mode="before")
    @classmethod
    def strip_required_text(cls, value):
        return value.strip() if isinstance(value, str) else value


class SunoSnapshotIntakeRequest(BaseModel):
    project_id: str = Field(pattern=PROJECT_ID_PATTERN)
    title: str = Field(min_length=1, max_length=160)
    snapshots: tuple[SunoClipSnapshot, ...] = Field(min_length=1, max_length=50)
    selected_clip_ids: tuple[str, ...] = ()
    lyrics: str | None = Field(default=None, max_length=100_000)
    style: str | None = Field(default=None, max_length=10_000)
    exclude: str | None = Field(default=None, max_length=10_000)
    parents: tuple[IntakeParent, ...] = ()
    analyze_now: bool = True

    @field_validator("project_id", "title", mode="before")
    @classmethod
    def strip_required_text(cls, value):
        return value.strip() if isinstance(value, str) else value


class AnalyzeRequest(BaseModel):
    review: ProjectReviewPacket | None = None


class BlindSessionRequest(BaseModel):
    run_id: str
    include_probes: bool = True
    max_hotspots_per_pair: int = Field(default=2, ge=1, le=8)


class ListeningSubmissionRequest(BaseModel):
    responses: tuple[ListeningResponse, ...]


class PolicyDeclarationRequest(BaseModel):
    confirm: bool
    max_na_ratio: float = 0.25
    abstention_strategy: str = (
        "abstain on critical unknown, invalid blind evidence, or unresolved tie"
    )
    require_preservation: bool = True


class ReferenceRegistrationRequest(BaseModel):
    target_artifact_id: str
    reference_path: str
    intent: PreservationIntent = PreservationIntent.STRUCTURAL_GESTURE
    start_s: float = 0.0
    end_s: float | None = None


class SunoPlanRequest(BaseModel):
    directive_id: str
    target_artifact_id: str
    prompt: str
    lyrics_excerpt: str | None = None
    subscription_tier: Literal["pro", "premier", "unknown"] = "pro"
    studio_available: bool = False


class NarrativeRequest(BaseModel):
    run_id: str
    provider: Literal["deterministic", "openai-compatible"] = "deterministic"
    language: str = "zh-CN"
    base_url: str | None = None
    model: str | None = None


class LyricDefectConfirmationRequest(BaseModel):
    artifact_id: str
    line_index: int = Field(ge=0)
    description: str = Field(min_length=3, max_length=500)
    confirm: bool
    analysis_id: str | None = None

    @field_validator("description", mode="before")
    @classmethod
    def normalize_description(cls, value):
        if isinstance(value, str):
            return " ".join(value.split())
        return value


class ReleaseDecisionRequest(BaseModel):
    artifact_id: str
    confirm: bool
    reason: str | None = Field(default=None, max_length=1000)
    run_id: str | None = None


def validate_tailscale_origin(value: str) -> str:
    parsed = urlparse(value)
    try:
        port = parsed.port
    except ValueError as error:
        raise ValueError("tailscale origin has an invalid port") from error
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or not parsed.hostname.endswith(".ts.net")
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.params
        or parsed.query
        or parsed.fragment
        or any(character.isspace() or character in "\\%" for character in value)
        or value != f"https://{parsed.hostname}" + (f":{port}" if port else "")
    ):
        raise ValueError("tailscale origin must be an exact HTTPS .ts.net origin")
    return value


def create_app(
    db_path: str | Path,
    *,
    media_dir: str | Path | None = None,
    intake_media_dir: str | Path | None = None,
    upload_dir: str | Path | None = None,
    report_dir: str | Path | None = None,
    library_roots: tuple[str | Path, ...] = (),
    extra_allowed_hosts: tuple[str, ...] = (),
    auth_username: str | None = None,
    auth_password: str | None = None,
    tailscale_origin: str | None = None,
    max_upload_files: int = 24,
    max_upload_file_bytes: int = 512 * 1024 * 1024,
    max_upload_total_bytes: int = 2 * 1024 * 1024 * 1024,
    max_upload_pending_bytes: int = 4 * 1024 * 1024 * 1024,
    max_audio_duration_s: float = 1800.0,
) -> FastAPI:
    if tailscale_origin is not None:
        tailscale_origin = validate_tailscale_origin(tailscale_origin)
        tailnet_hostname = urlparse(tailscale_origin).hostname
        if auth_username is not None or auth_password is not None:
            raise ValueError("tailscale mode cannot be combined with Basic Auth")
        if extra_allowed_hosts and extra_allowed_hosts != (tailnet_hostname,):
            raise ValueError("tailscale mode accepts only its exact hostname")
        extra_allowed_hosts = (tailnet_hostname,)
    if (auth_username is None) != (auth_password is None):
        raise ValueError("auth_username and auth_password must be configured together")
    if auth_username is not None:
        if (
            not auth_username
            or ":" in auth_username
            or "\n" in auth_username
            or "\r" in auth_username
        ):
            raise ValueError("auth_username must be non-empty and cannot contain ':'")
        if not auth_password or "\n" in auth_password or "\r" in auth_password:
            raise ValueError("auth_password must be a non-empty single line")
    for allowed_host in extra_allowed_hosts:
        if (
            not allowed_host
            or "*" in allowed_host
            or "://" in allowed_host
            or "/" in allowed_host
            or any(character.isspace() for character in allowed_host)
        ):
            raise ValueError(
                "extra_allowed_hosts must contain exact hostnames or IP addresses"
            )
    database = Database(db_path)
    resolved_db_path = Path(db_path).expanduser().resolve()
    media_root = (
        Path(media_dir or tempfile.mkdtemp(prefix="song-eval-media-"))
        .expanduser()
        .resolve()
    )
    media_root.mkdir(parents=True, exist_ok=True)
    intake_media_root = (
        Path(intake_media_dir or resolved_db_path.parent / "song-eval-media")
        .expanduser()
        .resolve()
    )
    upload_root = (
        Path(upload_dir or resolved_db_path.parent / "song-eval-uploads")
        .expanduser()
        .resolve()
    )
    report_root = (
        Path(report_dir or resolved_db_path.parent / "song-eval-reports")
        .expanduser()
        .resolve()
    )
    for root in (intake_media_root, upload_root, report_root):
        root.mkdir(parents=True, exist_ok=True)
    if (
        min(
            max_upload_files,
            max_upload_file_bytes,
            max_upload_total_bytes,
            max_upload_pending_bytes,
        )
        <= 0
        or max_audio_duration_s <= 0
    ):
        raise ValueError("upload limits must be positive")
    if max_upload_file_bytes > max_upload_total_bytes:
        raise ValueError("per-file upload limit cannot exceed total upload limit")
    if max_upload_total_bytes > max_upload_pending_bytes:
        raise ValueError(
            "total upload limit cannot exceed the pending upload storage limit"
        )
    trusted_media_roots = (
        media_root,
        intake_media_root,
        *(Path(root).expanduser().resolve() for root in library_roots),
    )
    studio = astra_jobs.Studio(database, trusted_media_roots)
    intake_store = IntakeJobStore(resolved_db_path)
    intake_service = IntakeService(
        resolved_db_path,
        IntakePaths(
            media_root=intake_media_root,
            report_root=report_root,
            upload_root=upload_root,
        ),
        max_suno_clips=max_upload_files,
        max_audio_file_bytes=max_upload_file_bytes,
        max_audio_duration_s=max_audio_duration_s,
    )
    intake_worker = IntakeWorker(
        intake_store,
        intake_service,
        cleanup_upload=lambda job: remove_upload_staging(job, upload_root),
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        try:
            remove_orphan_upload_staging(intake_store, upload_root)
        except OSError:
            logger.exception("unable to remove orphan upload staging at startup")
        studio.recover()
        intake_worker.start()
        try:
            with playback.warm_parts(database, saved_track):
                yield
        finally:
            studio.stop()
            intake_worker.stop()
            database.close()

    app = FastAPI(
        title="Suno Song Evaluator",
        version=__version__,
        lifespan=lifespan,
    )
    # 远程入口默认启用。回环访问沿用原来的按需加载，亦可在受控的慢网测试里开启。
    app.state.remote_playback = (
        os.getenv("SONG_EVAL_PREBUFFER", "1" if tailscale_origin else "0") == "1"
    )
    app.include_router(astra_jobs.router(studio))

    @app.exception_handler(AstraError)
    async def studio_error(_: Request, exc: AstraError):
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    app.add_middleware(
        RequestBodyLimitMiddleware,
        default_limit_bytes=8 * 1024 * 1024,
        upload_limit_bytes=(max_upload_total_bytes + max_upload_files * 1024 * 1024),
    )
    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=[
            "127.0.0.1",
            "localhost",
            "[::1]",
            *extra_allowed_hosts,
        ],
    )

    @app.middleware("http")
    async def prevent_cross_site_writes(request: Request, call_next):
        if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
            if request.headers.get("Sec-Fetch-Site", "").lower() == "cross-site":
                return JSONResponse(
                    status_code=403,
                    content={"detail": "cross-site state-changing request rejected"},
                )
            origin = request.headers.get("Origin")
            if origin is not None:
                parsed = urlparse(origin)
                request_host = request.headers.get("Host", "").lower()
                if (
                    parsed.scheme not in {"http", "https"}
                    or not parsed.netloc
                    or parsed.netloc.lower() != request_host
                ):
                    return JSONResponse(
                        status_code=403,
                        content={"detail": "request origin does not match this server"},
                    )
        return await call_next(request)

    if tailscale_origin is not None:
        tailnet_authority = urlparse(tailscale_origin).netloc

        @app.middleware("http")
        async def require_tailnet_request(request: Request, call_next):
            # 外部认证由 Serve 与 tailnet policy 承担；部署必须只发布宿主回环端口。
            # 不用 Forwarded/X-Forwarded-Host 等客户端可控头扩展信任范围。
            host = request.headers.get("Host", "")
            local_health = request.url.path == "/health" and (
                host.split(":", 1)[0] in {"127.0.0.1", "localhost"}
                or host == "[::1]"
                or host.startswith("[::1]:")
            )
            if host != tailnet_authority and not local_health:
                return JSONResponse(status_code=400, content={"detail": "invalid host"})
            origin = request.headers.get("Origin")
            if origin is not None and origin != tailscale_origin:
                return JSONResponse(
                    status_code=403, content={"detail": "invalid origin"}
                )
            if request.method not in {"GET", "HEAD", "OPTIONS"} and request.headers.get(
                "Sec-Fetch-Site", ""
            ) not in {"", "none", "same-origin"}:
                return JSONResponse(
                    status_code=403, content={"detail": "cross-site write"}
                )
            return await call_next(request)

    if auth_username is not None and auth_password is not None:
        expected_username = auth_username.encode("utf-8")
        expected_password = auth_password.encode("utf-8")

        @app.middleware("http")
        async def require_basic_auth(request: Request, call_next):
            if request.url.path == "/health":
                return await call_next(request)
            credentials = _basic_credentials(request.headers.get("Authorization"))
            supplied_username, supplied_password = credentials or (b"", b"")
            authenticated = secrets.compare_digest(
                supplied_username,
                expected_username,
            ) and secrets.compare_digest(
                supplied_password,
                expected_password,
            )
            if not authenticated:
                return JSONResponse(
                    status_code=401,
                    content={"detail": "authentication required"},
                    headers={
                        "WWW-Authenticate": (
                            'Basic realm="song-eval", charset="UTF-8"'
                        ),
                        "Cache-Control": "no-store",
                    },
                )
            return await call_next(request)

    app.add_middleware(SecurityHeadersMiddleware)
    app.state.database = database
    app.state.trusted_media_roots = trusted_media_roots
    app.state.auth_enabled = auth_username is not None
    app.state.intake_store = intake_store
    app.state.intake_worker = intake_worker
    app.state.upload_root = upload_root

    allowed_upload_extensions = {
        ".wav",
        ".wave",
        ".mp3",
        ".m4a",
        ".flac",
        ".ogg",
        ".aac",
    }
    upload_staging_lock = threading.Lock()

    def pending_upload_bytes() -> int:
        total = 0
        for path in upload_root.rglob("*"):
            try:
                if path.is_file() and not path.is_symlink():
                    total += path.stat().st_size
            except FileNotFoundError:
                continue
        return total

    def stage_uploads(
        job_id: str,
        uploads: list[UploadFile],
    ) -> tuple[tuple[str, ...], tuple[str, ...]]:
        with upload_staging_lock:
            return stage_uploads_locked(job_id, uploads)

    def stage_uploads_locked(
        job_id: str,
        uploads: list[UploadFile],
    ) -> tuple[tuple[str, ...], tuple[str, ...]]:
        if not uploads:
            raise HTTPException(
                status_code=422,
                detail="select at least one audio file",
            )
        if len(uploads) > max_upload_files:
            raise HTTPException(
                status_code=413,
                detail=f"at most {max_upload_files} audio files are allowed",
            )
        pending_before = pending_upload_bytes()
        if pending_before >= max_upload_pending_bytes:
            raise HTTPException(
                status_code=507,
                detail="pending upload quota is full; delete failed jobs and retry",
            )
        stage_dir = (upload_root / job_id).resolve()
        if stage_dir.parent != upload_root:
            raise HTTPException(status_code=500, detail="invalid staging directory")
        stage_dir.mkdir(mode=0o700)
        paths: list[str] = []
        names: list[str] = []
        digests: set[str] = set()
        total_bytes = 0
        try:
            for index, upload in enumerate(uploads, start=1):
                original = upload.filename or ""
                if (
                    not original
                    or original != Path(original).name
                    or any(ord(character) < 32 for character in original)
                ):
                    raise HTTPException(
                        status_code=422, detail="upload filename is not safe"
                    )
                suffix = Path(original).suffix.lower()
                if suffix not in allowed_upload_extensions:
                    raise HTTPException(
                        status_code=415,
                        detail=f"unsupported audio extension: {suffix or '(none)'}",
                    )
                content_type = (upload.content_type or "").lower()
                if content_type and not (
                    content_type.startswith("audio/")
                    or content_type == "application/octet-stream"
                ):
                    raise HTTPException(
                        status_code=415,
                        detail=f"unsupported upload content type: {content_type}",
                    )
                destination = stage_dir / (f"{index:02d}-{uuid.uuid4().hex}{suffix}")
                digest = hashlib.sha256()
                file_bytes = 0
                with destination.open("xb") as handle:
                    while chunk := upload.file.read(1024 * 1024):
                        file_bytes += len(chunk)
                        total_bytes += len(chunk)
                        if file_bytes > max_upload_file_bytes:
                            raise HTTPException(
                                status_code=413,
                                detail=f"{original} exceeds the per-file size limit",
                            )
                        if total_bytes > max_upload_total_bytes:
                            raise HTTPException(
                                status_code=413,
                                detail="upload exceeds the total size limit",
                            )
                        if pending_before + total_bytes > max_upload_pending_bytes:
                            raise HTTPException(
                                status_code=507,
                                detail="pending upload quota is full",
                            )
                        digest.update(chunk)
                        handle.write(chunk)
                file_digest = digest.hexdigest()
                if file_digest in digests:
                    raise HTTPException(
                        status_code=422,
                        detail=f"duplicate audio content: {original}",
                    )
                digests.add(file_digest)
                try:
                    _, _, duration = audio_identity(destination)
                except (OSError, ValueError) as error:
                    raise HTTPException(
                        status_code=422,
                        detail=f"{original} is not decodable audio",
                    ) from error
                if duration > max_audio_duration_s:
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            f"{original} exceeds the {max_audio_duration_s:g}s "
                            "duration limit"
                        ),
                    )
                paths.append(str(destination))
                names.append(original)
        except Exception:
            shutil.rmtree(stage_dir, ignore_errors=True)
            raise
        finally:
            for upload in uploads:
                with contextlib.suppress(Exception):
                    upload.file.close()
        return tuple(paths), tuple(names)

    def require_intake_job(job_id: str) -> IntakeJob:
        try:
            return intake_store.require(job_id)
        except KeyError as error:
            raise HTTPException(
                status_code=404,
                detail="intake job not found",
            ) from error

    def trusted_local_path(value: str, *, label: str) -> Path:
        path = expand_path(value)
        if not any(path.is_relative_to(root) for root in trusted_media_roots):
            raise ValueError(
                f"{label} must resolve inside media_dir or a configured library root"
            )
        return path

    def validate_manifest_local_paths(manifest: ProjectManifest) -> None:
        for artifact in manifest.artifacts:
            if artifact.local_path:
                trusted_local_path(
                    artifact.local_path,
                    label=f"artifact {artifact.id} local_path",
                )
        for source in manifest.sources:
            if source.local_path:
                trusted_local_path(
                    source.local_path,
                    label=f"source {source.id} local_path",
                )

    def listening_payload(record: StoredListeningBundle) -> dict:
        payload = BlindBundle.from_record(record).public_payload()
        for trial in payload["trials"]:
            for side in ("left", "right"):
                sample_id = trial[side]["sample_id"]
                trial[side]["media_url"] = f"/listening-media/{record.id}/{sample_id}"
        payload["review_url"] = f"/listening/{record.id}"
        payload["response_url"] = f"/listening/{record.id}/responses"
        payload["project_id"] = record.project_id
        payload["project_url"] = f"/projects/{record.project_id}?view=named"
        payload["reason_tags"] = [
            "warmth_fullness",
            "hook_catchiness",
            "vocal_timbre_identity",
            "arrangement_harmony_development",
            "lyric_delivery",
            "ending_completeness",
            "overall_preference",
        ]
        latest_review = database.latest(
            ListeningReviewRecord, record.project_id, session_id=record.id
        )
        has_real_trials = any(
            trial.probe_type == "real" for trial in record.session.trials
        )
        review_failures = (
            list(latest_review.validation.failures) if latest_review is not None else []
        )
        empty_trial_failure = (
            "blind-listening session contains no real comparison trials"
        )
        if (
            latest_review is not None
            and not has_real_trials
            and empty_trial_failure not in review_failures
        ):
            review_failures.append(empty_trial_failure)
        payload["review_status"] = (
            {
                "submitted": True,
                "valid": latest_review.validation.valid and has_real_trials,
                "failures": review_failures,
            }
            if latest_review is not None
            else None
        )
        return payload

    def resolve_artifact_brief(
        artifact: ReleaseArtifact,
        *,
        take_by_id: dict,
        event_by_id: dict,
        brief_by_id: dict,
    ):
        take = take_by_id.get(artifact.take_id)
        if take is None:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"artifact {artifact.id} references missing take {artifact.take_id}"
                ),
            )
        event = event_by_id.get(take.generation_event_id)
        if event is None:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"take {take.id} references missing generation event "
                    f"{take.generation_event_id}"
                ),
            )
        brief = brief_by_id.get(event.brief_id)
        if brief is None:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"generation event {event.id} references missing brief "
                    f"{event.brief_id}"
                ),
            )
        return brief

    def workspace_payload(project_id: str, *, compact: bool = False) -> dict:
        try:
            manifest = database.export_manifest(project_id)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="project not found") from error

        take_by_id = {item.id: item for item in manifest.takes}
        event_by_id = {item.id: item for item in manifest.generation_events}
        brief_by_id = {item.id: item for item in manifest.briefs}
        artifact_by_id = {item.id: item for item in manifest.artifacts}
        latest_report_record = database.latest(StoredAnalysisReport, project_id)
        latest_report = (
            latest_report_record.report if latest_report_record is not None else None
        )
        metrics = (
            {item.artifact_id: item for item in latest_report.audio_metrics}
            if latest_report is not None
            else {}
        )
        assessments = (
            {item.artifact_id: item for item in latest_report.assessments}
            if latest_report is not None
            else {}
        )

        # 界面只统计观察数。原始观察、技术细节和来源仍完整保存在报告里。
        def assessment_payload(artifact_id):
            assessment = assessments.get(artifact_id)
            if assessment is None or not compact:
                return assessment.model_dump(mode="json") if assessment else None

            def summary(axis):
                if axis is None:
                    return None
                return {
                    "axis": axis.axis.value,
                    "status": axis.status.value,
                    "ignored_for_ordering": axis.ignored_for_ordering,
                    "observation_count": len(axis.observations),
                }

            return {
                "evaluations": [summary(e) for e in assessment.evaluations],
                "compliance_vs_target": summary(assessment.compliance_vs_target),
                "compliance_as_generated": summary(assessment.compliance_as_generated),
            }

        latest_review = database.latest(StoredProjectReview, project_id)
        latest_policy = max(manifest.policies, key=lambda p: p.created_at, default=None)
        latest_release_decision = database.latest(StoredReleaseDecision, project_id)
        latest_listening = database.latest(StoredListeningBundle, project_id)
        latest_listening_review = (
            database.latest(
                ListeningReviewRecord, project_id, session_id=latest_listening.id
            )
            if latest_listening
            else None
        )
        latest_listening_has_real_trials = bool(
            latest_listening
            and any(
                trial.probe_type == "real" for trial in latest_listening.session.trials
            )
        )
        latest_lyrics_by_artifact: dict[str, LyricAnalysis] = {}
        for item in sorted(
            database.list(LyricAnalysis, project_id),
            key=lambda value: value.created_at,
        ):
            latest_lyrics_by_artifact[item.artifact_id] = item

        parents_by_child: dict[str, list[str]] = {}
        for edge in manifest.edges:
            parents_by_child.setdefault(edge.child_artifact_id, []).append(
                edge.parent_artifact_id
            )

        candidates = []
        for artifact in manifest.artifacts:
            if artifact.raw_payload.get("analysis_role") in {
                "reference_only",
                "lineage_only",
            }:
                continue
            brief = resolve_artifact_brief(
                artifact,
                take_by_id=take_by_id,
                event_by_id=event_by_id,
                brief_by_id=brief_by_id,
            )
            metric = metrics.get(artifact.id)
            parent_ids = parents_by_child.get(artifact.id, [])
            parent_state = (
                "已记录"
                if parent_ids
                else ("unknown" if artifact.operation.value != "raw" else None)
            )
            candidates.append(
                {
                    "artifact_id": artifact.id,
                    "title": artifact.title or artifact.platform_id or artifact.id,
                    "platform_id": artifact.platform_id,
                    "operation": artifact.operation.value,
                    "audio_url": (
                        f"/projects/{project_id}/artifacts/{artifact.id}/audio"
                    ),
                    "audio_available": bool(
                        artifact.local_path and Path(artifact.local_path).exists()
                    ),
                    "platform_duration_s": artifact.platform_reported_duration_s,
                    "measured_duration_s": (
                        metric.measured_file_duration_s
                        if metric is not None
                        else artifact.measured_file_duration_s
                    ),
                    "acquisition_path": artifact.acquisition_path.value,
                    "brief_id": brief.id,
                    "comparison_source_id": artifact.raw_payload.get(
                        "comparison_source_id"
                    ),
                    "requirements": [
                        requirement.model_dump(mode="json")
                        for requirement in brief.requirements
                    ],
                    "ending": (
                        metric.ending.model_dump(
                            mode="json", include={"classification"} if compact else None
                        )
                        if metric is not None
                        else None
                    ),
                    "assessment": assessment_payload(artifact.id),
                    "parent_state": parent_state,
                    "parent_artifact_ids": parent_ids,
                }
            )

        reference_payloads = []
        for reference in manifest.references:
            source_artifact = artifact_by_id.get(reference.source_artifact_id)
            reference_payloads.append(
                {
                    **reference.model_dump(mode="json"),
                    "duration_s": reference.duration_s,
                    "source_artifact_title": (
                        source_artifact.title if source_artifact is not None else None
                    ),
                }
            )

        unknown_parent_count = sum(
            item["parent_state"] == "unknown" for item in candidates
        )
        return {
            "astra": {
                **astra_jobs.status(),
                **astra_production.catalog(),
                "jobs": studio.list(project_id),
            },
            "project": {
                "id": manifest.project_id,
                "title": manifest.title,
            },
            "briefs": [
                item.model_dump(
                    mode="json",
                    include={"id", "version", "lyrics", "style", "exclude"}
                    if compact
                    else None,
                )
                for item in manifest.briefs
            ],
            "candidates": candidates,
            "latest_report": (
                latest_report.model_dump(
                    mode="json",
                    include={
                        "run": {"id"},
                        "recommendation": True,
                        "comparisons": {
                            "__all__": {"artifact_a_id", "artifact_b_id", "hotspots"}
                        },
                    }
                    if compact
                    else None,
                )
                if latest_report is not None
                else None
            ),
            "latest_review": (
                latest_review.model_dump(
                    mode="json",
                    include={"review_packet": {"artifact_reviews", "target_brief_id"}}
                    if compact
                    else None,
                )
                if latest_review is not None
                else None
            ),
            "policy": (
                latest_policy.model_dump(
                    mode="json", include={"max_na_ratio"} if compact else None
                )
                if latest_policy is not None
                else None
            ),
            "latest_release_decision": (
                latest_release_decision.model_dump(
                    mode="json",
                    include={
                        "recommendation": {"user_final_choice", "user_override_reason"}
                    }
                    if compact
                    else None,
                )
                if latest_release_decision is not None
                else None
            ),
            "latest_listening": (
                {
                    "session_id": latest_listening.id,
                    "run_id": latest_listening.run_id,
                    "review_url": f"/listening/{latest_listening.id}",
                    "valid": bool(
                        latest_listening_review
                        and latest_listening_review.validation.valid
                        and latest_listening_has_real_trials
                    ),
                    "failures": (
                        [
                            *latest_listening_review.validation.failures,
                            *(
                                ()
                                if latest_listening_has_real_trials
                                else (
                                    "blind-listening session contains no real "
                                    "comparison trials",
                                )
                            ),
                        ]
                        if latest_listening_review is not None
                        else []
                    ),
                    "created_at": latest_listening.created_at.isoformat(),
                }
                if latest_listening is not None
                else None
            ),
            "lyric_analyses": [
                item.model_dump(
                    mode="json",
                    include={
                        "locations": {
                            "__all__": {"expected_text", "status", "start_s", "end_s"}
                        }
                    }
                    if compact
                    else None,
                )
                for item in latest_lyrics_by_artifact.values()
            ],
            "references": reference_payloads,
            "directives": [
                {
                    **item.model_dump(mode="json"),
                    "resolved_target_id": registered_directive_target_id(
                        item,
                        manifest.artifacts,
                    ),
                }
                for item in manifest.directives
            ],
            "source_assessments": [
                item.model_dump(
                    mode="json", include={"relationship"} if compact else None
                )
                for item in manifest.source_assessments
            ],
            "lineage": {
                "known_edges": len(manifest.edges),
                "unknown_parent_count": unknown_parent_count,
            },
        }

    def redact_local_paths(value):
        explicit_path_fields = {
            "local_path",
            "media_path",
            "source_path",
            "reference_path",
            "media_files",
            "output_path",
        }
        semantic_path_fields = {"acquisition_path"}

        def is_path_field(key: str) -> bool:
            normalized = key.lower()
            if normalized in semantic_path_fields:
                return False
            return (
                normalized in explicit_path_fields
                or normalized in {"path", "paths"}
                or normalized.endswith(("_path", "_paths", "_path_map"))
            )

        if isinstance(value, dict):
            return {
                key: (
                    "<local-path-redacted>"
                    if is_path_field(key) and item is not None
                    else redact_local_paths(item)
                )
                for key, item in value.items()
            }
        if isinstance(value, list):
            return [redact_local_paths(item) for item in value]
        return value

    @app.get("/health")
    def health() -> dict:
        return {"status": "ok", "version": __version__}

    @app.get("/", response_class=HTMLResponse)
    def project_index_page(request: Request) -> Response:
        return _render_ui_shell(
            request,
            page="projects",
            page_title="歌曲评估 · 本地项目",
        )

    @app.api_route("/ui/overture.wav", methods=["GET", "HEAD"])
    def overture_audio(request: Request) -> Response:
        return playback.media_bytes(
            request, overture.render(), "audio/wav", "private, no-cache"
        )

    @app.get("/ui/{asset_name}")
    def web_asset(asset_name: str, request: Request) -> Response:
        media_type = WEB_ASSETS.get(asset_name)
        asset_path = WEB_ROOT / asset_name
        if media_type is None or not asset_path.is_file():
            raise HTTPException(status_code=404, detail="UI asset not found")
        return asset(FileVersion.read(asset_path)).response(request, media_type)

    @app.get("/projects")
    def projects() -> list[dict]:
        return [item.model_dump(mode="json") for item in database.list_projects()]

    @app.post("/intakes/suno/preview")
    def preview_suno_intake(request: SunoFetchRequest) -> dict:
        try:
            with SunoPublicClient() as client:
                clips = client.fetch(request.url)
        except (SunoImportError, httpx.HTTPError, OSError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if len(clips) > 50:
            raise HTTPException(
                status_code=422,
                detail="Suno intake preview is limited to 50 clips",
            )
        return {
            "source_url": request.url,
            "clips": [clip.model_dump(mode="json") for clip in clips],
            "count": len(clips),
            "max_selectable": max_upload_files,
            "generation_or_publication_performed": False,
        }

    @app.post("/intakes/suno", status_code=202)
    def create_suno_intake(request: SunoIntakeRequest) -> dict:
        if database.get(ProjectRecord, request.project_id) is not None:
            raise HTTPException(status_code=409, detail="project already exists")
        if len(request.selected_clip_ids) > max_upload_files:
            raise HTTPException(
                status_code=422,
                detail=f"select at most {max_upload_files} clips",
            )
        if len(request.parents) > max_upload_files:
            raise HTTPException(
                status_code=422,
                detail=f"declare at most {max_upload_files} parents",
            )
        if len(set(request.selected_clip_ids)) != len(request.selected_clip_ids):
            raise HTTPException(status_code=422, detail="selected clip IDs repeat")
        try:
            intake_request = IntakeRequest(
                project_id=request.project_id,
                title=request.title,
                kind="suno",
                suno_url=request.url,
                selected_clip_ids=request.selected_clip_ids,
                lyrics=request.lyrics,
                style=request.style,
                exclude=request.exclude,
                parents=request.parents,
                analyze_now=request.analyze_now,
                allow_local_parent_paths=False,
            )
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        try:
            job = intake_store.create(intake_request)
        except IntakeConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        intake_worker.notify()
        return job.public_payload()

    @app.post("/intakes/suno/snapshot", status_code=202)
    def create_suno_snapshot_intake(request: SunoSnapshotIntakeRequest) -> dict:
        if database.get(ProjectRecord, request.project_id) is not None:
            raise HTTPException(status_code=409, detail="project already exists")
        if len(set(request.selected_clip_ids)) != len(request.selected_clip_ids):
            raise HTTPException(status_code=422, detail="selected clip IDs repeat")
        selected_count = len(request.selected_clip_ids) or len(request.snapshots)
        if selected_count > max_upload_files:
            raise HTTPException(
                status_code=422,
                detail=f"select at most {max_upload_files} clips",
            )
        if len(request.parents) > max_upload_files:
            raise HTTPException(
                status_code=422,
                detail=f"declare at most {max_upload_files} parents",
            )
        try:
            for clip in request.snapshots:
                SunoPublicClient.validate_url(clip.source_url)
                if clip.audio_url:
                    SunoPublicClient.validate_audio_url(clip.audio_url)
        except SunoImportError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        try:
            intake_request = IntakeRequest(
                project_id=request.project_id,
                title=request.title,
                kind="suno",
                snapshots=request.snapshots,
                selected_clip_ids=request.selected_clip_ids,
                lyrics=request.lyrics,
                style=request.style,
                exclude=request.exclude,
                parents=request.parents,
                analyze_now=request.analyze_now,
                allow_local_parent_paths=False,
            )
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        try:
            job = intake_store.create(intake_request)
        except IntakeConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        intake_worker.notify()
        return job.public_payload()

    @app.post("/intakes/upload", status_code=202)
    def create_upload_intake(
        project_id: Annotated[str, Form(pattern=PROJECT_ID_PATTERN)],
        title: Annotated[str, Form(min_length=1, max_length=160)],
        files: Annotated[list[UploadFile], File()],
        lyrics: Annotated[str | None, Form(max_length=100_000)] = None,
        style: Annotated[str | None, Form(max_length=10_000)] = None,
        exclude: Annotated[str | None, Form(max_length=10_000)] = None,
        analyze_now: Annotated[bool, Form()] = True,
        comparison_source_id: Annotated[str | None, Form(max_length=256)] = None,
    ) -> dict:
        project_id = project_id.strip()
        title = title.strip()
        if database.get(ProjectRecord, project_id) is not None:
            raise HTTPException(status_code=409, detail="project already exists")
        job_id = f"intake_{uuid.uuid4().hex}"
        if comparison_source_id:
            source = database.get(ReleaseArtifact, comparison_source_id)
            if (
                source is None
                or not source.local_path
                or not source.file_sha256
                or source.raw_payload.get("analysis_role")
                in {"reference_only", "lineage_only"}
            ):
                raise HTTPException(status_code=422, detail="原版候选不可用")
            try:
                original = trusted_local_path(source.local_path, label="原版候选")
                with original.open("rb") as stream:
                    if (
                        hashlib.file_digest(stream, "sha256").hexdigest()
                        != source.file_sha256
                    ):
                        raise HTTPException(status_code=422, detail="原版文件发生变化")
                    stream.seek(0)
                    stem = slugify(source.title or "原曲")[:40]
                    prior = UploadFile(
                        stream,
                        filename=f"原版-{stem}{original.suffix}",
                    )
                    paths, names = stage_uploads(job_id, [prior, *files])
            except (OSError, ValueError) as exc:
                raise HTTPException(
                    status_code=422, detail="无法读取可信媒体库中的原版"
                ) from exc
        else:
            paths, names = stage_uploads(job_id, files)
        try:
            intake_request = IntakeRequest(
                project_id=project_id,
                title=title,
                kind="upload",
                upload_paths=paths,
                original_filenames=names,
                comparison_source_id=comparison_source_id,
                lyrics=lyrics,
                style=style,
                exclude=exclude,
                analyze_now=analyze_now,
            )
            job = intake_store.create(intake_request, job_id=job_id)
        except IntakeConflict as error:
            shutil.rmtree(upload_root / job_id, ignore_errors=True)
            raise HTTPException(status_code=409, detail=str(error)) from error
        except ValueError as error:
            shutil.rmtree(upload_root / job_id, ignore_errors=True)
            raise HTTPException(status_code=422, detail=str(error)) from error
        except Exception:
            shutil.rmtree(upload_root / job_id, ignore_errors=True)
            raise
        intake_worker.notify()
        return job.public_payload()

    @app.get("/intake-jobs")
    def list_intake_jobs(
        request: Request, limit: int = 50, compact: bool = False
    ) -> Response:
        if not 1 <= limit <= 100:
            raise HTTPException(status_code=422, detail="limit must be 1 to 100")
        payload = (
            intake_store.summaries(limit=limit)
            if compact
            else [item.public_payload() for item in intake_store.list(limit=limit)]
        )
        return private_json(request, payload)

    @app.get("/intake-jobs/{job_id}")
    def get_intake_job(job_id: str) -> dict:
        return require_intake_job(job_id).public_payload()

    @app.post("/intake-jobs/{job_id}/cancel")
    def cancel_intake_job(job_id: str) -> dict:
        job = require_intake_job(job_id)
        if job.status in {"succeeded", "failed", "canceled"}:
            raise HTTPException(
                status_code=409,
                detail=f"cannot cancel a {job.status} intake job",
            )
        return intake_store.request_cancel(job_id).public_payload()

    @app.post("/intake-jobs/{job_id}/retry", status_code=202)
    def retry_intake_job(job_id: str) -> dict:
        job = require_intake_job(job_id)
        project_exists = database.get(ProjectRecord, job.project_id) is not None
        if (
            job.kind == "upload"
            and not project_exists
            and not all(Path(value).is_file() for value in job.request.upload_paths)
        ):
            raise HTTPException(
                status_code=422,
                detail="staged uploads are no longer available; create a new intake",
            )
        try:
            retried = intake_store.retry(job_id)
        except IntakeConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        intake_worker.notify()
        return retried.public_payload()

    @app.delete("/intake-jobs/{job_id}")
    def delete_intake_job(
        job_id: str,
        discard_partial_project: bool = False,
    ) -> dict:
        job = require_intake_job(job_id)
        if job.status not in {"failed", "canceled"}:
            raise HTTPException(
                status_code=409,
                detail="only failed or canceled jobs can be deleted",
            )
        project_exists = database.get(ProjectRecord, job.project_id) is not None
        partial_project = project_exists and not database.list(
            StoredAnalysisReport,
            job.project_id,
        )
        if partial_project and not discard_partial_project:
            raise HTTPException(
                status_code=409,
                detail=(
                    "project import already completed; retry the job to finish "
                    "analysis, or repeat deletion with discard_partial_project=true "
                    "to abandon the incomplete project"
                ),
            )
        try:
            intake_store.delete_terminal(
                job_id,
                before_delete=lambda current: remove_upload_staging(
                    current,
                    upload_root,
                ),
                discard_project=partial_project,
            )
        except IntakeConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except OSError as error:
            raise HTTPException(
                status_code=500,
                detail="unable to remove staged upload; job was retained",
            ) from error
        if database.get(ProjectRecord, job.project_id) is None:
            for root in (intake_media_root, report_root):
                shutil.rmtree(root / project_key(job.project_id), ignore_errors=True)
        return {"deleted": True, "job_id": job_id}

    def workspace_shell(
        request: Request, project_id: str, view: Literal["overview", "named", "plan"]
    ) -> Response:
        context = workspace_payload(project_id, compact=True)
        title = {
            "overview": "项目总览",
            "plan": "参考段计划",
            "named": "候选需求与技术复核",
        }[view]
        return _render_ui_shell(
            request,
            page="workspace",
            page_title=f"{context['project']['title']} · {title}",
            project_id=project_id,
            initial_view=view,
            workspace=context,
        )

    @app.get("/projects/{project_id}", response_class=HTMLResponse)
    def project_workspace_page(request: Request, project_id: str) -> Response:
        return workspace_shell(request, project_id, "overview")

    @app.get("/projects/{project_id}/plan", response_class=HTMLResponse)
    def project_plan_page(request: Request, project_id: str) -> Response:
        return workspace_shell(request, project_id, "plan")

    @app.post("/manifests/import")
    def import_manifest(manifest: ProjectManifest) -> dict:
        try:
            validate_manifest_local_paths(manifest)
            hydrated = hydrate_local_artifacts(
                manifest,
                require_files=True,
            )
            database.import_manifest(hydrated)
        except (ValueError, FileNotFoundError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {
            "project_id": hydrated.project_id,
            "artifacts": len(hydrated.artifacts),
        }

    @app.get("/projects/{project_id}/manifest")
    def export_manifest(project_id: str) -> dict:
        try:
            manifest = database.export_manifest(project_id)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="project not found") from error
        return manifest.model_dump(mode="json")

    @app.post("/projects/{project_id}/policy")
    def declare_policy(
        project_id: str,
        request: PolicyDeclarationRequest,
    ) -> dict:
        if database.get(ProjectRecord, project_id) is None:
            raise HTTPException(status_code=404, detail="project not found")
        if not request.confirm:
            raise HTTPException(
                status_code=422,
                detail="decision policy requires explicit user confirmation",
            )
        if not 0 <= request.max_na_ratio <= 1:
            raise HTTPException(
                status_code=422,
                detail="max_na_ratio must be between 0 and 1",
            )
        with database.transaction():
            existing = database.list(ProjectDecisionPolicy, project_id)
            version_number = len(existing) + 1
            policy = ProjectDecisionPolicy(
                id=f"policy_{project_key(project_id)}_v{version_number}",
                project_id=project_id,
                version=f"v{version_number}",
                declared_by_user=True,
                priority_declared_by_user=True,
                axis_priority=(
                    Axis.COMPLIANCE,
                    Axis.CRAFT,
                    Axis.RELEASE_READINESS,
                    Axis.DISTINCTIVENESS,
                ),
                compliance_floor=ComplianceFloor(
                    reject_confirmed_t1=True,
                    burden_lyrics_must_pass=True,
                    hard_requirements_must_pass=True,
                    abstain_on_critical_unknown=True,
                    must_preserve_directives_must_pass=request.require_preservation,
                ),
                axis_thresholds=tuple(
                    AxisThreshold(
                        axis=axis,
                        ordinal_delta=1,
                        source="user-confirmed local web policy",
                    )
                    for axis in (
                        Axis.COMPLIANCE,
                        Axis.CRAFT,
                        Axis.RELEASE_READINESS,
                    )
                ),
                max_na_ratio=request.max_na_ratio,
                abstention_strategy=request.abstention_strategy,
            )
            database.save(policy)
        return policy.model_dump(mode="json")

    @app.post("/projects/{project_id}/reviews")
    def save_project_review(
        project_id: str,
        review: ProjectReviewPacket,
    ) -> dict:
        if database.get(ProjectRecord, project_id) is None:
            raise HTTPException(status_code=404, detail="project not found")
        if review.project_id != project_id:
            raise HTTPException(status_code=422, detail="review project_id mismatch")
        record = StoredProjectReview(
            project_id=project_id,
            source="web",
            review_packet=review,
        )
        with database.transaction():
            database.save(record)
        return {
            "review_id": record.id,
            "artifact_reviews": len(review.artifact_reviews),
        }

    @app.post("/projects/{project_id}/lyric-defects")
    def confirm_lyric_defect(
        project_id: str,
        request: LyricDefectConfirmationRequest,
    ) -> dict:
        if not request.confirm:
            raise HTTPException(
                status_code=422,
                detail="human confirmation is required for a burden-bearing lyric T1",
            )
        artifact = database.get(ReleaseArtifact, request.artifact_id)
        if artifact is None or artifact.project_id != project_id:
            raise HTTPException(status_code=404, detail="artifact not found")
        analyses = [
            item
            for item in database.list(LyricAnalysis, project_id)
            if item.artifact_id == artifact.id
            and (request.analysis_id is None or item.id == request.analysis_id)
        ]
        if not analyses:
            raise HTTPException(
                status_code=404,
                detail="lyric analysis not found for artifact",
            )
        analysis = max(analyses, key=lambda item: item.created_at)
        location = next(
            (
                item
                for item in analysis.locations
                if item.line_index == request.line_index
            ),
            None,
        )
        if location is None:
            raise HTTPException(status_code=422, detail="lyric line index not found")
        defect = confirm_burden_lyric_defect(
            location,
            project_id=project_id,
            artifact_id=artifact.id,
            brief_id=analysis.brief_id,
            human_confirmation=True,
            description=request.description,
        )
        with database.transaction():
            database.save(defect)
        return defect.model_dump(mode="json")

    @app.post("/projects/{project_id}/release-decisions")
    def record_release_decision(
        project_id: str,
        request: ReleaseDecisionRequest,
    ) -> dict:
        if not request.confirm:
            raise HTTPException(
                status_code=422,
                detail="final human choice requires explicit confirmation",
            )
        stored = (
            database.get(StoredAnalysisReport, request.run_id)
            if request.run_id is not None
            else database.latest(StoredAnalysisReport, project_id)
        )
        if stored is None or stored.project_id != project_id:
            raise HTTPException(status_code=404, detail="analysis report not found")
        candidate_ids = {item.artifact_id for item in stored.report.assessments}
        if request.artifact_id not in candidate_ids:
            raise HTTPException(
                status_code=422,
                detail="final choice must be a candidate from the selected report",
            )
        recommendation = record_user_override(
            stored.report.recommendation,
            artifact_id=request.artifact_id,
            reason=request.reason,
        )
        record = StoredReleaseDecision(
            project_id=project_id,
            analysis_run_id=stored.id,
            recommendation=recommendation,
        )
        with database.transaction():
            database.save(record)
        return record.model_dump(mode="json")

    @app.post("/projects/{project_id}/references/register")
    def register_reference(
        project_id: str,
        request: ReferenceRegistrationRequest,
    ) -> dict:
        try:
            manifest = database.export_manifest(project_id)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="project not found") from error
        try:
            reference_path = trusted_local_path(
                request.reference_path,
                label="reference audio path",
            )
            registration = register_local_reference(
                manifest,
                target_artifact_id=request.target_artifact_id,
                reference_path=reference_path,
                media_dir=media_root / "references" / project_id,
                intent=request.intent,
                start_s=request.start_s,
                end_s=request.end_s,
            )
        except (KeyError, ValueError, FileNotFoundError, OSError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        with database.transaction():
            for record in (registration.event, registration.take):
                if record is not None and database.get(type(record), record.id) is None:
                    database.save(record)
            for record in (
                registration.artifact,
                registration.reference,
                registration.directive,
            ):
                if database.get(type(record), record.id) is None:
                    database.save(record)
        return {
            "reference_artifact_id": registration.artifact.id,
            "reference_segment_id": registration.reference.id,
            "directive_id": registration.directive.id,
            "reference_attached_to_generation": False,
        }

    @app.post("/projects/{project_id}/suno-plan")
    def suno_plan(project_id: str, request: SunoPlanRequest) -> dict:
        directive = database.get(PreservationDirective, request.directive_id)
        artifact = database.get(ReleaseArtifact, request.target_artifact_id)
        if (
            directive is None
            or artifact is None
            or directive.project_id != project_id
            or artifact.project_id != project_id
        ):
            raise HTTPException(
                status_code=404,
                detail="directive or target artifact not found",
            )
        registered_target_id = registered_directive_target_id(
            directive,
            database.list(ReleaseArtifact, project_id),
        )
        if registered_target_id is not None and registered_target_id != artifact.id:
            raise HTTPException(
                status_code=422,
                detail=(
                    "directive was registered for a different target artifact; "
                    "register a new directive for this target"
                ),
            )
        recommendation = recommend_suno_workflow(
            directive=directive,
            target_artifact=artifact,
            prompt=request.prompt,
            frozen_lyrics_excerpt=request.lyrics_excerpt,
            subscription_tier=request.subscription_tier,
            studio_available=request.studio_available,
        )
        return recommendation.model_dump(mode="json")

    @app.get("/projects/{project_id}/review-context")
    def review_context(project_id: str) -> dict:
        try:
            manifest = database.export_manifest(project_id)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="project not found") from error
        take_by_id = {item.id: item for item in manifest.takes}
        event_by_id = {item.id: item for item in manifest.generation_events}
        brief_by_id = {item.id: item for item in manifest.briefs}
        stored = database.latest(StoredAnalysisReport, project_id)
        latest_report = stored.report if stored is not None else None
        metrics = (
            {item.artifact_id: item for item in latest_report.audio_metrics}
            if latest_report is not None
            else {}
        )
        latest_policy = database.latest(ProjectDecisionPolicy, project_id)
        candidates = []
        for artifact in manifest.artifacts:
            if artifact.raw_payload.get("analysis_role") in {
                "reference_only",
                "lineage_only",
            }:
                continue
            brief = resolve_artifact_brief(
                artifact,
                take_by_id=take_by_id,
                event_by_id=event_by_id,
                brief_by_id=brief_by_id,
            )
            candidates.append(
                {
                    "artifact_id": artifact.id,
                    "title": artifact.title or artifact.id,
                    "audio_url": (
                        f"/projects/{project_id}/artifacts/{artifact.id}/audio"
                    ),
                    "brief_id": brief.id,
                    "requirements": [
                        requirement.model_dump(mode="json")
                        for requirement in brief.requirements
                    ],
                    "ending": (
                        metrics[artifact.id].ending.model_dump(mode="json")
                        if artifact.id in metrics
                        else None
                    ),
                }
            )
        return {
            "project_id": project_id,
            "title": manifest.title,
            "policy_declared": bool(
                latest_policy is not None and latest_policy.declared_by_user
            ),
            "candidates": candidates,
        }

    @app.get("/projects/{project_id}/workspace-context")
    def project_workspace_context(
        project_id: str, request: Request, compact: bool = False
    ) -> Response:
        return private_json(request, workspace_payload(project_id, compact=compact))

    @app.get("/projects/{project_id}/evidence.json")
    def project_evidence_package(project_id: str) -> JSONResponse:
        context = workspace_payload(project_id)
        manifest = database.export_manifest(project_id)
        safe_id = "".join(
            character if character.isalnum() or character in {"-", "_"} else "_"
            for character in project_id
        )
        payload = redact_local_paths(
            {
                "schema_version": "1",
                "project": context["project"],
                "manifest": manifest.model_dump(mode="json"),
                "latest_report": context["latest_report"],
                "latest_review": context["latest_review"],
                "policy": context["policy"],
                "latest_release_decision": context["latest_release_decision"],
                "latest_listening": context["latest_listening"],
                "lyric_analyses": context["lyric_analyses"],
                "references": context["references"],
                "directives": context["directives"],
            }
        )
        return JSONResponse(
            content=payload,
            headers={
                "Content-Disposition": (
                    f'attachment; filename="song-eval-{safe_id}-evidence.json"'
                ),
                "Cache-Control": "no-store",
            },
        )

    def artifact_source(
        project_id: str, artifact_id: str
    ) -> tuple[ReleaseArtifact, Path]:
        artifact = database.get(ReleaseArtifact, artifact_id)
        if artifact is None or artifact.project_id != project_id:
            raise HTTPException(status_code=404, detail="artifact not found")
        if not artifact.local_path:
            raise HTTPException(status_code=404, detail="audio not found")
        try:
            path = trusted_local_path(
                artifact.local_path,
                label=f"artifact {artifact.id} local_path",
            )
        except ValueError as error:
            raise HTTPException(status_code=404, detail="audio not found") from error
        if not path.is_file():
            raise HTTPException(status_code=404, detail="audio not found")
        return artifact, path

    def artifact_path(project_id: str, artifact_id: str) -> Path:
        return artifact_source(project_id, artifact_id)[1]

    @app.get("/projects/{project_id}/artifacts/{artifact_id}/audio")
    def artifact_audio(project_id: str, artifact_id: str) -> FileResponse:
        return playback.AuditionFile(artifact_path(project_id, artifact_id))

    @app.post("/projects/{project_id}/artifacts/{artifact_id}/local-parts")
    def local_parts(
        request: Request, project_id: str, artifact_id: str, span: SeparationWindow
    ) -> Response:
        artifact, path = artifact_source(project_id, artifact_id)
        if not part_audio.local_enabled():
            raise HTTPException(503, "本机分离引擎未启用，仍可导入 WAV 分轨。")
        if (
            not 0.5 <= span.end_s - span.start_s <= part_audio.MAX_SECONDS + 1e-6
            or not artifact.measured_file_duration_s
            or span.end_s > artifact.measured_file_duration_s + 0.05
        ):
            raise HTTPException(422, "请在原曲内选择 0.5 至 30 秒的片段。")
        try:
            result = part_audio.prepare_local(
                (project_id, artifact_id),
                path,
                artifact.file_sha256 or "",
                span.start_s,
                span.end_s,
            )
        except part_audio.SourceChanged as error:
            raise HTTPException(409, "原录音与项目记录不一致，请核对音频。") from error
        except part_audio.Busy as error:
            raise HTTPException(429, str(error)) from error
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            raise HTTPException(503, "本机分离未成功，仍可导入独立 WAV。") from error
        if not result["parts"]:
            raise HTTPException(422, "这段没有清晰的声部，请换一段有音乐的位置。")
        return private_json(request, result)

    def temporary_stems(
        project_id: str, artifact_id: str, token: str, index: int = 0
    ) -> part_audio.Stems:
        artifact, path = artifact_source(project_id, artifact_id)
        try:
            stems = part_audio.local_stems(
                (project_id, artifact_id),
                path,
                artifact.file_sha256 or "",
                token,
            )
        except OSError:
            stems = None
        if not stems or not 0 <= index < len(stems.tracks):
            raise HTTPException(404, "临时声部已释放，请关闭后重新分离。")
        return stems

    @app.get(
        "/projects/{project_id}/artifacts/{artifact_id}/local-parts/{token}/{index}.wav"
    )
    def local_part(
        project_id: str,
        artifact_id: str,
        token: str,
        index: int,
        request: Request,
        block: Annotated[int | None, Query(ge=0, lt=playback.MAX_BLOCKS)] = None,
    ) -> Response:
        stems = temporary_stems(project_id, artifact_id, token, index)
        return playback.voice_response(
            request, stems.tracks[index], stems.method, block
        )

    @app.get(
        "/projects/{project_id}/artifacts/{artifact_id}/local-parts/{token}/buffer"
    )
    def local_buffer(
        project_id: str,
        artifact_id: str,
        token: str,
        request: Request,
        first: Annotated[int, Query(ge=0, lt=playback.MAX_BLOCKS)] = 0,
        voice: Annotated[int, Query(ge=0, lt=6)] = 0,
    ) -> Response:
        stems = temporary_stems(project_id, artifact_id, token, voice)
        return playback.score_stream(request, stems, first, voice)

    def saved_stems(project_id: str, job_id: str, index: int) -> part_audio.Stems:
        job = studio.get(project_id, job_id)
        result = job.get("result") or {}
        if (
            job["mode"] != "parts"
            or job["state"] != "succeeded"
            or result.get("mode") != "parts"
            or not result.get("excerpts")
            or not 0 <= index < len(result.get("parts", []))
        ):
            raise HTTPException(status_code=404, detail="找不到这个乐句的声部。")
        # 只使用该项目已保存的选段。即使命中缓存，原音频也必须仍在受信目录内。
        path = artifact_path(project_id, result["excerpts"][0]["artifact_id"])
        try:
            return part_audio.part_stems(path, result)
        except part_audio.SourceChanged as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except (OSError, RuntimeError, ValueError, KeyError) as error:
            raise HTTPException(
                status_code=422,
                detail="暂时无法分离该段原声。请核对录音或导入独立 WAV。",
            ) from error

    def saved_track(project_id: str, job_id: str, index: int) -> tuple[bytes, str]:
        stems = saved_stems(project_id, job_id, index)
        return stems.tracks[index], stems.method

    @app.get("/projects/{project_id}/astra/jobs/{job_id}/parts/buffer")
    def saved_buffer(
        project_id: str,
        job_id: str,
        request: Request,
        first: Annotated[int, Query(ge=0, lt=playback.MAX_BLOCKS)] = 0,
        voice: Annotated[int, Query(ge=0, lt=6)] = 0,
    ) -> Response:
        stems = saved_stems(project_id, job_id, voice)
        return playback.score_stream(request, stems, first, voice)

    @app.get("/projects/{project_id}/astra/jobs/{job_id}/parts/{index}.wav")
    def separated_audio(
        project_id: str,
        job_id: str,
        index: int,
        request: Request,
        block: Annotated[int | None, Query(ge=0, lt=playback.MAX_BLOCKS)] = None,
    ) -> Response:
        data, method = saved_track(project_id, job_id, index)
        return playback.voice_response(request, data, method, block)

    def waveform_response(
        path: Path, start: float = 0, end: float | None = None
    ) -> Response:
        try:
            wave = read_waveform(path, start, end)
        except (OSError, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=422, detail="波形区间不可用") from error
        return Response(
            wave.peaks,
            media_type="application/octet-stream",
            headers={
                "X-Clip-Seconds": f"{wave.seconds:.6f}",
                "Cache-Control": "no-store",
            },
        )

    @app.get("/projects/{project_id}/artifacts/{artifact_id}/waveform")
    def artifact_waveform(
        project_id: str,
        artifact_id: str,
        start: Annotated[float, Query(ge=0, allow_inf_nan=False)] = 0,
        end: Annotated[float | None, Query(gt=0, allow_inf_nan=False)] = None,
    ) -> Response:
        return waveform_response(artifact_path(project_id, artifact_id), start, end)

    @app.get("/projects/{project_id}/artifacts/{artifact_id}/note-trace")
    def artifact_notes(
        request: Request,
        project_id: str,
        artifact_id: str,
        page: Annotated[int, Query(ge=0, le=4095)] = 0,
    ):
        path = artifact_path(project_id, artifact_id)
        try:
            window = note_trace.read_window(path, page)
            return private_json(
                request, {**window, "notes": [vars(n) for n in window["notes"]]}
            )
        except (OSError, RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=422, detail="音高暂不可用") from exc

    @app.get("/projects/{project_id}/review", response_class=HTMLResponse)
    def project_review_page(request: Request, project_id: str) -> Response:
        return workspace_shell(request, project_id, "named")

    @app.post("/suno/fetch")
    def suno_fetch(request: SunoFetchRequest) -> list[dict]:
        try:
            with SunoPublicClient() as client:
                clips = client.fetch(request.url)
        except (SunoImportError, httpx.HTTPError, OSError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return [clip.model_dump(mode="json") for clip in clips]

    @app.post("/projects/{project_id}/analysis")
    def analyze(
        project_id: str,
        request: AnalyzeRequest,
        http_request: Request,
        compact: bool = False,
    ) -> Response:
        try:
            manifest = database.export_manifest(project_id)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="project not found") from error
        review = request.review or ProjectReviewPacket(project_id=project_id)
        if review.project_id != project_id:
            raise HTTPException(status_code=422, detail="review project_id mismatch")
        latest_project_review = database.latest(StoredProjectReview, project_id)
        if latest_project_review:
            review = merge_project_reviews(review, latest_project_review.review_packet)
        stored_lyrics = database.list(LyricAnalysis, project_id)
        latest_session = database.latest(StoredListeningBundle, project_id)
        if latest_session:
            latest_listening_review = database.latest(
                ListeningReviewRecord, project_id, session_id=latest_session.id
            )
            if latest_listening_review:
                review = merge_project_reviews(
                    review,
                    latest_listening_review.review_packet,
                )
        if stored_lyrics:
            latest_by_artifact = {
                item.artifact_id: item
                for item in sorted(stored_lyrics, key=lambda item: item.created_at)
            }
            review = merge_project_reviews(
                review,
                ProjectReviewPacket(
                    project_id=project_id,
                    lyric_analyses=list(latest_by_artifact.values()),
                ),
            )
        try:
            report = ProjectAnalyzer(manifest).analyze(review)
        except (OSError, ValueError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        stored = StoredAnalysisReport(
            id=report.run.id,
            project_id=project_id,
            report=report,
        )
        with database.transaction():
            database.save(stored)
        fields = {"run": {"id"}, "recommendation": {"status"}} if compact else None
        return private_json(
            http_request, report.model_dump(mode="json", include=fields)
        )

    @app.get(
        "/projects/{project_id}/reports/{run_id}.md",
        response_class=PlainTextResponse,
    )
    def get_markdown_report(project_id: str, run_id: str) -> str:
        stored = database.get(StoredAnalysisReport, run_id)
        if not stored or stored.project_id != project_id:
            raise HTTPException(status_code=404, detail="report not found")
        return render_markdown(stored.report)

    @app.get("/projects/{project_id}/reports/{run_id}")
    def get_report(project_id: str, run_id: str, request: Request) -> Response:
        stored = database.get(StoredAnalysisReport, run_id)
        if not stored or stored.project_id != project_id:
            raise HTTPException(status_code=404, detail="report not found")
        return private_json(request, stored.report.model_dump(mode="json"))

    @app.post("/projects/{project_id}/blind-sessions")
    def blind_session(project_id: str, request: BlindSessionRequest) -> dict:
        stored = database.get(StoredAnalysisReport, request.run_id)
        if not stored or stored.project_id != project_id:
            raise HTTPException(status_code=404, detail="report not found")
        manifest = database.export_manifest(project_id)
        artifact_paths = {
            artifact.id: artifact.local_path
            for artifact in manifest.artifacts
            if artifact.local_path
        }
        try:
            bundle = build_blind_session(
                project_id=project_id,
                comparisons=stored.report.comparisons,
                artifact_paths=artifact_paths,
                include_probes=request.include_probes,
                max_hotspots_per_pair=request.max_hotspots_per_pair,
            )
            generated = prepare_blind_media(bundle, media_root / "clips-v1")
        except (KeyError, ValueError, OSError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        record = bundle.to_record(run_id=request.run_id, media_files=generated)
        with database.transaction():
            database.save(record)
        return listening_payload(record)

    @app.get("/listening-sessions/{session_id}")
    def listening_session(session_id: str, request: Request) -> Response:
        record = database.get(StoredListeningBundle, session_id)
        if record is None:
            raise HTTPException(status_code=404, detail="listening session not found")
        return private_json(request, listening_payload(record))

    def listening_path(session_id: str, sample_id: str) -> Path:
        record = database.get(StoredListeningBundle, session_id)
        if record is None:
            raise HTTPException(status_code=404, detail="listening session not found")
        value = record.media_files.get(sample_id)
        if not value:
            raise HTTPException(status_code=404, detail="sample not found")
        try:
            path = trusted_local_path(
                value,
                label=f"listening sample {sample_id} media_path",
            )
        except ValueError as error:
            raise HTTPException(status_code=404, detail="sample not found") from error
        if not path.is_file():
            raise HTTPException(status_code=404, detail="sample not found")
        return path

    @app.get("/listening-media/{session_id}/{sample_id}/waveform")
    def listening_waveform(session_id: str, sample_id: str) -> Response:
        return waveform_response(listening_path(session_id, sample_id))

    @app.get("/listening-media/{session_id}/{sample_id}")
    def listening_media(session_id: str, sample_id: str, request: Request) -> Response:
        path = listening_path(session_id, sample_id)
        if (
            request.app.state.remote_playback
            and request.query_params.get("codec") == "flac"
        ):
            encoded = playback.blind_flac(path)
            if encoded:
                return playback.media_bytes(
                    request, encoded, "audio/flac", "no-store", limit=128 * 1024
                )
        return playback.AuditionFile(
            path,
            media_type="audio/wav",
            filename="sample.wav",
            stat_result=path.stat(),
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/listening/{session_id}/responses")
    def listening_responses(
        session_id: str,
        request: ListeningSubmissionRequest,
    ) -> dict:
        stored_bundle = database.get(StoredListeningBundle, session_id)
        if stored_bundle is None:
            raise HTTPException(status_code=404, detail="listening session not found")
        bundle = BlindBundle.from_record(stored_bundle)
        validation, review_packet = build_listening_review(
            bundle,
            request.responses,
        )
        record = ListeningReviewRecord(
            project_id=stored_bundle.project_id,
            session_id=session_id,
            responses=request.responses,
            validation=validation,
            review_packet=review_packet,
        )
        with database.transaction():
            existing_reviews = [
                item
                for item in database.list(
                    ListeningReviewRecord,
                    stored_bundle.project_id,
                )
                if item.session_id == session_id and item.validation.valid
            ]
            if existing_reviews:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "listening session already has a valid review; "
                        "create a new session to review again"
                    ),
                )
            database.save(record)
        return {
            "review_id": record.id,
            "valid": validation.valid,
            "failures": list(validation.failures),
            "review": review_packet.model_dump(mode="json"),
        }

    @app.get("/listening/{session_id}", response_class=HTMLResponse)
    def listening_page(request: Request, session_id: str) -> Response:
        record = database.get(StoredListeningBundle, session_id)
        if record is None:
            raise HTTPException(status_code=404, detail="listening session not found")
        return _render_ui_shell(
            request,
            page="blind",
            page_title="匿名盲听复核",
            project_id=record.project_id,
            session_id=session_id,
            # 与 API 一致，仅传匿名公开字段，省去渲染比较卡片前的第二次往返。
            listening=listening_payload(record)
            if request.app.state.remote_playback
            else None,
        )

    @app.post("/projects/{project_id}/narratives")
    def narrative(project_id: str, request: NarrativeRequest) -> dict:
        stored = database.get(StoredAnalysisReport, request.run_id)
        if not stored or stored.project_id != project_id:
            raise HTTPException(status_code=404, detail="report not found")
        if request.provider == "deterministic":
            result = DeterministicNarrator().narrate(
                stored.report,
                language=request.language,
            )
        else:
            try:
                api_key = _configured_secret(
                    value_env="SONG_EVAL_LLM_API_KEY",
                    file_env="SONG_EVAL_LLM_API_KEY_FILE",
                )
            except ValueError as error:
                raise HTTPException(status_code=422, detail=str(error)) from error
            base_url = os.environ.get("SONG_EVAL_LLM_BASE_URL")
            model = request.model or os.environ.get("SONG_EVAL_LLM_MODEL")
            if not api_key or not base_url or not model:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        "openai-compatible narration requires base_url/model and "
                        "SONG_EVAL_LLM_API_KEY"
                    ),
                )
            if request.base_url is not None and request.base_url != base_url:
                raise HTTPException(
                    status_code=422,
                    detail="base_url must match SONG_EVAL_LLM_BASE_URL",
                )
            try:
                with OpenAICompatibleNarrator(
                    base_url=base_url,
                    api_key=api_key,
                    model=model,
                ) as narrator:
                    result = narrator.narrate(
                        stored.report,
                        language=request.language,
                    )
            except (
                httpx.HTTPError,
                IndexError,
                KeyError,
                TypeError,
                ValueError,
            ) as error:
                raise HTTPException(status_code=422, detail=str(error)) from error
        return result.model_dump(mode="json")

    return app
