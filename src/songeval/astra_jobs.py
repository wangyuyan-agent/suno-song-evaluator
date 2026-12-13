"""单用户听评工作队列。断点仅保存通过校验的文字结果，不保存请求音频。"""

from __future__ import annotations

import json
import shutil
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Annotated
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Query, Response
from fastapi import Request as HttpRequest
from pydantic import Field, StrictBool

from . import astra, astra_parts, astra_production
from .astra import AstraError
from .astra_report import render_notes
from .astra_review import Plan, Request, encode, followup, prepare, review
from .db import Database
from .models import StoredAnalysisReport, new_id
from .util import canonical_json, content_hash, file_sha256, utc_now
from .web_response import private_json


class Submission(astra.Schema):
    request: Request
    fingerprint: str = Field(pattern=r"^[a-f0-9]{64}$")
    confirm_audio_and_cost: StrictBool
    budget_usd: float = Field(gt=0, le=100)


def status(*, needs_audio: bool = True) -> dict:
    try:
        configured = bool(astra.api_key())
        astra.database_cap()
        message = (
            None
            if configured
            else "尚未配置专用密钥。请在服务端设置 SONG_EVAL_ASTRA_API_KEY_FILE。"
        )
        if needs_audio and not shutil.which("ffmpeg"):
            message = "服务端缺少 FFmpeg，无法制作去标签的试听副本。"
        return {"ready": not message, "message": message}
    except AstraError as exc:
        return {"ready": False, "message": str(exc)}


class Canceled(Exception):
    pass


