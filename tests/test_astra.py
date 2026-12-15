"""Astra 协议与本地工作流。使用合成 WAV 和进程内假响应，永不访问付费服务。"""

from __future__ import annotations

import base64
import json
import subprocess
import threading
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from songeval import astra
from songeval.analyzer import ProjectAnalyzer
from songeval.api import create_app
from songeval.astra_review import (
    Request,
    Source,
    Span,
    chunks,
    encode,
    fit_comparison,
    prepare,
    timed,
    validate_verdict,
)
from songeval.db import Database
from songeval.importers import build_local_project
from songeval.models import ReferenceSegment, StoredAnalysisReport
from songeval.util import file_sha256

BASE = "/projects/suite/astra"
TEST_KEY = "astra-unit-test-only"
MOMENT = {
    "start_s": 1.2,
    "end_s": 3.5,
    "section": "副歌第一次",
    "kind": "highlight",
    "heard": "音高上扬",
    "interpretation": "带动下一句",
    "confidence": "medium",
}
FIRST = {
    "character": "安静",
    "melody_hook": "重复",
    "vocal_delivery": "没有人声",
    "arrangement_arc": "起伏明显",
    "emotional_effect": "平静",
    "moments": [MOMENT],
    "uncertainty": "短片不足以判断",
}
REVISIT = {
    "intent_fit": "部分贴合",
    "lyric_delivery": "不能确认",
    "readiness": "需复核",
    "distinctive": "较亮",
    "corrections": "未听到歌词",
    "moments": [MOMENT],
    "uncertainty": "需复听",
}
DUEL = {"preferred": "A", "comparable": True, "reason": "这一段更自然"}
ANSWER = {
    "answer": "不急着改",
    "evidence": ["A"],
    "uncertainty": "保留意见",
    "next_step": "再听末句",
}


def verdict(labels, reference=False):
    return {
        "decision": "recommend",
        "headline": "只用一版",
        "reasoning": "可听取舍",
        "musical_favorite": labels[0],
        "choices": [
            {
                "track": label,
                "role": "first" if i == 0 else "keep",
                "reason": "过渡自然",
                "tradeoff": "不够厚实",
                "evidence": [f"{label}.revisit.1.1"],
            }
            for i, label in enumerate(labels)
        ],
        "edits": [
            {
                "track": labels[0],
                "moment": f"{labels[0]}.first.1.1",
                "operation": "replace_section",
                "change": "收掉尾音",
                "protect": "开头",
                "prompt": "Keep the first phrase",
                "check_after": "若跑调则回退",
            }
        ],
        "reference_insight": "借鉴停顿" if reference else None,
        "shared_problem": None,
        "uncertainty": "建议回听",
    }


def suno_plan(data):
    return {
        "songs": [
            {
                "track": label,
                "moment": track["moments"][0]["id"],
                "action": "revise",
                "priority": "副歌开头暂缓一个弱拍",
                "protect": "前句收尾",
                "melody": "保留上行动机，末尾级进下行",
                "phrasing": "第二句弱起",
                "arrangement": "副歌让出低音",
                "recipe": {
                    "styles": "Solo piano, a rising motif with a soft pickup.",
                    "exclude": "percussion",
                    "lyrics_direction": "保持原词",
                    "production_cue": None
                    if data["suno_model"] == "v6"
                    else "[Chorus: ease the guitar under the lead]",
                    "midi_direction": "如已有 MIDI，使用副歌动机"
                    if data["suno_model"] == "v6.1"
                    else None,
                    "section_prompt": "Keep the melody, let the phrase breathe.",
                    "weirdness": 30,
                    "weirdness_reason": "先留住原旋律动机",
                    "style_influence": 80,
                    "style_reason": "突出稀疏伴奏",
                    "variety": "0",
                    "vocal_gender": None,
                    "duration_s": None,
                    "setup_reason": "便于比较",
                    "experiment": {
                        "field": "Weirdness",
                        "alternative": 40,
                        "listen_for": "副歌衔接是否更自然",
                        "rollback": "丢掉旋律则放弃",
                    },
                },
            }
            for label, track in data["tracks"].items()
        ]
    }


def envelope(data):
    return {
        "model": astra.MODEL,
        "status": "completed",
        "output": [
            {"type": "reasoning"},
            {
                "type": "message",
                "content": [{"type": "output_text", "text": json.dumps(data)}],
            },
        ],
        "usage": {
            "input_tokens": 80,
            "output_tokens": 12,
            "input_tokens_details": {"cached_tokens": 4, "cache_write_tokens": 3},
        },
    }


def metadata(body):
    return json.loads(body["input"][0]["content"][0]["text"])


def audio(body):
    return [
        base64.b64decode(c["audio_url"].split(",", 1)[1], validate=True)
        for c in body["input"][0]["content"]
        if c["type"] == "input_audio"
    ]


class Provider:
    def __init__(self):
        self.calls = []
        self.replace = None

    def respond(self, request):
        assert str(request.url) == astra.ENDPOINT
        assert request.headers["Authorization"] == f"Bearer {TEST_KEY}"
        body = json.loads(request.content)
        self.calls.append(body)
        stage = body["text"]["format"]["name"]
        data = metadata(body)
        if stage == "Verdict":
            result = verdict(sorted(data["tracks"]), data["has_reference"])
        elif stage == "SunoPlan":
            result = suno_plan(data)
        elif stage == "Ensemble":
            result = {
                "parts": [
                    {
                        "name": "弦乐",
                        "confidence": "medium",
                        "timbre": "起音平滑",
                        "note_ids": [1],
                    }
                ],
                "uncertainty": "音色重叠，需核实",
            }
        else:
            result = {
                "FirstListen": FIRST,
                "Revisit": REVISIT,
                "ReferenceRevisit": {
                    **REVISIT,
                    "reference_match": {
                        "moment_number": 1,
                        "retained": "保持两拍",
                        "difference": "收得更早",
                        "confidence": "medium",
                    },
                },
                "Answer": ANSWER,
                "Duel": DUEL,
            }[stage]
        if self.replace:
            result = self.replace(stage, result)
        return httpx.Response(200, json=envelope(result))


@pytest.fixture
def provider(monkeypatch):
    monkeypatch.delenv("SONG_EVAL_ASTRA_LIMIT_USD", raising=False)
    monkeypatch.delenv("SONG_EVAL_ASTRA_API_KEY_FILE", raising=False)
    monkeypatch.setenv("SONG_EVAL_ASTRA_API_KEY", TEST_KEY)
    monkeypatch.setenv("SONG_EVAL_LLM_BASE_URL", "https://wrong.invalid")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://wrong.invalid")
    fake = Provider()
    monkeypatch.setattr(
        httpx.HTTPTransport, "handle_request", lambda _, request: fake.respond(request)
    )
    return fake


@pytest.fixture
def tracks(tmp_path, tone_a, tone_b):
    manifest = build_local_project(
        [tone_a, tone_b],
        title="私密标题",
        project_id="suite",
        media_dir=tmp_path / "song-eval-media",
        lyrics="仅在复听时给出",
        style="古典钢琴",
    ).manifest
    report = ProjectAnalyzer(manifest).analyze()
    with Database(tmp_path / "suite.db") as db:
        db.import_manifest(manifest)
        db.save(
            StoredAnalysisReport(id=report.run.id, project_id="suite", report=report)
        )
    return manifest, report


@pytest.fixture
def client(tmp_path, tracks, provider):
    app = create_app(tmp_path / "suite.db", extra_allowed_hosts=("testserver",))
    with TestClient(app) as c:
        yield c


@pytest.fixture
def spec(tracks):
    m, _ = tracks
    return {
        "tracks": [a.id for a in m.artifacts],
        "intent": "创作者要求保留细微的换气",
        "target_brief_id": m.briefs[0].id,
        "reference": {"artifact_id": m.artifacts[0].id, "start_s": 0.4, "end_s": 1.7},
    }


