"""本地听评计划、音频最小化与模型证据校验。此层不决定发布。"""

from __future__ import annotations

import math
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator, model_validator

from . import astra, astra_parts, astra_production
from .astra import AstraError, Schema
from .models import CreativeBriefVersion, ProjectAnalysisReport, ProjectManifest
from .util import canonical_json, content_hash, expand_path

# 一次请求至多 420 秒，按 32 kHz 双声道 16 位约 51 MiB，留出解码余量。
CHUNK_S = 360
MAX_EXCERPT = 60
LISTEN_LIMIT = 4200
MAX_COMPARISON_BYTES = 215_000


class Span(Schema):
    artifact_id: str = Field(min_length=1, max_length=256)
    start_s: float = Field(ge=0)
    end_s: float = Field(gt=0)

    @property
    def duration(self) -> float:
        return self.end_s - self.start_s

    @model_validator(mode="after")
    def bounded(self):
        if not 0 < self.duration <= MAX_EXCERPT + 0.00001:
            raise ValueError("片段须大于 0 秒且不超过 60 秒")
        return self


class Request(Schema):
    mode: Literal["review", "ask", "duel", "production", "parts"] = "review"
    include_production: bool = False
    suno_model: astra_production.SunoModel | None = None
    tracks: list[str] = Field(default_factory=list, max_length=24)
    intent: str = Field(default="", max_length=2000)
    target_brief_id: str | None = None
    reference: Span | None = None
    review_id: str | None = None
    question: str = Field(default="", max_length=1200)
    excerpts: list[Span] = Field(default_factory=list, max_length=4)

    @field_validator("suno_model", mode="before")
    @classmethod
    def canonical_model(cls, value):
        return "v6" if value == "v6.0" else value

    @model_validator(mode="after")
    def check_scope(self):
        if self.include_production or self.mode == "production":
            self.suno_model = self.suno_model or astra_production.DEFAULT_MODEL
        elif self.suno_model is not None:
            raise ValueError("只有生成作曲方案时可以指定 Suno 目标模型")
        if self.mode == "review":
            if not self.tracks or len(set(self.tracks)) != len(self.tracks):
                raise ValueError("请选择候选，不能重复")
            if self.excerpts or self.review_id or self.question:
                raise ValueError("整批听评不接收历史结论或追问")
        elif self.include_production:
            raise ValueError("只有整批听评可以附带制作方案")
        elif self.mode == "parts":
            if (
                not self.review_id
                or self.tracks
                or self.intent
                or self.reference
                or self.target_brief_id
                or self.question
                or len(self.excerpts) != 1
                or not 0.5
                <= self.excerpts[0].duration
                <= astra_parts.MAX_SECONDS + 0.00001
            ):
                raise ValueError(
                    "乐器分谱只接受本轮听评中的一段录音，时长为 0.5 至 30 秒"
                )
        elif self.mode == "production":
            if not self.review_id or any(
                (
                    self.tracks,
                    self.intent,
                    self.reference,
                    self.target_brief_id,
                    self.question,
                    self.excerpts,
                )
            ):
                raise ValueError("补做 Suno 方案只接受完整听评的记录编号")
        else:
            if self.tracks or self.intent or self.reference or self.target_brief_id:
                raise ValueError("复听只能使用明确选择的片段")
            if not self.review_id or not self.excerpts or not self.question.strip():
                raise ValueError("请选择听评、片段并填写问题")
            if self.mode == "duel" and len(self.excerpts) != 2:
                raise ValueError("换序复听需要两段音频")
        return self


@dataclass(frozen=True)
class Source:
    path: Path
    digest: str
    duration: float
    brief: dict
    facts: dict