class Studio:
    def __init__(self, db: Database, roots: tuple[Path, ...]):
        self.db = db
        self.roots = roots
        self.lock = threading.RLock()
        self.active: dict[str, threading.Event] = {}
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="astra")
        self.closing = False
        with db.transaction() as c:
            c.execute("""CREATE TABLE IF NOT EXISTS astra_jobs (
                id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at TEXT NOT NULL,
                mode TEXT NOT NULL, fingerprint TEXT NOT NULL, spec TEXT NOT NULL,
                run_id TEXT NOT NULL, state TEXT NOT NULL, step TEXT NOT NULL,
                total INTEGER NOT NULL, receipts TEXT NOT NULL, result TEXT, error TEXT,
                budget_usd REAL, attempts TEXT NOT NULL DEFAULT '[]'
            )""")
            columns = {r["name"] for r in c.execute("PRAGMA table_info(astra_jobs)")}
            if "budget_usd" not in columns:
                c.execute("ALTER TABLE astra_jobs ADD COLUMN budget_usd REAL")
            if "attempts" not in columns:
                c.execute(
                    "ALTER TABLE astra_jobs ADD COLUMN attempts TEXT "
                    "NOT NULL DEFAULT '[]'"
                )
            c.execute("""CREATE INDEX IF NOT EXISTS astra_project
                         ON astra_jobs(project_id,created_at)""")
            c.execute("""CREATE TABLE IF NOT EXISTS astra_cache (
                project_id TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL,
                PRIMARY KEY(project_id,digest)
            )""")

    def _lease(self):
        """为同一数据库的 Web 和 CLI 共用一把进程锁，进程退出自动释放。"""
        try:
            import fcntl

            path = self.db.path.resolve()
            handle = path.with_name(path.name + "-astra.lock").open("ab")
        except (ImportError, OSError) as exc:
            raise AstraError("当前系统无法锁定听评任务。") from exc
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            handle.close()
            return None
        except OSError as exc:
            handle.close()
            raise AstraError("无法锁定当前数据库的听评任务。") from exc
        return handle

    def recover(self):
        with self.db.transaction() as c:
            if not c.execute(
                "SELECT 1 FROM astra_jobs WHERE state IN ('running','canceling')"
            ).fetchone():
                return
            lease = self._lease()
            if lease is not None:
                with lease:
                    c.execute(
                        """UPDATE astra_jobs SET state='interrupted', error=?
                                WHERE state IN ('running','canceling')""",
                        ("服务中断，已停止。重新确认后可复用已完成的听评。",),
                    )

    def stop(self):
        with self.lock:
            self.closing = True
            for event in self.active.values():
                event.set()
        self.pool.shutdown(wait=True)

    def remaining_usd(self) -> float | None:
        cap = astra.database_cap()
        if cap is None:
            return None
        with self.db.transaction() as c:
            # 缓存命中的步骤预留为 0。旧记录只有已校验的回执。
            reserved = c.execute("""
                SELECT COALESCE(SUM(json_extract(x.value, '$.reserved_usd')), 0)
                FROM astra_jobs j, json_each(
                    CASE WHEN j.attempts='[]' THEN j.receipts ELSE j.attempts END
                ) AS x
            """).fetchone()[0]
        return max(0.0, round(cap - reserved, 6))

    def list(self, project_id: str) -> list[dict]:
        with self.db.transaction() as c:
            rows = c.execute(
                """SELECT id,mode,created_at,
                            CASE WHEN mode='production' AND state='succeeded'
                              AND json_extract(result,'$.production.version') IS NOT 1
                              AND NOT (json_extract(result,'$.production.version') IS ?
                                AND json_extract(result,'$.production.suno_model') IS ?)
                              THEN 'failed' ELSE state END AS state,step,total,error,
                            json_extract(spec,'$.review_id') AS review_id,
                            CASE WHEN mode='production' THEN
                              json_extract(result,'$.production.suno_model')
                            END AS suno_model,
                            CASE WHEN mode='parts' AND state='succeeded' THEN
                              (SELECT json_group_array(json_extract(p.value,'$.name'))
                                 FROM json_each(result,'$.parts') p) END AS instruments,
                            CASE WHEN mode='parts' THEN
                              json_extract(spec,'$.excerpts[0]') END AS excerpt,
                            json_array_length(receipts) AS completed FROM astra_jobs
                            WHERE project_id=? ORDER BY created_at DESC""",
                (
                    astra_production.PLAN_VERSION,
                    astra_production.SUNO_MODEL,
                    project_id,
                ),
            ).fetchall()
        items = [dict(row) for row in rows]
        for item in items:
            if item["excerpt"]:
                item["excerpt"] = json.loads(item["excerpt"])
            if item["instruments"]:
                item["instruments"] = json.loads(item["instruments"])
            else:
                del item["instruments"]
        return items

    def get(self, project_id: str, job_id: str, *, progress: bool = False) -> dict:
        with self.db.transaction() as c:
            if progress:
                row = c.execute(
                    """SELECT id,created_at,mode,state,step,total,
                              json_array_length(receipts) AS completed
                       FROM astra_jobs WHERE project_id=? AND id=?
                       AND state IN ('running','canceling')""",
                    (project_id, job_id),
                ).fetchone()
                if row is not None:
                    return dict(row)
            row = c.execute(
                "SELECT * FROM astra_jobs WHERE project_id=? AND id=?",
                (project_id, job_id),
            ).fetchone()
        if not row:
            raise AstraError("找不到本项目的听评记录。")
        item = dict(row)
        for name in ("spec", "receipts", "result", "attempts"):
            if item[name] is not None:
                item[name] = json.loads(item[name])
        # 开发期的无版本草稿可能在模型长度边界处被截断。保留账本与原记录，
        # 不将未经提示词完整性校验的文本提供给复制或导出入口。
        result = item["result"] or {}
        plan = result.get("production", {})
        if "production" in result and not (
            plan.get("version") == 1
            or (
                plan.get("version") == astra_production.PLAN_VERSION
                and plan.get("suno_model") == astra_production.SUNO_MODEL
            )
        ):
            reason = "旧方案未通过提示词完整性检查，请从原听评补做。"
            if item["mode"] == "production":
                item.update(state="failed", error=reason, result=None)
            else:
                result.pop("production")
                result["production_error"] = reason
        return item

    def plan(self, project_id: str, spec: Request) -> Plan:
        try:
            manifest = self.db.export_manifest(project_id)
        except KeyError as exc:
            raise AstraError("项目不存在。") from exc
        reports = self.db.list(StoredAnalysisReport, project_id)
        if not reports:
            raise AstraError("请先运行本地分析。")
        previous = (
            self.get(project_id, spec.review_id)["result"] if spec.review_id else None
        )
        latest = max(reports, key=lambda item: item.created_at)
        return prepare(manifest, latest.report, spec, self.roots, previous)

    def start(self, project_id: str, submission: Submission) -> str:
        if not submission.confirm_audio_and_cost:
            raise AstraError("需确认发送所选材料和可能的 API 费用。")
        plan = self.plan(project_id, submission.request)
        quote = plan.preview()
        if submission.fingerprint != quote["fingerprint"]:
            raise AstraError("评选范围或分析已变更，请重新预览后确认。")
        key = astra.api_key()
        astra.database_cap()
        if not key:
            raise AstraError("未配置 Astra 专用密钥。")
        if plan.sources and not shutil.which("ffmpeg"):
            raise AstraError("服务端缺少 FFmpeg。")
        job_id = new_id("astra")
        with self.lock, self.db.transaction() as c:
            if self.closing:
                raise AstraError("服务正在关闭。")
            self.recover()
            existing = c.execute(
                """SELECT id FROM astra_jobs WHERE project_id=?
                    AND fingerprint=? AND state IN ('succeeded','running')
                    ORDER BY created_at DESC LIMIT 1""",
                (project_id, submission.fingerprint),
            ).fetchone()
            if existing:
                return existing["id"]
            if self.active:
                raise AstraError("已有听评正在进行，请等待完成或先停止。")
            c.execute(
                """INSERT INTO astra_jobs
                      (id,project_id,created_at,mode,fingerprint,spec,run_id,state,
                       step,total,receipts,budget_usd)
                      VALUES(?,?,?,?,?,?,?,'running',?,?,'[]',?)""",
                (
                    job_id,
                    project_id,
                    utc_now().isoformat(),
                    submission.request.mode,
                    submission.fingerprint,
                    submission.request.model_dump_json(),
                    plan.run_id,
                    "核对所选音频" if plan.sources else "读取已核验听评",
                    quote["calls"],
                    submission.budget_usd,
                ),
            )
            stop = threading.Event()
            lease = self._lease()
            if lease is None:
                raise AstraError("已有听评正在进行，请等待完成或先停止。")

            def worker():
                with lease:
                    self._run(job_id, plan, key, stop, submission.budget_usd)

            self.active[job_id] = stop
            self.pool.submit(worker)
        return job_id

    def cancel(self, project_id: str, job_id: str):
        with self.lock, self.db.transaction() as c:
            self.get(project_id, job_id)
            if event := self.active.get(job_id):
                event.set()
            c.execute(
                """UPDATE astra_jobs SET state='canceling', step=?
                       WHERE id=? AND state='running'""",
                ("正在停止，已发出的请求可能计费", job_id),
            )

    def _run(
        self, job_id: str, plan: Plan, key: str, stop: threading.Event, budget: float
    ):
        receipts = []
        attempts = []

        def save_attempts(*, reserve: float = 0):
            with self.db.transaction() as c:
                if reserve:
                    remaining = self.remaining_usd()
                    if remaining is not None and reserve > remaining:
                        raise AstraError("下一步将超过此数据库的累计预算，未发送。")
                c.execute(
                    "UPDATE astra_jobs SET attempts=? WHERE id=?",
                    (canonical_json(attempts), job_id),
                )

        def check():
            with self.db.transaction() as c:
                row = c.execute(
                    "SELECT state FROM astra_jobs WHERE id=?", (job_id,)
                ).fetchone()
                if not row or row["state"] != "running":
                    stop.set()
            if stop.is_set():
                raise Canceled()

        def call(step, prompt, context, clips, schema, limit, validate):
            check()
            with self.db.transaction() as c:
                c.execute("UPDATE astra_jobs SET step=? WHERE id=?", (step, job_id))
            audio = []
            for label, source, start, end, gain in clips:
                check()
                audio.append((label, encode(source, start, end, gain)))
            body = astra.request_body(prompt, context, audio, schema, limit)
            identity = {"protocol": astra.PROTOCOL, "body": body}
            # A/A 对照仍然需要两次独立判断，只有同一轮的中断续跑可以复用。
            if schema is astra.Duel:
                identity["round"] = step
            digest = content_hash(identity)
            with self.db.transaction() as c:
                hit = c.execute(
                    "SELECT value FROM astra_cache WHERE project_id=? AND digest=?",
                    (plan.project_id, digest),
                ).fetchone()
            check()
            reserve = 0.0
            if hit:
                cache = json.loads(hit["value"])
                raw = schema.model_validate(cache["data"])
                usage = cache["usage"]
            else:
                reserve = astra.reserve_usd(body)
                if sum(r["reserved_usd"] for r in attempts) + reserve > budget:
                    raise AstraError(
                        "下一步将超过本次保守预算。已暂停，可调整预算并复用已完成的步骤。"
                    )
                check()
                # 成功回执与已发出的尝试分开保存，超时、拒绝、证据不合格也留下预算痕迹。
                attempt = {"step": step, "reserved_usd": reserve, "verified": False}
                attempts.append(attempt)
                save_attempts(reserve=reserve)
                raw, usage = astra.exchange(client, key, body, schema)
                attempt.update(usage)
                save_attempts()
            if astra.AGGREGATE.search(raw.model_dump_json()):
                raise AstraError("模型返回了综合评分，未采用本次判断。")
            result = validate(raw)
            receipts.append(
                {
                    "step": step,
                    "request_sha256": digest,
                    "reused": bool(hit),
                    "reserved_usd": reserve,
                    **usage,
                }
            )
            with self.db.transaction() as c:
                if not hit:
                    attempt["verified"] = True
                    c.execute(
                        "UPDATE astra_jobs SET attempts=? WHERE id=?",
                        (canonical_json(attempts), job_id),
                    )
                    c.execute(
                        "INSERT OR IGNORE INTO astra_cache VALUES(?,?,?)",
                        (
                            plan.project_id,
                            digest,
                            canonical_json({"data": raw.model_dump(), "usage": usage}),
                        ),
                    )
                c.execute(
                    "UPDATE astra_jobs SET receipts=? WHERE id=?",
                    (canonical_json(receipts), job_id),
                )
            check()
            return result

        state = "succeeded"
        error = None
        result = None
        try:
            for source in plan.sources.values():
                check()
                if file_sha256(source.path) != source.digest:
                    raise AstraError("音频指纹已变更，请重新导入后再试。")
            with httpx.Client(
                timeout=httpx.Timeout(240, connect=15), trust_env=False
            ) as client:
                result = (
                    review(plan, call)
                    if plan.request.mode == "review"
                    else followup(plan, call)
                )
                result.update(
                    protocol=astra.PROTOCOL,
                    model=astra.MODEL,
                    audio_sha256={k: s.digest for k, s in plan.sources.items()},
                )
        except Canceled:
            state = "canceled"
        except AstraError as exc:
            state, error = "failed", str(exc)
        except Exception as exc:
            state, error = (
                "failed",
                f"本地听评未完成（{type(exc).__name__}），未自动重试。",
            )
        finally:
            with self.lock, self.db.transaction() as c:
                canceled = c.execute(
                    "SELECT 1 FROM astra_jobs WHERE id=? AND state='canceling'",
                    (job_id,),
                ).fetchone()
                if stop.is_set() or canceled:
                    state, result, error = "canceled", None, None
                self.active.pop(job_id, None)
                c.execute(
                    """UPDATE astra_jobs SET state=?,result=?,error=? WHERE id=?""",
                    (
                        state,
                        canonical_json(result) if state == "succeeded" else None,
                        error,
                        job_id,
                    ),
                )