def payload(client, spec, **overrides):
    preview = client.post(BASE + "/preview", json=spec)
    assert preview.is_success, preview.text
    return {
        "request": spec,
        "confirm_audio_and_cost": True,
        "budget_usd": 10,
        "fingerprint": preview.json()["fingerprint"],
        **overrides,
    }


def submit(client, spec, **kwargs):
    response = client.post(BASE + "/jobs", json=payload(client, spec, **kwargs))
    assert response.status_code == 202, response.text
    return response.json()["id"]


def wait(client, job_id, expected="succeeded"):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        r = client.get(f"{BASE}/jobs/{job_id}")
        assert r.status_code == 200
        job = r.json()
        if job["state"] not in ("running", "canceling"):
            assert job["state"] == expected, (job["step"], job["error"])
            return job
        time.sleep(0.012)
    pytest.fail("听评任务超时")


def test_review_is_independent_native_audio_with_bounded_reference(
    client, spec, provider
):
    before = client.get("/projects/suite/workspace-context").json()
    preview = client.post(BASE + "/preview", json=spec).json()
    assert preview["ready"] and preview["model"] == "gpt-6.3-astra"
    assert preview["calls"] == 5 and preview["audio_seconds"] == 51.9
    assert not provider.calls
    job = wait(client, submit(client, spec))
    assert job["budget_usd"] == 10
    assert len(job["receipts"]) == len(job["attempts"]) == 5
    assert all(x["verified"] for x in job["attempts"])
    assert job["receipts"][0]["cached_tokens"] == 4
    assert job["result"]["verdict"]["reference_insight"] == "借鉴停顿"
    assert job["result"]["model"] == astra.MODEL
    assert all(not r["reused"] for r in job["receipts"])
    assert TEST_KEY not in str(job) and "base64," not in str(job)
    assert [c["text"]["format"]["name"] for c in provider.calls] == [
        "FirstListen",
        "FirstListen",
        "ReferenceRevisit",
        "ReferenceRevisit",
        "Verdict",
    ]
    for body in provider.calls:
        assert body["model"] == astra.MODEL and body["store"] is False
        assert body["text"]["format"]["strict"] and "tools" not in body
        assert TEST_KEY not in str(body) and "私密标题" not in str(body)
        assert not any(artifact in str(body) for artifact in spec["tracks"])
        assert "https://wrong.invalid" not in str(body)
        assert "data:audio/mpeg;base64," in str(body)
    for i in range(2):
        assert metadata(provider.calls[i]) == {"duration_s": 8.0, "part": 1, "parts": 1}
        raw = audio(provider.calls[i])[0]
        assert abs(len(raw) / 24000 - 8) < 0.1 and not raw.startswith(b"ID3")
        assert raw == audio(provider.calls[2 + i])[0]
        data = metadata(provider.calls[2 + i])
        assert data["common_target"]["lyrics"] == "仅在复听时给出"
        assert data["artist_direction"] == spec["intent"]
        assert data["initial_notes"]["character"] == FIRST["character"]
        assert "integrated_lufs" in data["local_measurements"]
    last = provider.calls[-1]
    assert len(audio(last)) == 3 and abs(len(audio(last)[-1]) / 24000 - 1.3) < 0.1
    assert metadata(last)["has_reference"]
    assert preview["reference_plays"] == 3
    assert audio(last)[-1] == audio(provider.calls[2])[1] == audio(provider.calls[3])[1]
    for note in metadata(last)["tracks"].values():
        assert note["excerpt"]["basis"] == "reference"
        assert (
            note["excerpt"]["moment"] == note["revisit"][0]["reference_match"]["moment"]
        )
    assert list(metadata(last)["tracks"]) == ["T01", "T02"]
    after = client.get("/projects/suite/workspace-context").json()
    assert "只用一版" not in str(after)
    assert before["latest_report"] == after["latest_report"]
    assert before["latest_release_decision"] == after["latest_release_decision"]
    assert before["latest_review"] == after["latest_review"]
    assert submit(client, spec) == job["id"] and len(provider.calls) == 5
    assert client.get("/projects/other/astra/jobs/" + job["id"]).status_code == 422


def test_permission_preview_budget_and_same_origin(client, spec, provider, monkeypatch):
    data = payload(client, spec)
    for changes in [
        {"confirm_audio_and_cost": False},
        {"confirm_audio_and_cost": 1},
        {"budget_usd": 0},
        {"budget_usd": 100.01},
        {"api_key": "ignored"},
        {"request": {**spec, "intent": "另一种目标"}},
        {"fingerprint": "a" * 64},
    ]:
        assert client.post(BASE + "/jobs", json={**data, **changes}).status_code == 422
    assert (
        client.post(
            BASE + "/jobs", json=data, headers={"Origin": "https://other.invalid"}
        ).status_code
        == 403
    )
    too_small = wait(client, submit(client, spec, budget_usd=0.01), "failed")
    assert "预算" in too_small["error"] and too_small["attempts"] == []
    monkeypatch.delenv("SONG_EVAL_ASTRA_API_KEY")
    monkeypatch.setenv("OPENAI_API_KEY", "unrelated-key")
    monkeypatch.setenv("SONG_EVAL_LLM_API_KEY", "unrelated-key")
    assert not client.post(BASE + "/preview", json=spec).json()["ready"]
    assert client.post(BASE + "/jobs", json=data).status_code == 422
    assert not provider.calls


def test_invalid_moment_stops_then_retry_reuses_checked_steps(client, spec, provider):
    def invalid(stage, data):
        if stage.endswith("Revisit"):
            return {**data, "moments": [{**MOMENT, "end_s": 12.5}]}
        return data

    provider.replace = invalid
    failed = wait(client, submit(client, spec), "failed")
    assert len(failed["receipts"]) == 2 and len(failed["attempts"]) == 3
    assert not failed["attempts"][-1]["verified"]
    assert "超出" in failed["error"] and not failed["result"]
    provider.replace = None
    job = wait(client, submit(client, spec))
    assert [r["reused"] for r in job["receipts"]] == [True, True, False, False, False]
    assert len(job["attempts"]) == 3 and len(provider.calls) == 6
    assert sum(r["reserved_usd"] for r in job["receipts"][:2]) == 0


def test_stop_inflight_and_double_click_are_safe(client, spec, provider):
    entered = threading.Event()
    release = threading.Event()

    def block(stage, data):
        entered.set()
        assert release.wait(timeout=5)
        return data

    provider.replace = block
    job = submit(client, spec)
    try:
        assert entered.wait(timeout=4)
        short = client.get(f"{BASE}/jobs/{job}?progress=true")
        assert short.headers["cache-control"] == "no-store"
        assert short.json()["state"] == "running"
        assert short.json()["completed"] == 0
        assert not {"spec", "attempts", "receipts", "result"} & short.json().keys()
        assert client.get(f"{BASE}/jobs/{job}").json()["spec"]
        assert submit(client, spec) == job
        changed = payload(client, {**spec, "intent": "只听节奏"})
        assert client.post(BASE + "/jobs", json=changed).status_code == 422
        response = client.post(f"{BASE}/jobs/{job}/cancel")
        assert response.json()["state"] == "canceling"
    finally:
        release.set()
    stopped = wait(client, job, "canceled")
    assert client.get(f"{BASE}/jobs/{job}?progress=true").json() == stopped
    assert stopped["result"] is None and len(provider.calls) == 1
    assert stopped["receipts"][0]["step"].startswith("匿名初听")


def excerpts(job):
    return [
        {"artifact_id": key, "start_s": 0.12, "end_s": 3.87}
        for key in job["result"]["tracks"]
    ]