@dataclass(frozen=True)
class Plan:
    project_id: str
    run_id: str
    request: Request
    sources: dict[str, Source]
    target: dict | None
    history: dict | None
    production_inputs: dict | None = None

    @property
    def labels(self):
        # 不将标题、原始次序、平台编号或谱系传给模型。
        order = sorted(
            self.request.tracks, key=lambda k: content_hash([self.sources[k].digest, k])
        )
        return {f"T{i:02d}": key for i, key in enumerate(order, 1)}

    @property
    def comparison_seconds(self) -> int:
        reference = self.request.reference
        available = CHUNK_S + MAX_EXCERPT - (reference.duration if reference else 0)
        return min(40, int(available / max(len(self.request.tracks), 1)))

    def preview(self) -> dict:
        spec = self.request
        parts = sum(len(chunks(self.sources[k].duration)) for k in spec.tracks)
        seconds = 2 * sum(self.sources[k].duration for k in spec.tracks)
        seconds += sum(
            min(self.comparison_seconds, self.sources[k].duration) for k in spec.tracks
        )
        if spec.reference:
            seconds += spec.reference.duration * (parts + 1)
        seconds += sum(x.duration for x in spec.excerpts) * (
            2 if spec.mode == "duel" else 1
        )
        calls = parts * 2 + 1 if parts else (2 if spec.mode == "duel" else 1)
        cap = (
            parts * 2 * LISTEN_LIMIT + final_limit(len(spec.tracks))
            if parts
            else calls * 2200
        )
        groups = astra_production.batches(self.production_inputs or {})
        if spec.mode == "production":
            calls, cap = 0, 0
        calls += len(groups)
        cap += sum(astra_production.output_limit(len(group)) for group in groups)
        briefs = {k: self.sources[k].brief for k in spec.tracks}
        facts = {k: self.sources[k].facts for k in spec.tracks}
        scope = {
            "protocol": astra.PROTOCOL,
            "model": astra.MODEL,
            "project_id": self.project_id,
            "run_id": self.run_id,
            "request": spec.model_dump(
                exclude=(
                    {"include_production"} if not spec.include_production else set()
                )
                | ({"suno_model"} if not spec.suno_model else set())
            ),
            "sources": {k: v.digest for k, v in self.sources.items()},
            "briefs": briefs,
            "facts": facts,
            "comparison_seconds": self.comparison_seconds,
            "target": self.target,
            "history": self.history,
        }
        if spec.mode == "parts":
            scope["parts_prompt"] = astra_parts.PROMPT
            cap = astra_parts.OUTPUT_LIMIT
        if self.production_inputs:
            scope["production_inputs"] = self.production_inputs
            scope["production_prompt"] = astra_production.prompt_for(spec.suno_model)
            scope["production_version"] = astra_production.PLAN_VERSION
            scope["suno_model"] = spec.suno_model
        return {
            "fingerprint": content_hash(scope),
            "model": astra.MODEL,
            "calls": calls,
            "production_calls": len(groups),
            "suno_model": scope.get("suno_model"),
            "production_inputs": self.production_inputs,
            "reference_plays": parts + 1 if spec.reference else 0,
            "comparison_seconds": self.comparison_seconds if parts else 0,
            "audio_seconds": round(seconds, 2),
            "audio_usd": round(
                seconds * astra.AUDIO_TOKENS_PER_SECOND * astra.INPUT_PRICE / 1e6, 4
            ),
            "max_output_tokens": cap,
            "max_output_usd": round(cap * astra.OUTPUT_PRICE / 1e6, 4),
            "labels": self.labels,
            "target": self.target,
            "briefs": briefs,
            "facts": facts,
            "history": self.history,
        }


def final_limit(n: int) -> int:
    return 4500 + 550 * n


def chunks(duration: float) -> list[tuple[float, float]]:
    count = math.ceil(duration / CHUNK_S)
    edges = [duration * i / count for i in range(count)] + [duration]
    return list(zip(edges[:-1], edges[1:], strict=True))


def brief_data(brief: CreativeBriefVersion) -> dict:
    data = {
        "lyrics": brief.lyrics,
        "style": brief.style,
        "exclude": brief.exclude,
        "duration_intent": brief.duration_intent,
        "requirements": [
            r.model_dump(exclude={"provenance", "id"}) for r in brief.requirements
        ],
    }
    if len(canonical_json(data)) > 40000:
        raise AstraError("单份歌词和创作要求超过 4 万字符，请缩小内容后再评。")
    return data