def router(studio: Studio) -> APIRouter:
    routes = APIRouter(prefix="/projects/{project_id}/astra")

    @routes.get("/jobs")
    def jobs(project_id: str, request: HttpRequest):
        return private_json(request, {**status(), "jobs": studio.list(project_id)})

    @routes.post("/preview")
    def preview(project_id: str, spec: Request):
        ready = status(needs_audio=spec.mode != "production")
        return {
            **ready,
            **studio.plan(project_id, spec).preview(),
            "remaining_usd": studio.remaining_usd() if ready["ready"] else None,
        }

    @routes.post("/jobs", status_code=202)
    def start(project_id: str, submission: Submission):
        return {"id": studio.start(project_id, submission)}

    @routes.get("/jobs/{job_id}")
    def get(project_id: str, job_id: str, request: HttpRequest, progress: bool = False):
        return private_json(request, studio.get(project_id, job_id, progress=progress))

    @routes.get("/jobs/{job_id}/parts.mid")
    def parts_midi(
        project_id: str, job_id: str, part: Annotated[list[int] | None, Query()] = None
    ):
        result = studio.get(project_id, job_id)["result"]
        selected = sorted(set(part or []))
        if selected:
            if (
                not result
                or selected[0] < 0
                or selected[-1] >= len(result.get("parts", []))
            ):
                raise AstraError("此处没有这个声部。")
            result = {**result, "parts": [result["parts"][i] for i in selected]}
        content = astra_parts.export_midi(result)
        tag = "-".join(str(i + 1) for i in selected) if part else "all"
        name = "合看" if not part else "与".join(p["name"] for p in result["parts"])
        # 模型给出的乐器名不直接拼入文件名或响应头。
        label = "".join(c for c in name if c.isalnum())[:48] or tag
        minutes, ms = divmod(round(result["excerpts"][0]["start_s"] * 1000), 60_000)
        filename = (
            f"混音估计-{label}-{minutes:02d}m{ms // 1000:02d}s{ms % 1000:03d}.mid"
        )
        return Response(
            content,
            media_type="audio/midi",
            headers={
                "Content-Disposition": (
                    f'attachment; filename="parts-{tag}.mid"; '
                    f"filename*=UTF-8''{quote(filename)}"
                ),
                "Cache-Control": "private, no-store",
            },
        )

    @routes.get("/jobs/{job_id}/notes.md")
    def notes(project_id: str, job_id: str):
        job = studio.get(project_id, job_id)
        manifest = studio.db.export_manifest(project_id)
        return Response(
            render_notes(job, manifest),
            media_type="text/markdown",
            headers={
                "Content-Disposition": f'attachment; filename="{job["id"]}.md"',
            },
        )

    @routes.post("/jobs/{job_id}/cancel")
    def cancel(project_id: str, job_id: str):
        studio.cancel(project_id, job_id)
        return studio.get(project_id, job_id)

    return routes