def test_followup_relistens_and_duel_blinds_order(client, spec, provider):
    review = wait(client, submit(client, spec))
    clips = excerpts(review)
    focus = {
        "review_id": review["id"],
        "question": "留白值得保留吗？",
        "excerpts": clips,
    }
    answer = wait(client, submit(client, {"mode": "ask", **focus}))
    assert answer["result"]["answer"]["answer"] == "不急着改"
    data = metadata(provider.calls[-1])
    assert data["summary"]["prior_edits"][0]["change"] == "收掉尾音"
    assert set(data["summary"]["excerpt_labels"]) == {"A", "B"}
    assert len(audio(provider.calls[-1])) == 2
    assert abs(len(audio(provider.calls[-1])[0]) / 24000 - 3.75) < 0.1
    votes = iter(["A", "B"])

    def stable(stage, data):
        assert stage == "Duel"
        return {**data, "preferred": next(votes)}

    provider.replace = stable
    duel = wait(client, submit(client, {"mode": "duel", **focus}))
    result = duel["result"]
    assert result["consensus"] == "A"
    assert max(result["gain_db"]) == 0 and min(result["gain_db"]) < 0
    assert result["rounds"][1]["canonical"] == "A"
    assert audio(provider.calls[-2]) == list(reversed(audio(provider.calls[-1])))
    for body in provider.calls[-2:]:
        assert metadata(body) == {"focus": focus["question"]}
        assert "古典钢琴" not in str(body)
        assert review["id"] not in str(body)
        assert "可听取舍" not in str(body)
    assert client.get(BASE + "/jobs").json()["jobs"][0]["review_id"] == review["id"]


def test_contradiction_or_aa_never_forces_winner(client, spec, provider):
    job = wait(client, submit(client, spec))
    clips = excerpts(job)
    pair = {
        "mode": "duel",
        "review_id": job["id"],
        "question": "比较过渡",
        "excerpts": clips,
    }
    result = wait(client, submit(client, pair))["result"]
    assert result["consensus"] == "uncertain"
    aa = wait(client, submit(client, {**pair, "excerpts": [clips[0], clips[0]]}))
    assert aa["result"]["consensus"] == "uncertain"
    assert len(aa["attempts"]) == 2
    assert audio(provider.calls[-1]) == audio(provider.calls[-2])
    unsupported = {
        "mode": "ask",
        "review_id": job["id"],
        "question": "继续听",
        "excerpts": clips[:1],
    }
    provider.replace = lambda stage, data: {**data, "evidence": ["B"]}
    bad = wait(client, submit(client, unsupported), "failed")
    assert bad["result"] is None and "未发送" in bad["error"]
    for changes in [
        {"review_id": result["review_id"] + "-missing"},
        {"review_id": aa["id"]},
        {"excerpts": [{**clips[0], "artifact_id": "absent"}]},
        {"excerpts": [{**clips[0], "end_s": 9.0}]},
    ]:
        r = client.post(BASE + "/preview", json={**unsupported, **changes})
        assert r.status_code == 422


@pytest.mark.parametrize(
    "invalid",
    [
        {"tracks": []},
        {"tracks": ["a", "a"]},
        {"tracks": ["a"], "excerpts": [{}]},
        {"tracks": ["a"], "mode": "ask", "question": "hi"},
        {
            "mode": "duel",
            "review_id": "j",
            "question": "q",
            "excerpts": [{"artifact_id": "a", "start_s": 1, "end_s": 2}],
        },
        {"tracks": ["a"], "api_base": "https://other.invalid"},
        {"tracks": ["a"], "model": "other"},
        {"tracks": ["a"] * 25},
    ],
)
def test_scope_is_strict(invalid):
    with pytest.raises(ValidationError):
        Request.model_validate(invalid)


@pytest.mark.parametrize(
    ("a", "b"), [(4, 2), (-1, 2), (0, 61), (1, 1), (float("nan"), 4)]
)
def test_clip_limits(a, b):
    with pytest.raises(ValidationError):
        Span(artifact_id="test", start_s=a, end_s=b)


def test_untrusted_and_changed_source_stays_local(
    client, spec, tracks, tmp_path, provider
):
    manifest, report = tracks
    request = Request.model_validate(spec)
    with pytest.raises(astra.AstraError, match="可信媒体"):
        prepare(manifest, report, request, (tmp_path / "other",))
    request.target_brief_id = "unknown"
    with pytest.raises(astra.AstraError, match="共同目标"):
        prepare(manifest, report, request, (tmp_path,))
    path = Path(manifest.artifacts[0].local_path)
    path.write_bytes(b"changed")
    bad = wait(client, submit(client, spec), "failed")
    assert "指纹" in bad["error"] and provider.calls == []


def test_reference_only_and_lineage_do_not_compete(tracks, tmp_path):
    manifest, report = tracks
    a, b = manifest.artifacts
    manifest.references = [
        ReferenceSegment(
            project_id=manifest.project_id,
            source_artifact_id=b.id,
            start_s=1.0,
            end_s=3.0,
        )
    ]
    manifest.artifacts[1] = b.model_copy(
        update={"raw_payload": {"analysis_role": "reference_only"}}
    )
    with pytest.raises(astra.AstraError, match="不能作为"):
        prepare(manifest, report, Request(tracks=[b.id]), (tmp_path,))
    request = Request(
        tracks=[a.id], reference=Span(artifact_id=b.id, start_s=1, end_s=3)
    )
    plan = prepare(manifest, report, request, (tmp_path,))
    assert plan.labels == {"T01": a.id} and plan.preview()["calls"] == 3
    request.reference = Span(artifact_id=b.id, start_s=0, end_s=3)
    with pytest.raises(astra.AstraError, match="登记范围"):
        prepare(manifest, report, request, (tmp_path,))
    manifest.artifacts[1] = b.model_copy(
        update={"raw_payload": {"analysis_role": "lineage_only"}}
    )
    with pytest.raises(astra.AstraError, match="溯源"):
        prepare(manifest, report, request, (tmp_path,))


def test_segments_have_no_gaps_and_use_track_clock():
    assert chunks(360) == [(0, 360)]
    pieces = chunks(721.45)
    assert pieces[0][0] == 0 and pieces[-1][-1] == 721.45
    assert all(0 < end - start <= 360 for start, end in pieces)
    assert [end for _, end in pieces[:-1]] == [start for start, _ in pieces[1:]]
    part = timed(astra.FirstListen(**FIRST), 100, 140, "T01.first.2")
    assert part["moments"][0]["start_s"] == 101.2
    assert part["moments"][0]["id"] == "T01.first.2.1"
    for bounds in [(2, 1), (0, 31), (39, 41)]:
        m = {**MOMENT, "start_s": bounds[0], "end_s": bounds[1]}
        with pytest.raises(astra.AstraError, match="时序"):
            timed(
                astra.FirstListen(**{**FIRST, "moments": [m]}), 100, 140, "T01.first.2"
            )


def test_none_abstention_and_cross_track_evidence():
    labels = ["T01", "T02"]
    notes = {
        label: {
            stage: [{"moments": [{"id": f"{label}.{stage}.1.1"}]}]
            for stage in ("first", "revisit")
        }
        for label in labels
    }
    data = verdict(labels)
    validate_verdict(astra.Verdict(**data), notes, False)
    for decision in ("none", "abstain"):
        packet = {
            **data,
            "decision": decision,
            "choices": [{**c, "role": "eliminate"} for c in data["choices"]],
        }
        validate_verdict(astra.Verdict(**packet), notes, False)
    for change in [
        {"choices": data["choices"][:1]},
        {"musical_favorite": "ghost"},
        {"decision": "none"},
        {"reference_insight": "未提供参考却捏造"},
        {"edits": [{**data["edits"][0], "moment": "T02.first.1.1"}]},
        {
            "choices": [
                data["choices"][0],
                {**data["choices"][1], "evidence": ["T01.revisit.1.1"]},
            ]
        },
    ]:
        with pytest.raises(astra.AstraError):
            validate_verdict(astra.Verdict(**{**data, **change}), notes, False)