def prepare(
    manifest: ProjectManifest,
    report: ProjectAnalysisReport,
    request: Request,
    roots: tuple[Path, ...],
    previous: dict | None = None,
) -> Plan:
    if report.project_id != manifest.project_id:
        raise AstraError("项目与分析记录不匹配。")
    artifacts = {a.id: a for a in manifest.artifacts}
    metrics = {m.artifact_id: m for m in report.audio_metrics}
    briefs = {b.id: b for b in manifest.briefs}
    events = {e.id: e.brief_id for e in manifest.generation_events}
    takes = {t.id: events[t.generation_event_id] for t in manifest.takes}
    target = None
    if request.target_brief_id:
        if request.target_brief_id not in briefs:
            raise AstraError("共同目标不属于本项目。")
        target = brief_data(briefs[request.target_brief_id])
    sources = {}
    history = None
    if request.mode != "review":
        if not previous or previous.get("mode") != "review":
            raise AstraError("请先完成本项目的独立听评。")
        ref = previous.get("reference")
        labels = {}
        for i, span in enumerate(request.excerpts):
            track = previous["tracks"].get(span.artifact_id)
            if track:
                label = track["label"]
            elif (
                ref
                and ref["artifact_id"] == span.artifact_id
                and ref["start_s"] <= span.start_s
                and span.end_s <= ref["end_s"]
            ):
                label = "参考段"
            else:
                raise AstraError("复听范围仅限本轮候选和已选定的参考区间。")
            labels[chr(65 + i)] = label
        if request.mode == "ask":
            history = {
                "headline": previous["verdict"]["headline"],
                "reasoning": previous["verdict"]["reasoning"],
                "intent": previous["intent"],
                "excerpt_labels": labels,
                "prior_edits": [
                    {k: edit[k] for k in ("track", "change", "protect")}
                    for edit in previous["verdict"]["edits"]
                    if edit["track"] in labels.values()
                ],
            }
            if "参考段" in labels.values():
                history["reference_insight"] = previous["verdict"]["reference_insight"]
    windows = [*request.excerpts] + ([request.reference] if request.reference else [])
    for key in dict.fromkeys([*request.tracks, *(s.artifact_id for s in windows)]):
        a = artifacts.get(key)
        if not a or not a.local_path or not a.file_sha256:
            raise AstraError("候选不存在或缺少已核验的本地音频。")
        role = a.raw_payload.get("analysis_role")
        if role == "lineage_only" or (
            key in request.tracks and role == "reference_only"
        ):
            raise AstraError("仅作参考或溯源的文件不能作为评选候选。")
        path = expand_path(a.local_path)
        if not any(path.is_relative_to(root) for root in roots) or not path.is_file():
            raise AstraError("音频不在当前可信媒体目录内或不可用。")
        if previous and a.file_sha256 != previous["audio_sha256"].get(key):
            raise AstraError("音频与上一轮记录不符，需重新听评。")
        metric = metrics.get(key)
        duration = a.measured_file_duration_s
        if not duration or not 0 < duration <= 1800:
            raise AstraError("缺少可靠音频时长，或时长超出 30 分钟。")
        for window in windows:
            if window.artifact_id != key:
                continue
            if window.end_s > duration + 0.002:
                raise AstraError("片段超出实际音频时长。")
            if role == "reference_only" and not any(
                r.source_artifact_id == key
                and r.start_s <= window.start_s
                and r.end_s >= window.end_s
                for r in manifest.references
            ):
                raise AstraError("参考片段超出已登记范围。")
        facts = {}
        brief = {}
        if key in request.tracks:
            if not metric or abs(metric.measured_file_duration_s - duration) > 0.002:
                raise AstraError("请先运行包含该候选的本地分析。")
            facts = {
                "duration_s": duration,
                "ending": metric.ending.classification,
                "integrated_lufs": metric.integrated_lufs,
                "acquisition_degraded": metric.acquisition_degraded,
                "trailing_silence_s": metric.trailing_silence_s,
                "peak_dbfs": metric.peak_dbfs,
                "clipped_sample_ratio": metric.clipped_sample_ratio,
                "approximate_lra_lu": metric.approximate_lra_lu,
            }
            if a.raw_payload.get("comparison_source_id"):
                facts["comparison_baseline"] = True
            brief = brief_data(briefs[takes[a.take_id]])
            if len(canonical_json([brief, target]).encode()) > 180_000:
                raise AstraError("原要求与共同目标合计过长，请先缩短文本再听评。")
        if request.mode == "duel":
            if not metric or metric.integrated_lufs is None:
                raise AstraError("两条音频都需要有效的本地响度测量。")
            facts = {"integrated_lufs": metric.integrated_lufs}
        sources[key] = Source(path, a.file_sha256, duration, brief, facts)
    if request.mode == "parts":
        excerpt = request.excerpts[0]
        history = astra_parts.candidates(
            sources[excerpt.artifact_id].path, excerpt.start_s, excerpt.end_s
        )
    plan = Plan(manifest.project_id, report.run.id, request, sources, target, history)
    if request.mode != "production" and not request.include_production:
        return plan

    labels = plan.labels
    target_id = request.target_brief_id
    if request.mode == "production":
        labels = {v["label"]: k for k, v in previous["tracks"].items()}
        target_id = previous["target_brief_id"]
        history = astra_production.evidence(previous)

    event_by_id = {e.id: e for e in manifest.generation_events}
    take_events = {t.id: event_by_id[t.generation_event_id] for t in manifest.takes}
    inputs = {}
    for label, key in labels.items():
        artifact = artifacts.get(key)
        if (
            not artifact
            or artifact.take_id not in take_events
            or artifact.raw_payload.get("analysis_role")
            in {"lineage_only", "reference_only"}
            or (previous and artifact.file_sha256 != previous["tracks"][key]["sha256"])
        ):
            raise AstraError("候选与原听评不一致，不能沿用旧笔记。")
        event = take_events[artifact.take_id]
        brief_id = target_id or event.brief_id
        if brief_id not in briefs or event.brief_id not in briefs:
            raise AstraError("原听评使用的创作要求已不可用。")
        inputs[label] = {
            "artifact_id": key,
            "brief_id": brief_id,
            "brief": brief_data(briefs[brief_id]),
            "recorded": astra_production.recorded_sliders(
                briefs[event.brief_id], event
            ),
        }
    if history:
        for group in astra_production.batches(inputs):
            astra_production.payload(history, inputs, group, request.suno_model)
    return Plan(
        manifest.project_id, report.run.id, request, sources, target, history, inputs
    )


