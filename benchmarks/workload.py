"""本机复跑一个已有项目。只读源库，输出不包含录音、曲名、文件路径或备注。"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import math
import re
import resource
import shutil
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, closing
from pathlib import Path
from urllib.parse import quote

CASES = ("analysis", "api", "replace", "blind", "score")


def peak_rss() -> int:
    size = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return size if sys.platform == "darwin" else size * 1024


def footprint(root: Path) -> int:
    # 实际增加的文件内容字节。硬链接只算一次，忽略目录与文件系统分配粒度。
    sizes = {}
    for f in root.rglob("*"):
        if f.is_file():
            info = f.stat()
            sizes[info.st_dev, info.st_ino] = info.st_size
    return sum(sizes.values())


def report_digest(report) -> str:
    """比较整份结论，包括差异区间。仅消除随机标识、版本、运行时间和浮点尾差。"""
    data = report.model_dump(
        mode="json",
        exclude={"run": {"started_at", "completed_at", "tool_version"}},
    )
    ids = {}

    def normalize(value):
        if isinstance(value, float):
            return round(value, 7)
        if isinstance(value, str):
            return re.sub(
                r"(run|defect|comparison)_[a-f0-9]{32}",
                lambda m: ids.setdefault(m[0], f"{m[1]}_{len(ids)}"),
                value,
            )
        if isinstance(value, dict):
            return {k: normalize(v) for k, v in value.items()}
        if isinstance(value, list):
            return [normalize(v) for v in value]
        return value

    return hashlib.sha256(
        json.dumps(normalize(data), sort_keys=True).encode()
    ).hexdigest()


def run(args, root: Path, stack: ExitStack) -> dict:
    from songeval import listening, note_trace
    from songeval.analyzer import ProjectAnalyzer
    from songeval.db import Database
    from songeval.models import StoredAnalysisReport

    snapshot = root / "bench.sqlite"
    with (
        closing(
            sqlite3.connect(args.db.resolve().as_uri() + "?mode=ro", uri=True)
        ) as db,
        closing(sqlite3.connect(snapshot)) as dst,
    ):
        db.backup(dst)
    with Database(snapshot) as local:
        manifest = local.export_manifest(args.project)
        records = local.list(StoredAnalysisReport, args.project)

    paths = {a.id: a.local_path for a in manifest.artifacts if a.local_path}
    if not paths or not all(Path(f).is_file() for f in paths.values()):
        raise ValueError("需要本机可读的真实录音，不能把跳过的分析记作提速")
    audio_seconds = sum(a.measured_file_duration_s or 0 for a in manifest.artifacts)
    if args.case == "blind":
        if not records:
            raise ValueError("需要至少一份已保存的分析报告")
        pairs = max(records, key=lambda x: x.created_at).report.comparisons
    clips = root / "media"
    if args.case == "api":
        import httpx

        from songeval.api import create_app

        # 仅 ASGI 请求，不启动 lifespan，避免恢复快照中排队的导入或付费任务。
        app = create_app(
            snapshot,
            media_dir=clips,
            library_roots=tuple({Path(p).resolve().parent for p in paths.values()}),
            extra_allowed_hosts=("testserver",),
        )
        stack.callback(app.state.database.close)
        loop = stack.enter_context(asyncio.Runner())
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
            headers={"Accept-Encoding": "gzip"},
            trust_env=False,
        )
        stack.callback(lambda: loop.run(client.aclose()))
        url = f"/projects/{quote(args.project, safe='')}/analysis?compact=true"
    if args.case == "score":
        windows = []
        for artifact in manifest.artifacts:
            if not artifact.local_path or not artifact.measured_file_duration_s:
                continue
            pages = math.ceil(artifact.measured_file_duration_s / note_trace.WINDOW)
            for page in sorted({0, pages // 2, pages - 1}):
                windows.append((Path(artifact.local_path), page))
        if not windows:
            raise ValueError("至少需要一份已记录时长的本地录音")
    if args.case == "replace":
        track = ProjectAnalyzer(manifest).candidates[0]
        index = manifest.artifacts.index(track)
        source = Path(track.local_path)
    previous_run_ids = set()
    out = {"files": len(paths), "seconds": round(audio_seconds, 2), "runs": []}
    hashes = set()
    for iteration in range(args.repeat):
        if args.case == "replace" and iteration:
            # 仅替换一条的文件身份，复制不计时。音频相同便于对比每轮完整报告。
            new_path = root / f"track-{iteration}{source.suffix}"
            shutil.copyfile(source, new_path)
            manifest.artifacts[index] = track.model_copy(
                update={"local_path": str(new_path)}
            )
        used = footprint(clips)
        start = time.perf_counter()
        cpu = time.process_time()
        if args.case == "score":
            scores = [note_trace.read_window(path, page) for path, page in windows]
        elif args.case == "api":
            response = loop.run(client.post(url, json={"review": None}))
            response.raise_for_status()
            payload = response.json()
        elif args.case != "blind":
            report = ProjectAnalyzer(manifest).analyze()
        else:
            session = listening.build_blind_session(
                project_id=args.project,
                comparisons=pairs,
                artifact_paths=paths,
                max_hotspots_per_pair=1,
            )
            if hasattr(listening, "prepare_blind_media"):
                media = listening.prepare_blind_media(session, clips / "pool")
            else:
                media = listening.materialize_blind_media(
                    session, clips / session.session.id
                )
        cpu = time.process_time() - cpu
        elapsed = time.perf_counter() - start
        row = {
            "wall_ms": round(elapsed * 1000, 3),
            "cpu_ms": round(cpu * 1000, 3),
            "rss_peak_bytes": peak_rss(),
            "media_added_bytes": footprint(clips) - used,
        }
        out["runs"].append(row)
        if args.case == "api":
            row["response_bytes"] = int(response.headers["content-length"])
            report = app.state.database.require(
                StoredAnalysisReport, payload["run"]["id"]
            ).report
            assert report.recommendation.status == payload["recommendation"]["status"]
        if args.case == "score":
            out["windows"] = len(scores)
            out["notes"] = sum(len(s["notes"]) for s in scores)
            digest = hashlib.sha256(
                json.dumps(scores, default=vars, sort_keys=True).encode()
            ).hexdigest()
        elif args.case != "blind":
            assert len(report.audio_metrics) == len(paths)
            out["pairs"] = len(report.comparisons)
            assert all(m.analysis_run_id == report.run.id for m in report.audio_metrics)
            assert report.run.id not in previous_run_ids
            previous_run_ids.add(report.run.id)
            digest = report_digest(report)
        else:
            assert len(media) == 2 * len(session.session.trials)
            out["trials"] = len(session.session.trials)
            # 忽略每轮随机的题序和代号，比对整轮 WAV 文件，包含重复次数。
            values = sorted(
                hashlib.sha256(path.read_bytes()).hexdigest() for path in media.values()
            )
            digest = hashlib.sha256("".join(values).encode()).hexdigest()
        hashes.add(digest)
    if len(hashes) != 1:
        raise RuntimeError("重复运行得到不同结果")
    out["output_digest"] = hashes.pop()
    out["repeat_median"] = {
        key: statistics.median(row[key] for row in out["runs"][1:])
        for key in out["runs"][0]
        if key != "rss_peak_bytes"
    }
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument(
        "--case",
        choices=[*CASES, "all"],
        default="all",
    )
    parser.add_argument("--repeat", type=int, default=4)
    args = parser.parse_args()
    if args.repeat < 2:
        parser.error("至少需要初次和重复两轮")
    if args.case == "all":
        results = {}
        for case in CASES:
            # 独立进程取峰值，防止上一次的内存高水位污染下一项。
            output = subprocess.check_output(
                [sys.executable, __file__, *sys.argv[1:], "--case", case]
            )
            results[case] = json.loads(output)
    else:
        with (
            tempfile.TemporaryDirectory(prefix="song-eval-bench-") as root,
            ExitStack() as stack,
        ):
            results = run(args, Path(root), stack)
    print(json.dumps(results, ensure_ascii=False))


if __name__ == "__main__":
    main()