@pytest.mark.parametrize("ext", ["wav", "flac", "m4a", "ogg", "mp3", "aac"])
def test_transcode_works_for_intake_formats_and_strips_tags(tone_a, tmp_path, ext):
    path = tmp_path / f"private.{ext}"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(tone_a),
            "-metadata",
            "title=NEVER_SEND_THIS_TAG",
            str(path),
        ],
        check=True,
    )
    source = Source(path, file_sha256(path), 8.0, {}, {})
    raw = encode(source, 1.2, 3.6, -2.0)
    assert b"NEVER_SEND_THIS_TAG" not in raw and abs(len(raw) / 24000 - 2.4) < 0.1
    assert not raw.startswith(b"ID3")
    path.write_bytes(b"different")
    with pytest.raises(astra.AstraError, match="文件已变更"):
        encode(source, 1.2, 3.6)


@pytest.mark.parametrize(
    "change",
    [
        {"status": "incomplete"},
        {"model": "other-model"},
        {"output": []},
        {"output": [{"type": "message", "content": [{"type": "refusal"}]}]},
        {
            "output": [
                {"type": "message", "content": [{"type": "output_text", "text": "{}"}]}
            ]
        },
        {"usage": {"input_tokens": -1}},
    ],
)
def test_refusal_or_unverified_response_is_rejected(change):
    with (
        httpx.Client(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={**envelope(FIRST), **change})
            )
        ) as client,
        pytest.raises(astra.AstraError) as exc,
    ):
        astra.exchange(client, TEST_KEY, {}, astra.FirstListen)
    assert TEST_KEY not in str(exc.value)


@pytest.mark.parametrize("status", [301, 400, 401, 403, 429, 503])
def test_provider_error_is_redacted_never_redirected_or_retried(status):
    calls = []

    def respond(request):
        calls.append(request.url.host)
        return httpx.Response(
            status, text=TEST_KEY, headers={"location": "https://elsewhere.invalid/"}
        )

    with (
        httpx.Client(
            transport=httpx.MockTransport(respond), follow_redirects=True
        ) as client,
        pytest.raises(astra.AstraError) as exc,
    ):
        astra.exchange(client, TEST_KEY, {}, astra.FirstListen)
    assert TEST_KEY not in str(exc.value)
    assert calls == ["api.openai.com"]


def test_timeout_with_attempt_fails_closed(client, spec, provider):
    def timeout(stage, data):
        raise httpx.ReadTimeout(TEST_KEY)

    provider.replace = timeout
    job = wait(client, submit(client, spec), "failed")
    assert "超时" in job["error"] and TEST_KEY not in str(job)
    assert not job["receipts"] and len(job["attempts"]) == 1
    assert not job["attempts"][0]["verified"]


def test_key_configuration_uses_only_one_dedicated_source(
    provider, monkeypatch, tmp_path
):
    path = tmp_path / "key"
    monkeypatch.setenv("SONG_EVAL_ASTRA_API_KEY_FILE", str(path))
    with pytest.raises(astra.AstraError, match="一项"):
        astra.api_key()
    monkeypatch.delenv("SONG_EVAL_ASTRA_API_KEY")
    with pytest.raises(astra.AstraError):
        astra.api_key()
    path.write_text(TEST_KEY + "\n")
    assert astra.api_key() == TEST_KEY
    for invalid in ("", "a\nb", "x" * 8193, "你"):
        path.write_text(invalid)
        with pytest.raises(astra.AstraError):
            astra.api_key()


def test_cumulative_limit_counts_rejected_attempts_across_restarts(
    spec, provider, monkeypatch, tmp_path
):
    db_path = tmp_path / "suite.db"

    def timeout(stage, data):
        raise httpx.ReadTimeout(TEST_KEY)

    provider.replace = timeout
    monkeypatch.setenv("SONG_EVAL_ASTRA_LIMIT_USD", "0.30")
    with TestClient(create_app(db_path, extra_allowed_hosts=("testserver",))) as c:
        failed = wait(c, submit(c, spec), "failed")
        reserve = failed["attempts"][0]["reserved_usd"]
        assert 0.15 < reserve < 0.30
    with TestClient(create_app(db_path, extra_allowed_hosts=("testserver",))) as c:
        remaining = c.post(BASE + "/preview", json=spec).json()["remaining_usd"]
        assert remaining == pytest.approx(0.30 - reserve)
        stopped = wait(c, submit(c, spec), "failed")
        assert not stopped["attempts"] and "累计预算" in stopped["error"]
        assert len(provider.calls) == 1
        for invalid in ("NaN", "-1", "abc", "inf"):
            monkeypatch.setenv("SONG_EVAL_ASTRA_LIMIT_USD", invalid)
            assert not c.post(BASE + "/preview", json=spec).json()["ready"]
            assert c.post(BASE + "/jobs", json=payload(c, spec)).status_code == 422


def test_budget_prices_only_non_cached_tokens_as_regular():
    usage = {
        "input_tokens": 2000,
        "output_tokens": 1000,
        "cached_tokens": 500,
        "cache_write_tokens": 500,
        "cache_write_12h_tokens": 100,
    }
    assert astra.cost_estimate(usage) == pytest.approx(0.0542)
    assert astra.cost_estimate({}) is None
    assert astra.cost_estimate({**usage, "cached_tokens": 2500}) is None
    too_large = astra.request_body(
        astra.ASK, {"text": "字" * 100000}, [], astra.Answer, 100
    )
    with pytest.raises(astra.AstraError, match="过长"):
        astra.reserve_usd(too_large)


def test_restart_marks_interrupted_and_does_not_auto_send(tmp_path, spec, provider):
    path = tmp_path / "suite.db"
    with TestClient(create_app(path, extra_allowed_hosts=("testserver",))) as c:
        job = wait(c, submit(c, spec, budget_usd=0.01), "failed")
    with Database(path) as db, db.transaction() as conn:
        conn.execute(
            "UPDATE astra_jobs SET state='running',error=NULL WHERE id=?", (job["id"],)
        )
    with TestClient(create_app(path, extra_allowed_hosts=("testserver",))) as c:
        interrupted = wait(c, job["id"], "interrupted")
        assert "中断" in interrupted["error"]
        assert provider.calls == []


def test_cli_default_is_preview_and_matches_web(tmp_path, provider, spec, client):
    from typer.testing import CliRunner

    from songeval.cli import app

    runner = CliRunner()
    args = ["astra", "suite", "--db", str(tmp_path / "suite.db")]
    preview = runner.invoke(app, args)
    assert preview.exit_code == 0, preview.output
    assert json.loads(preview.output)["calls"] == 5
    wild = runner.invoke(app, args + ["--suno-plan", "--suno-model", "v6.1-wild"])
    assert wild.exit_code == 0 and json.loads(wild.output)["suno_model"] == "v6.1-wild"
    assert runner.invoke(app, args + ["--suno-model", "v6"]).exit_code != 0
    path = tmp_path / "scope.json"
    path.write_text(json.dumps(spec, ensure_ascii=False))
    args += ["--request", str(path)]
    preview = runner.invoke(app, args)
    quote = json.loads(preview.output)
    assert quote["fingerprint"] == payload(client, spec)["fingerprint"]
    confirm = ["--confirm-audio-and-cost", quote["fingerprint"]]
    assert runner.invoke(app, args + confirm).exit_code != 0
    assert runner.invoke(app, args + ["--budget-usd", "1"]).exit_code != 0
    assert not provider.calls
    completed = runner.invoke(app, args + confirm + ["--budget-usd", "3"])
    assert completed.exit_code == 0, completed.output
    assert TEST_KEY not in completed.output
    job = json.loads(completed.output)
    assert job["state"] == "succeeded" and submit(client, spec) == job["id"]
    assert len(provider.calls) == 5