def encode(source: Source, start: float, end: float, gain: float = 0) -> bytes:
    """以同一打开的文件校验并转码，绝不在原件上写入；禁止附带封面/字幕/标签。"""
    import hashlib

    try:
        with source.path.open("rb") as media:
            if hashlib.file_digest(media, "sha256").hexdigest() != source.digest:
                raise AstraError("本地文件已变更，停止发送。请重新导入。")
            media.seek(0)
            command = [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-protocol_whitelist",
                "file,pipe,fd",
                "-format_whitelist",
                "wav,flac,mp3,mov,ogg,aac,matroska,webm,aiff",
                "-i",
                f"/dev/fd/{media.fileno()}",
                "-ss",
                f"{start:.6f}",
                "-t",
                f"{end - start:.6f}",
                "-map",
                "0:a:0",
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-vn",
                "-sn",
                "-dn",
                "-ac",
                "2",
                "-ar",
                "32000",
                "-af",
                f"volume={gain:.4f}dB",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "192k",
                "-id3v2_version",
                "0",
                "-write_xing",
                "0",
                "-f",
                "mp3",
                "pipe:1",
            ]
            raw = subprocess.run(
                command,
                capture_output=True,
                timeout=120,
                check=True,
                pass_fds=(media.fileno(),),
            ).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise AstraError(
            "未能生成去标签试听副本，请检查 FFmpeg 和音频可读性。"
        ) from exc
    if not raw or abs(len(raw) / 24000 - (end - start)) > 0.35:
        raise AstraError("试听副本时长与所选区间不符，已停止发送。")
    return raw