def test_restart_distinguishes_live_worker_across_instances(
    client, spec, tmp_path, provider
):
    entered = threading.Event()
    release = threading.Event()

    def hold(stage, data):
        entered.set()
        assert release.wait(timeout=6)
        return data

    provider.replace = hold
    job = submit(client, spec)
    try:
        assert entered.wait(timeout=4)
        with TestClient(
            create_app(tmp_path / "suite.db", extra_allowed_hosts=("testserver",))
        ) as second:
            assert second.get(BASE + "/jobs/" + job).json()["state"] == "running"
            assert submit(second, spec) == job
            q = payload(second, {**spec, "intent": "另一个请求"})
            assert second.post(BASE + "/jobs", json=q).status_code == 422
            assert (
                second.post(BASE + "/jobs/" + job + "/cancel").json()["state"]
                == "canceling"
            )
    finally:
        release.set()
    wait(client, job, "canceled")
    assert len(provider.calls) == 1


def test_reference_requires_real_anchor_and_low_confidence_falls_back(
    client, spec, provider
):
    def bad(stage, data):
        if stage == "ReferenceRevisit":
            return {
                **data,
                "reference_match": {**data["reference_match"], "moment_number": 2},
            }
        return data

    provider.replace = bad
    failed = wait(client, submit(client, spec), "failed")
    assert "参考对照" in failed["error"]

    def uncertain(stage, data):
        if stage == "ReferenceRevisit":
            return {
                **data,
                "reference_match": {**data["reference_match"], "confidence": "low"},
            }
        return data

    provider.replace = uncertain
    job = wait(client, submit(client, spec))
    for t in job["result"]["tracks"].values():
        assert t["excerpt"]["basis"] == "first_listen"


def test_without_reference_and_single_candidate(client, spec, provider):
    review = {"tracks": spec["tracks"][:1]}
    quote = client.post(BASE + "/preview", json=review).json()
    assert quote["reference_plays"] == 0 and quote["calls"] == 3
    job = wait(client, submit(client, review))
    assert job["result"]["reference"] is None
    assert job["result"]["verdict"]["reference_insight"] is None
    assert [len(audio(body)) for body in provider.calls] == [1, 1, 1]
    assert provider.calls[1]["text"]["format"]["name"] == "Revisit"


def test_export_notes_are_distinct_escaped_and_path_free(
    client, spec, provider, tmp_path
):
    def external(stage, data):
        if stage == "Verdict":
            return {**data, "headline": "![xx](https://test.invalid/pixel)<img src=x>"}
        return data

    provider.replace = external
    job = wait(client, submit(client, spec))
    response = client.get(BASE + "/jobs/" + job["id"] + "/notes.md")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/markdown")
    assert "attachment" in response.headers["content-disposition"]
    assert "![xx]" not in response.text and "<img" not in response.text
    assert "00:01.20 – 00:03.50" in response.text
    assert "取舍" in response.text and "Keep the first phrase" in response.text
    assert str(tmp_path) not in response.text and TEST_KEY not in response.text
    for mode in ["duel", "ask"]:
        q = {
            "mode": mode,
            "review_id": job["id"],
            "question": "还要改吗？",
            "excerpts": excerpts(job),
        }
        result = wait(client, submit(client, q))
        notes = client.get(BASE + "/jobs/" + result["id"] + "/notes.md")
        assert notes.status_code == 200 and "还要改吗" in notes.text
    assert (
        client.get("/projects/other/astra/jobs/" + job["id"] + "/notes.md").status_code
        == 422
    )


def test_long_batch_keeps_all_sections_and_played_anchors():
    notes = {}
    long_text = "长" * 900
    for i in range(1, 25):
        label = f"T{i:02d}"
        item = {"excerpt": {"moment": f"{label}.revisit.5.5", "basis": "reference"}}
        for stage, sample in (("first", FIRST), ("revisit", REVISIT)):
            item[stage] = []
            for part in range(1, 6):
                item[stage].append(
                    {
                        **{k: long_text for k in sample},
                        "start_s": (part - 1) * 360,
                        "end_s": part * 360,
                        "moments": [
                            {
                                **MOMENT,
                                "id": f"{label}.{stage}.{part}.{m}",
                                "interpretation": long_text,
                                "heard": long_text,
                                "section": "桥" * 90,
                            }
                            for m in range(1, 6)
                        ],
                    }
                )
        notes[label] = item
    context = {"common_target": {"lyrics": "词" * 32000}, "tracks": notes}
    condensed = fit_comparison(context)
    assert len(condensed["tracks"]) == 24
    for note in condensed["tracks"].values():
        assert len(note["first"]) == len(note["revisit"]) == 5
        assert note["excerpt"]["moment"] == note["revisit"][-1]["moments"][0]["id"]
    assert len(notes["T01"]["revisit"][-1]["moments"]) == 5
    body = astra.request_body(astra.COMPARE, condensed, [], astra.Verdict, 17700)
    assert astra.reserve_usd(body) > 0


def test_aggregate_judgement_never_becomes_accepted_evidence(client, spec, provider):
    provider.replace = lambda stage, data: {**data, "character": "综合评分为 95 分"}
    failed = wait(client, submit(client, spec), "failed")
    assert failed["result"] is None and "评分" in failed["error"]
    assert len(provider.calls) == 1 and failed["attempts"][0]["verified"] is False


def test_ask_and_duel_can_replay_only_authorized_reference_window(
    client, spec, provider
):
    a, b = spec["tracks"]
    spec["tracks"] = [a]
    ref = {"artifact_id": b, "start_s": 1.0, "end_s": 4.9}
    spec["reference"] = ref
    job = wait(client, submit(client, spec))
    excerpts_ = [ref, {"artifact_id": a, "start_s": 2.0, "end_s": 5.9}]
    question = {
        "mode": "ask",
        "review_id": job["id"],
        "question": "留白差在哪？",
        "excerpts": excerpts_,
    }
    answer = wait(client, submit(client, question))
    assert answer["result"]["mode"] == "ask"
    previous = metadata(provider.calls[-1])["summary"]
    assert previous["excerpt_labels"] == {"A": "参考段", "B": "T01"}
    assert previous["reference_insight"] == "借鉴停顿"
    assert abs(len(audio(provider.calls[-1])[0]) / 24000 - 3.9) < 0.1
    duel = wait(client, submit(client, {**question, "mode": "duel"}))
    assert duel["result"]["mode"] == "duel"
    assert metadata(provider.calls[-1]) == {"focus": question["question"]}
    for change in ({"start_s": 0.99}, {"end_s": 5.0}):
        bad = {**question, "excerpts": [{**ref, **change}]}
        assert client.post(BASE + "/preview", json=bad).status_code == 422


def test_suno_versions_share_review_but_not_confirmation_or_text_result(
    client, spec, provider
):
    review = wait(client, submit(client, spec))
    follow = {"mode": "production", "review_id": review["id"]}
    models = ("v6.1", "v6", "v6.1-wild")
    quotes = {m: payload(client, {**follow, "suno_model": m}) for m in models}
    assert len({q["fingerprint"] for q in quotes.values()}) == 3
    assert payload(client, follow)["fingerprint"] == quotes["v6.1"]["fingerprint"]
    alias = {**follow, "suno_model": "v6.0"}
    assert payload(client, alias)["fingerprint"] == quotes["v6"]["fingerprint"]
    for bad in ({"suno_model": "v6-mini", **follow}, {"suno_model": "v6.1", **spec}):
        assert client.post(BASE + "/preview", json=bad).status_code == 422
    forged = {**quotes["v6"], "request": quotes["v6.1"]["request"]}
    assert client.post(BASE + "/jobs", json=forged).status_code == 422
    assert len(provider.calls) == 5
    for index, model in enumerate(models, 6):
        p = quotes[model]["request"]
        job = wait(client, submit(client, p))
        plan = job["result"]["production"]
        assert plan["suno_model"] == model and plan["version"] == 3
        assert len(provider.calls) == index and not audio(provider.calls[-1])
        assert metadata(provider.calls[-1])["suno_model"] == model
        assert f"目标模型为 Suno {model}。" in str(provider.calls[-1])
        assert (
            model
            == next(
                r
                for r in client.get(BASE + "/jobs").json()["jobs"]
                if r["id"] == job["id"]
            )["suno_model"]
        )
        report = client.get(f"{BASE}/jobs/{job['id']}/notes.md").text
        assert f"Advanced 选择 {model}" in report
        assert ("[Chorus:" in report) == (model != "v6")
        assert submit(client, alias if model == "v6" else p) == job["id"]
    assert (
        client.get(BASE + "/jobs/" + review["id"]).json()["result"] == review["result"]
    )
    assert len(provider.calls) == 8


def test_suno_plan_is_confirmed_text_only_and_cached(
    client, provider, spec, monkeypatch
):
    full = {**spec, "include_production": True}
    preview = client.post(BASE + "/preview", json=full).json()
    assert preview["production_calls"] == 1 and preview["calls"] == 6
    assert preview["suno_model"] == "v6.1"
    assert preview["audio_seconds"] == 51.9
    assert preview["fingerprint"] != payload(client, spec)["fingerprint"]
    assert not provider.calls
    job = wait(client, submit(client, full))
    plan = job["result"]["production"]
    assert set(plan["songs"]) == {"T01", "T02"}
    assert plan["suno_model"] == "v6.1" and plan["version"] == 3
    body = provider.calls[-1]
    assert body["text"]["format"]["name"] == "SunoPlan" and not audio(body)
    assert len(provider.calls) == 6 and body["store"] is False
    assert metadata(body)["brief"]["lyrics"] == "仅在复听时给出"
    assert metadata(body)["suno_model"] == "v6.1" and "v6-mini" not in str(body)
    assert "私密标题" not in str(body) and "raw_payload" not in str(body)
    assert not any(artifact in str(body) for artifact in spec["tracks"])
    assert plan["songs"]["T01"]["point"]["start_s"] == 1.2
    assert plan["songs"]["T01"]["recorded"] == {}
    report = client.get(f"{BASE}/jobs/{job['id']}/notes.md").text
    assert "Suno 作曲方案" in report and "副歌开头" in report
    assert "Advanced 选择 v6.1" in report and "v6-mini" not in report
    assert (
        "[Chorus: ease the guitar under the lead]" in report
        and "使用副歌动机" in report
    )
    assert "Weirdness 30%" in report and "Style Influence 80%" in report
    assert "对照 B" in report and "丢掉旋律则放弃" in report

    # 旧听评补做只用笔记。关闭相关本地工具后仍能预览，且应复用同一次验证。
    old = wait(client, submit(client, spec))
    assert "production" not in old["result"]
    follow = {"mode": "production", "review_id": old["id"]}
    monkeypatch.setattr("songeval.astra_jobs.shutil.which", lambda _: None)
    preview = client.post(BASE + "/preview", json=follow).json()
    assert preview["ready"] and preview["calls"] == preview["production_calls"] == 1
    assert preview["audio_seconds"] == preview["audio_usd"] == 0
    assert preview["history"]["tracks"]["T01"]["moments"]
    assert (
        client.post(
            BASE + "/jobs", json=payload(client, follow, confirm_audio_and_cost=False)
        ).status_code
        == 422
    )
    child = wait(client, submit(client, follow))
    assert child["result"]["production"] == plan
    assert child["receipts"][0]["reused"] and len(provider.calls) == 6
    assert "Suno 作曲方案" in client.get(f"{BASE}/jobs/{child['id']}/notes.md").text
    assert "production" not in client.get(f"{BASE}/jobs/{old['id']}").json()["result"]
    bad = {**follow, "review_id": child["id"]}
    assert client.post(BASE + "/preview", json=bad).status_code == 422


@pytest.mark.parametrize(
    "problem",
    [
        "crossed",
        "missing",
        "malformed",
        "truncated",
        "language",
        "wrong_type",
        "unchanged",
        "cue_missing",
        "cue_format",
    ],
)
def test_suno_error_keeps_the_review(client, spec, provider, problem):
    def tamper(stage, data):
        if stage == "SunoPlan":
            first, second = data["songs"]
            if problem == "crossed":
                first["moment"] = second["moment"]
            elif problem == "missing":
                data["songs"].pop()
            elif problem == "malformed":
                first["recipe"]["weirdness"] = 101
            elif problem == "truncated":
                first["recipe"]["styles"] = "Keep the guitar out of th"
            elif problem == "language":
                first["recipe"]["section_prompt"] = "Sustain the word 夜 for one beat."
            elif problem == "cue_missing":
                first["recipe"]["production_cue"] = None
            elif problem == "cue_format":
                first["recipe"]["production_cue"] = "[Chorus] pasted lyrics [Verse]"
            elif problem == "wrong_type":
                first["recipe"]["experiment"]["alternative"] = "30%"
            else:
                first["recipe"]["experiment"]["alternative"] = first["recipe"][
                    "weirdness"
                ]
        return data

    provider.replace = tamper
    job = wait(client, submit(client, {**spec, "include_production": True}))
    assert job["result"]["production_error"] and "production" not in job["result"]
    assert job["result"]["verdict"]["decision"] == "recommend"
    assert len(job["receipts"]) == 5 and not job["attempts"][-1]["verified"]
    report = client.get(f"{BASE}/jobs/{job['id']}/notes.md").text
    assert "Suno 方案未完成" in report
    provider.replace = None
    child = wait(client, submit(client, {"mode": "production", "review_id": job["id"]}))
    assert len(provider.calls) == 7 and not audio(provider.calls[-1])
    assert len(child["result"]["production"]["songs"]) == 2


@pytest.mark.parametrize("decision", ["none", "abstain"])
def test_no_winner_suno_plan(client, spec, provider, decision):
    def no_winner(stage, data):
        if stage == "Verdict":
            data.update(decision=decision, musical_favorite=None, edits=[])
            for choice in data["choices"]:
                choice["role"] = "uncertain" if decision == "abstain" else "eliminate"
        elif stage == "SunoPlan" and decision == "abstain":
            for item in data["songs"]:
                item.update(action="verify", recipe=None)
        return data

    provider.replace = no_winner
    job = wait(client, submit(client, {**spec, "include_production": True}))
    plan = job["result"]["production"]
    assert plan["decision"] == decision
    assert all(s["role"] != "first" for s in plan["songs"].values())
    assert all(
        bool(s["recipe"]) == (decision == "none") for s in plan["songs"].values()
    )
    report = client.get(f"{BASE}/jobs/{job['id']}/notes.md").text
    assert ("More Options" in report) == (decision == "none")