def timed(
    reading: astra.FirstListen | astra.Revisit, start: float, end: float, label: str
) -> dict:
    data = reading.model_dump()
    for i, m in enumerate(data["moments"], 1):
        # 发送的片段时长保留六位小数，取回后将末端的舍入误差截到原曲范围。
        if 0 < m["end_s"] - (end - start) <= 1e-6:
            m["end_s"] = end - start
        if not 0 < m["end_s"] - m["start_s"] <= 30 or m["end_s"] > end - start:
            raise AstraError("模型返回的片段超出试听范围或时序无效，该次结果未被采纳。")
        m.update(
            id=f"{label}.{i}", start_s=start + m["start_s"], end_s=start + m["end_s"]
        )
    if match := data.get("reference_match"):
        number = match.pop("moment_number")
        if number and number > len(data["moments"]):
            raise AstraError("参考对照引用了不存在的候选片段。")
        match["moment"] = data["moments"][number - 1]["id"] if number else None
    return {"start_s": start, "end_s": end, **data}


def validate_verdict(verdict: astra.Verdict, notes: dict, has_reference: bool) -> None:
    choices = verdict.choices
    roles = [c.role for c in choices]
    if (
        sorted(c.track for c in choices) != sorted(notes)
        or roles.count("first") != int(verdict.decision == "recommend")
        or roles.count("alternate") > int(verdict.decision == "recommend")
        or (verdict.musical_favorite and verdict.musical_favorite not in notes)
        or bool(verdict.reference_insight) != has_reference
    ):
        raise AstraError("选版结果缺项、重复或与评选范围不一致。")
    ids = {
        label: {
            m["id"]
            for stage in ("first", "revisit")
            for part in item[stage]
            for m in part["moments"]
        }
        for label, item in notes.items()
    }
    if any(not set(c.evidence) <= ids[c.track] for c in choices) or any(
        e.moment not in ids.get(e.track, set()) for e in verdict.edits
    ):
        raise AstraError("模型引用了其他版本或不存在的片段，未接受选版结果。")


def comparison_excerpt(item: dict, duration: float, limit: int) -> dict:
    """有可信的参考对应位置时优先原位复听，否则只用首听亮点。"""
    matches = []
    for part in item["revisit"]:
        match = part.get("reference_match")
        if match and match["moment"] and match["confidence"] != "low":
            point = next(m for m in part["moments"] if m["id"] == match["moment"])
            matches.append((match["confidence"], point))
    if matches:
        _, point = max(matches, key=lambda x: x[0] == "high")
    else:
        moments = [m for part in item["first"] for m in part["moments"]]
        point = next((m for m in moments if m["kind"] == "highlight"), moments[0])
    midpoint = (point["start_s"] + point["end_s"]) / 2
    start = max(0, min(duration - limit, midpoint - limit / 2))
    return {
        "start_s": start,
        "end_s": min(duration, start + limit),
        "moment": point["id"],
        "basis": "reference" if matches else "first_listen",
    }


def _abridge(item: dict, width: int, count: int) -> dict:
    """只缩短最后一次请求的引文。每个片段两遍都保留，选中位置优先。"""

    def shorten(text):
        return text if len(text) <= width else text[:width] + "…"

    featured = item["excerpt"]["moment"]
    notes = {"excerpt": item["excerpt"], "first": [], "revisit": []}
    for stage, fields in (
        ("first", ("character", "melody_hook", "emotional_effect")),
        ("revisit", ("intent_fit", "lyric_delivery", "readiness", "uncertainty")),
    ):
        for part in item[stage]:
            points = sorted(
                part["moments"],
                key=lambda m: (m["id"] != featured, m["kind"] != "risk"),
            )
            notes[stage].append(
                {
                    "start_s": part["start_s"],
                    "end_s": part["end_s"],
                    **{field: shorten(part[field]) for field in fields},
                    "moments": [
                        {
                            **m,
                            **{
                                k: shorten(m[k])
                                for k in ("section", "heard", "interpretation")
                            },
                        }
                        for m in points[:count]
                    ],
                }
            )
    return notes


def fit_comparison(context: dict) -> dict:
    if len(canonical_json(context).encode()) <= MAX_COMPARISON_BYTES:
        return context
    # 完整目标在每次复听中已经逐项核对。批次很大时保留每版、每段的两遍摘要及证据。
    brief = context.get("common_target")
    if len(canonical_json(brief).encode()) > 32_000:
        brief = None
    for width, count in ((240, 3), (150, 2), (90, 1), (50, 1), (24, 1), (12, 1)):
        reduced = {
            **context,
            "common_target": brief,
            "tracks": {
                label: _abridge(item, width, count)
                for label, item in context["tracks"].items()
            },
        }
        if len(canonical_json(reduced).encode()) <= MAX_COMPARISON_BYTES:
            return reduced
    raise AstraError("整组笔记过长，请减少候选重新预览。已校验的听评可以复用。")


def review(plan: Plan, call) -> dict:
    """所有首听都独立于创作要求。所有复听都先于批次决策。"""
    request = plan.request
    notes = {label: {"first": [], "revisit": []} for label in plan.labels}
    reference = []
    if r := request.reference:
        reference.append(
            ("参考片段（不参选）", plan.sources[r.artifact_id], r.start_s, r.end_s, 0)
        )
    for stage, prompt, schema in (
        ("first", astra.FIRST, astra.FirstListen),
        (
            "revisit",
            astra.WITH_REFERENCE if reference else astra.REVISIT,
            astra.ReferenceRevisit if reference else astra.Revisit,
        ),
    ):
        for label, key in plan.labels.items():
            source = plan.sources[key]
            intervals = chunks(source.duration)
            for i, (start, end) in enumerate(intervals):
                context = {
                    "duration_s": round(end - start, 6),
                    "part": i + 1,
                    "parts": len(intervals),
                }
                clips = [("当前片段", source, start, end, 0)]
                if stage == "revisit":
                    clips.extend(reference)
                    context.update(
                        brief=source.brief,
                        common_target=plan.target,
                        artist_direction=request.intent,
                        local_measurements={
                            k: v
                            for k, v in source.facts.items()
                            if k != "comparison_baseline"
                        },
                        original_start_s=start,
                        initial_notes=notes[label]["first"][i],
                    )
                name = "匿名初听" if stage == "first" else "对照复听"

                def checked(
                    result, start=start, end=end, name=f"{label}.{stage}.{i + 1}"
                ):
                    return timed(result, start, end, name)

                part = call(
                    f"{name} · {label} · {i + 1}/{len(intervals)}",
                    prompt,
                    context,
                    clips,
                    schema,
                    LISTEN_LIMIT,
                    checked,
                )
                notes[label][stage].append(part)
    clips = []
    for label, key in plan.labels.items():
        source = plan.sources[key]
        excerpt = comparison_excerpt(
            notes[label], source.duration, plan.comparison_seconds
        )
        notes[label]["excerpt"] = excerpt
        clips.append(
            (f"{label} 重点片段", source, excerpt["start_s"], excerpt["end_s"], 0)
        )
    clips.extend(reference)
    context = {
        "tracks": notes,
        "artist_direction": request.intent,
        "has_reference": bool(request.reference),
        "has_common_target": bool(plan.target),
        "common_target": plan.target,
        "different_briefs": len(
            {content_hash(plan.sources[k].brief) for k in request.tracks}
        )
        > 1,
    }

    def checked_verdict(result):
        validate_verdict(result, context["tracks"], bool(request.reference))
        return result.model_dump()

    prompt = astra.COMPARE
    for label, key in plan.labels.items():
        if plan.sources[key].facts.get("comparison_baseline"):
            context["baseline"] = label
            prompt += (
                "\n本轮是修改复核。baseline 是原版，其他是修改版。比较实际改善、退步和"
                "原版亮点的保留情况；无法对应的地方明确说明。给出保留或回退的理由。"
                "不要假定新版更好，也不要推断是用什么操作生成的。"
            )
            break
    context = fit_comparison(context)
    condensed = context["tracks"] is not notes
    if condensed:
        prompt += (
            "\n本批量较大。笔记覆盖每段的两遍听评，但只保留摘录及部分时间点。"
            "省略号处不能补写，未提及不等于没有问题。只引用当前实际提供的 moment ID。"
        )
    verdict = call(
        "整组选版与修改建议",
        prompt,
        context,
        clips,
        astra.Verdict,
        final_limit(len(notes)),
        checked_verdict,
    )
    tracks = {
        key: {
            "label": label,
            "sha256": plan.sources[key].digest,
            "local": plan.sources[key].facts,
            **notes[label],
        }
        for label, key in plan.labels.items()
    }
    result = {
        "mode": "review",
        "notes_condensed": condensed,
        "tracks": tracks,
        "intent": request.intent,
        "target_brief_id": request.target_brief_id,
        "reference": request.reference.model_dump() if request.reference else None,
        "verdict": verdict,
    }
    if plan.production_inputs:
        try:
            result["production"] = astra_production.produce(
                astra_production.evidence(result),
                plan.production_inputs,
                call,
                request.suno_model,
            )
        except AstraError as exc:
            # 选版已经通过校验，附加步骤失败不能抹去这次听评。
            result["production_error"] = str(exc)
    return result