def test_suno_scope_and_raw_fields(tracks):
    from songeval.astra_production import batches, recorded_sliders

    manifest, _ = tracks
    event = manifest.generation_events[0]
    brief = manifest.briefs[0].model_copy(
        update={
            "raw_sliders": {
                "weirdness_constraint": 0,
                "style_weight": 0.85,
                "prompt": "do not send",
            }
        }
    )
    assert recorded_sliders(brief, event) == {
        "weirdness_constraint": 0,
        "style_weight": 0.85,
    }
    for invalid in (True, -1, 2, "raw", float("nan"), {"inner": "secret"}):
        bad = brief.model_copy(update={"raw_sliders": {"style_weight": invalid}})
        assert not recorded_sliders(bad, event)
    inputs = {f"T0{i}": {"brief": {"lyrics": str(i // 5)}} for i in range(7)}
    assert [len(group) for group in batches(inputs)] == [4, 1, 2]
    for extra in (
        {"intent": "a"},
        {"question": "q"},
        {"include_production": True},
        {"tracks": ["x"]},
        {"excerpts": [{"artifact_id": "a", "start_s": 1, "end_s": 2}]},
    ):
        with pytest.raises(ValidationError):
            Request(mode="production", review_id="x", **extra)


def test_local_separation_is_scoped_opt_in_and_never_calls_astra(
    client, spec, tracks, provider, monkeypatch, tmp_path
):
    import numpy as np

    from songeval import part_audio

    monkeypatch.delenv("SONG_EVAL_DEMUCS_MODEL", raising=False)
    a, b = spec["tracks"]
    endpoint = f"/projects/suite/artifacts/{a}/local-parts"
    payload = {"start_s": 0.5, "end_s": 2.5}
    assert "local-parts-style" not in client.get("/projects/suite").text
    assert client.post(endpoint, json=payload).status_code == 503
    calls = []
    model = tmp_path / "mock.onnx"
    model.write_bytes(b"mock")
    monkeypatch.setenv("SONG_EVAL_DEMUCS_MODEL", str(model))
    monkeypatch.setattr(part_audio, "local_enabled", lambda: True)

    def group(model, samples, rate):
        calls.append(len(samples))
        t = np.arange(round(44100 * len(samples) / rate)) / 44100
        y = np.zeros((6, len(t), 2), dtype="f")
        y[3] = 0.1 * np.sin(2 * np.pi * 330 * t[:, None])
        y[4] = 0.09 * np.sin(2 * np.pi * 220 * t[:, None])
        y[1] = 0.11 * np.sin(2 * np.pi * 82.4 * t[:, None])
        y[0, 4400:5100] = 0.35
        y[5] = 0.0001
        return y

    monkeypatch.setattr(part_audio, "_demix", group)
    page = client.get("/projects/suite")
    assert "local-parts-style" in page.text
    assert "/ui/separation.js" not in client.get("/").text
    assert "mock.onnx" not in page.text
    assert (
        client.post(endpoint.replace("/suite/", "/wrong/"), json=payload).status_code
        == 404
    )
    for bad in (
        {"start_s": -1},
        {"end_s": 1 - 1e-5},
        {"end_s": 80},
        {"file": "unknown"},
    ):
        assert client.post(endpoint, json={**payload, **bad}).status_code == 422
    assert not calls and not provider.calls
    response = client.post(endpoint, json=payload)
    assert response.status_code == 200, response.text[:100]
    assert "no-store" in response.headers["cache-control"]
    result = response.json()
    assert result == client.post(endpoint, json=payload).json()
    parts = result["parts"]
    assert [p["name"] for p in parts] == ["人声", "吉他", "贝斯", "鼓"]
    assert parts[3]["percussion"] is True
    assert parts[3]["notes"][0]["start_s"] == pytest.approx(0.6, abs=0.02)
    assert [p["notes"][0]["midi"] for p in parts[:3]] == [64, 57, 40]
    url = f"{endpoint}/{result['id']}/0.wav"
    audio = client.get(url)
    assert audio.status_code == 200 and audio.content.startswith(b"RIFF")
    assert audio.headers["x-separation"] == "demucs"
    sample = client.get(url + "?block=0", headers={"Accept": "audio/flac"})
    assert sample.headers["x-separation"] == "demucs"
    assert sample.headers["cache-control"] == "private, no-store"
    assert sample.content.startswith(b"fLaC")
    bundle = url.replace("0.wav", "buffer")
    stream = client.get(bundle + "?voice=3", headers={"Accept": "audio/flac"})
    assert stream.status_code == 200 and stream.headers["x-voice-count"] == "4"
    assert stream.content[:2] == bytes([3, 0]) and stream.content[6:10] == b"fLaC"
    assert client.get(bundle.replace(a, b)).status_code == 404
    assert client.get(bundle.replace("/suite/", "/wrong/")).status_code == 404
    assert client.get(bundle.replace(result["id"], "expired")).status_code == 404
    assert client.get(bundle + "?voice=4").status_code == 404
    assert client.get(bundle + "?voice=-1").status_code == 422
    assert client.get(bundle + "?first=15").status_code == 422
    assert client.get(url.replace(a, b) + "?block=0").status_code == 404
    assert client.get(url + "?block=-1").status_code == 422
    assert client.get(url.replace(a, b)).status_code == 404
    assert client.get(url.replace("0.wav", "4.wav")).status_code == 404
    assert client.get(url.replace("/suite/", "/wrong/")).status_code == 404
    assert client.get(url.replace(result["id"], "missing")).status_code == 404
    track = Path(tracks[0].artifacts[0].local_path)
    track.write_bytes(b"changed test fixture")
    assert client.get(url).status_code == 404
    assert client.get(bundle).status_code == 404
    assert client.post(endpoint, json=payload).status_code == 409
    assert len(calls) == 1
    assert not provider.calls


def test_parts_relisten_is_scoped_confirmed_and_reusable(
    client, spec, provider, tracks, monkeypatch
):
    from urllib.parse import unquote

    monkeypatch.delenv("SONG_EVAL_DEMUCS_MODEL", raising=False)
    old = wait(client, submit(client, spec))
    span = {"artifact_id": spec["tracks"][1], "start_s": 1.75, "end_s": 6.25}
    follow = {"mode": "parts", "review_id": old["id"], "excerpts": [span]}
    before = len(provider.calls)
    preview = client.post(BASE + "/preview", json=follow).json()
    assert preview["calls"] == 1 and preview["production_calls"] == 0
    assert preview["audio_seconds"] == 4.5
    assert preview["history"]["candidates"] and not preview["briefs"]
    assert not preview["facts"] and not preview["target"]
    assert (
        client.post(
            BASE + "/jobs", json=payload(client, follow, confirm_audio_and_cost=False)
        ).status_code
        == 422
    )
    different = {**follow, "excerpts": [{**span, "start_s": 0}]}
    assert (
        client.post(
            BASE + "/jobs",
            json=payload(client, different, fingerprint=preview["fingerprint"]),
        ).status_code
        == 422
    )
    assert len(provider.calls) == before
    task = wait(client, submit(client, follow))
    assert task["state"] == "succeeded"
    result = task["result"]
    assert result["mode"] == "parts"
    assert result["excerpts"] == [span]
    assert result["review_id"] == old["id"]
    assert result["audio_sha256"] == {
        span["artifact_id"]: old["result"]["audio_sha256"][span["artifact_id"]]
    }
    assert len(provider.calls) == before + 1
    body = provider.calls[-1]
    assert body["store"] is False and body["text"]["format"]["name"] == "Ensemble"
    assert metadata(body) == preview["history"]
    assert set(metadata(body)) == {"duration_ms", "candidates"}
    assert all(
        key not in str(body)
        for key in [
            old["id"],
            *spec["tracks"],
            "私密标题",
            "仅在复听时给出",
            spec["intent"],
        ]
    )
    assert len(audio(body)) == 1 and abs(len(audio(body)[0]) / 24000 - 4.5) < 0.1
    idx, midi_pitch, lo, hi = metadata(body)["candidates"][0]
    assert idx == 1
    assert result["parts"][0]["notes"] == [
        {
            "midi": midi_pitch,
            "start_s": round(1.75 + lo / 1000, 6),
            "end_s": round(1.75 + hi / 1000, 6),
        }
    ]
    report = client.get(f"{BASE}/jobs/{task['id']}/notes.md").text
    assert "乐器分谱" in report and "弦乐" in report and "音色重叠" in report
    assert "乐器与人声 · 弦乐" in report
    row = next(
        r for r in client.get(BASE + "/jobs").json()["jobs"] if r["id"] == task["id"]
    )
    assert row["excerpt"] == span
    assert row["instruments"] == ["弦乐"]
    wav = f"{BASE}/jobs/{task['id']}/parts/0.wav"
    track = client.get(wav)
    assert track.status_code == 200, track.content[:160]
    assert track.headers["content-type"] == "audio/wav"
    assert track.headers["cache-control"] == "private, no-store"
    assert track.headers["x-separation"] == "score"
    assert track.content.startswith(b"RIFF")
    assert client.get(wav).content == track.content
    head = client.get(wav + "?block=0", headers={"Accept": "audio/flac"})
    assert head.headers["x-separation"] == "score"
    assert head.headers["content-type"] == "audio/flac"
    assert head.content.startswith(b"fLaC")
    bundle = wav.replace("0.wav", "buffer")
    stream = client.get(bundle + "?first=2")
    assert stream.headers["x-separation"] == "score"
    assert stream.content[:2] == bytes([0, 2]) and stream.content[6:10] == b"RIFF"
    assert client.get(bundle + "?first=3").status_code == 416
    assert client.get(bundle + "?first=-1").status_code == 422
    assert client.get(bundle + "?voice=1").status_code == 404
    assert client.get(bundle + "?voice=6").status_code == 422
    assert client.get(bundle.replace("suite", "other")).status_code in (404, 422)
    assert client.get(bundle.replace(task["id"], old["id"])).status_code == 404
    assert client.get(wav + "?block=0").content.startswith(b"RIFF")
    assert client.get(wav + "?block=14").status_code == 416
    assert client.get(wav + "?block=15").status_code == 422
    assert client.get(wav.replace("suite", "other") + "?block=0").status_code in (
        404,
        422,
    )
    assert client.get(wav.replace("0.wav", "1.wav")).status_code == 404
    assert client.get(wav.replace("suite", "other")).status_code in (404, 422)
    assert client.get(wav.replace(task["id"], old["id"])).status_code == 404
    endpoint = BASE + "/jobs/" + task["id"] + "/parts.mid"
    midi = client.get(endpoint)
    assert midi.headers["content-type"] == "audio/midi"
    assert midi.content.startswith(b"MThd") and "弦乐".encode() in midi.content
    assert midi.content.count(b"MTrk") == 2
    assert bytes([0x90, midi_pitch, 76]) in midi.content
    assert "混音估计-合看-00m01s750.mid" in unquote(midi.headers["content-disposition"])
    single = client.get(endpoint + "?part=0")
    assert single.content == midi.content
    assert "混音估计-弦乐-00m01s750.mid" in unquote(
        single.headers["content-disposition"]
    )
    assert client.get(endpoint + "?part=1").status_code == 422
    assert client.get(endpoint + "?part=-1").status_code == 422
    assert client.get(BASE + "/jobs/" + old["id"] + "/parts.mid").status_code == 422
    assert submit(client, follow) == task["id"]
    assert len(provider.calls) == before + 1
    for bad in (
        {**follow, "review_id": task["id"]},
        {**follow, "excerpts": [{**span, "artifact_id": "other"}]},
        {**follow, "excerpts": [{**span, "end_s": 19}]},
    ):
        assert client.post(BASE + "/preview", json=bad).status_code == 422
    # 缓存命中不能绕过重新校验，也不能悄悄再调用一次模型。
    path = Path(tracks[0].artifacts[1].local_path)
    path.write_bytes(b"different recording")
    assert client.get(wav).status_code == 409
    assert client.get(bundle).status_code == 409
    assert len(provider.calls) == before + 1


def test_parts_download_only_selected_voices(client, monkeypatch, provider):
    from songeval.astra_jobs import Studio

    record = {
        "mode": "parts",
        "excerpts": [{"start_s": 19}],
        "parts": [
            {"name": name, "notes": [{"midi": k, "start_s": 19.5, "end_s": 20}]}
            for k, name in enumerate(("主唱", "木吉他", "提琴"), 60)
        ],
    }
    monkeypatch.setattr(Studio, "get", lambda *_: {"result": record})
    url = BASE + "/jobs/example/parts.mid"
    selected = client.get(url + "?part=2&part=0&part=2")
    assert selected.status_code == 200
    assert selected.content.count(b"MTrk") == 3
    assert "主唱".encode() in selected.content and "提琴".encode() in selected.content
    assert "木吉他".encode() not in selected.content
    assert client.get(url + "?part=1&part=3").status_code == 422
    assert client.get(url).content.count(b"MTrk") == 4
    assert not provider.calls


def test_parts_reject_excess_scope_and_fabricated_note_ids():
    from songeval.astra_parts import Ensemble, resolve

    span = {"artifact_id": "a", "start_s": 0.5, "end_s": 30.5}
    follow = {"mode": "parts", "review_id": "review", "excerpts": [span]}
    assert Request(**follow).mode == "parts"
    for extra in (
        {"tracks": ["a"]},
        {"question": "额外文字"},
        {"intent": "x"},
        {"reference": span},
        {"review_id": None},
        {"include_production": True},
        {"target_brief_id": "b"},
        {"excerpts": [span, span]},
        {"excerpts": []},
        {"excerpts": [{**span, "end_s": 30.6}]},
        {"excerpts": [{**span, "end_s": 0.99}]},
    ):
        with pytest.raises(ValidationError):
            Request(**{**follow, **extra})
    data = {"candidates": [[1, 43, 40, 360], [2, 52, 80, 400]]}
    voice = {
        "name": "拨弦",
        "timbre": "清晰的起音",
        "confidence": "medium",
        "note_ids": [1],
    }

    def parse(*parts):
        return resolve(Ensemble(parts=list(parts), uncertainty="混音"), data, 4.1, 5.2)

    for bad in ([0], [3], [1, 1]):
        with pytest.raises(astra.AstraError):
            parse({**voice, "note_ids": bad})
    with pytest.raises(astra.AstraError):
        parse(voice, {**voice, "name": "低音"})
    with pytest.raises(astra.AstraError):
        parse(voice, {**voice, "note_ids": [2]})
    assert parse()["parts"] == []
    assert len(parse(voice, {**voice, "name": "低音", "note_ids": [2]})["parts"]) == 2


def test_parts_no_pitched_evidence_avoids_api(client, spec, provider, monkeypatch):
    old = wait(client, submit(client, spec))
    before = len(provider.calls)
    span = {"artifact_id": spec["tracks"][0], "start_s": 1.25, "end_s": 5.25}
    monkeypatch.setattr("songeval.note_trace.excerpt_notes", lambda *_: [])
    preview = client.post(
        BASE + "/preview",
        json={"mode": "parts", "review_id": old["id"], "excerpts": [span]},
    )
    assert preview.status_code == 422 and "未发送" in preview.text
    assert len(provider.calls) == before


def test_legacy_suno_recipe_remains_explicitly_historical(
    client, spec, provider, tmp_path
):
    import sqlite3

    previous = wait(client, submit(client, spec))
    follow = {"mode": "production", "review_id": previous["id"], "suno_model": "v6"}
    job = wait(client, submit(client, follow))
    result = job["result"]
    plan = result["production"]
    assert plan["suno_model"] == "v6"
    plan["version"] = 2
    for song in plan["songs"].values():
        song["recipe"].pop("production_cue")
        song["recipe"].pop("midi_direction")
    with sqlite3.connect(tmp_path / "suite.db") as connection:
        connection.execute(
            "UPDATE astra_jobs SET result=? WHERE id=?", (json.dumps(result), job["id"])
        )
    assert client.get(BASE + "/jobs/" + job["id"]).json()["result"] == result
    assert "Advanced 选择 v6" in client.get(f"{BASE}/jobs/{job['id']}/notes.md").text
    plan.pop("suno_model")
    for version, state in ((1, "succeeded"), (2, "failed"), (0, "failed")):
        plan["version"] = version
        with sqlite3.connect(tmp_path / "suite.db") as connection:
            connection.execute(
                "UPDATE astra_jobs SET result=? WHERE id=?",
                (json.dumps(result), job["id"]),
            )
        status = client.get(BASE + "/jobs/" + job["id"]).json()
        assert status["state"] == state
        row = next(
            r for r in client.get(BASE + "/jobs").json()["jobs"] if r["id"] == job["id"]
        )
        assert row["state"] == state and row["suno_model"] is None
        if version == 1:
            report = client.get(f"{BASE}/jobs/{job['id']}/notes.md").text
            assert "v6-mini（历史）" in report
        else:
            assert not status["result"]