def followup(plan: Plan, call) -> dict:
    spec = plan.request
    if spec.mode == "production":
        return {
            "mode": spec.mode,
            "review_id": spec.review_id,
            "production": astra_production.produce(
                plan.history, plan.production_inputs, call, spec.suno_model
            ),
        }
    clips = [
        (chr(65 + i), plan.sources[s.artifact_id], s.start_s, s.end_s, 0)
        for i, s in enumerate(spec.excerpts)
    ]
    base = {
        "mode": spec.mode,
        "review_id": spec.review_id,
        "question": spec.question,
        "excerpts": [s.model_dump() for s in spec.excerpts],
    }
    if spec.mode == "parts":
        segment = spec.excerpts[0]
        ensemble = call(
            "听辨乐器与声部",
            astra_parts.PROMPT,
            plan.history,
            clips,
            astra_parts.Ensemble,
            astra_parts.OUTPUT_LIMIT,
            lambda raw: astra_parts.resolve(
                raw, plan.history, segment.start_s, segment.end_s
            ),
        )
        return {**base, **ensemble}
    if spec.mode == "ask":

        def checked_answer(result):
            if not set(result.evidence) <= {clip[0] for clip in clips}:
                raise AstraError("追问引用了未发送的片段。")
            return result.model_dump()

        answer = call(
            "带着问题复听",
            astra.ASK,
            {"question": spec.question, "summary": plan.history},
            clips,
            astra.Answer,
            2200,
            checked_answer,
        )
        return {**base, "answer": answer}
    # 两次互相隔离的听辨，不发送曲名、旧评价或歌曲的先后身份。
    levels = [s.facts["integrated_lufs"] for _, s, *_ in clips]
    if not all(math.isfinite(value) for value in levels):
        raise AstraError("缺少可用的响度测量。")
    gains = [min(levels) - v for v in levels]
    rounds = []
    for order in ((0, 1), (1, 0)):
        pair = [
            (name, *clips[i][1:4], gains[i])
            for name, i in zip(("A", "B"), order, strict=True)
        ]
        vote = call(
            f"匿名换序复听 · {len(rounds) + 1}/2",
            astra.DUEL,
            {"focus": spec.question},
            pair,
            astra.Duel,
            2200,
            lambda result: result.model_dump(),
        )
        choice = vote["preferred"] if vote["comparable"] else "uncertain"
        if choice in ("A", "B"):
            choice = "AB"[order["AB".index(choice)]]
        rounds.append({**vote, "canonical": choice})
    consensus = rounds[0]["canonical"]
    if (
        rounds[1]["canonical"] != consensus
        or spec.excerpts[0] == spec.excerpts[1]
        and consensus != "tie"
    ):
        consensus = "uncertain"
    return {**base, "rounds": rounds, "consensus": consensus, "gain_db": gains}
