"""防止基准比较器把漏测、空请求或不同的分析结果当作提速。"""

from __future__ import annotations

from copy import deepcopy
from pathlib import Path
from runpy import run_path

import pytest

compare = run_path(str(Path(__file__).parents[1] / "benchmarks/compare.py"))["compare"]


def _analysis():
    return {
        "files": 5,
        "output_digest": "same",
        "runs": [
            {
                "wall_ms": ms,
                "cpu_ms": ms,
                "rss_peak_bytes": 1 << 27,
                "media_added_bytes": 0,
                "response_bytes": 91,
            }
            for ms in [1000, 3, 3, 3]
        ],
    }


def test_compare_first_and_repeat_budgets_and_correctness():
    before = _analysis()
    after = deepcopy(before)
    after["runs"][1]["wall_ms"] = 100
    assert not compare(before, after)  # 三次重访取中位数
    after["runs"][2]["wall_ms"] = 8
    after["runs"][0].update(
        cpu_ms=1500,
        rss_peak_bytes=1 << 28,
        media_added_bytes=1,
        response_bytes=1000,
    )
    after["output_digest"] = "different"
    errors = "\n".join(compare(before, after))
    for name in (
        "重访 wall_ms",
        "首次 cpu_ms",
        "峰值内存",
        "media_added_bytes",
        "response_bytes",
        "output_digest",
    ):
        assert name in errors
    with pytest.raises(ValueError, match="相同的场景"):
        compare({"api": before, "analysis": before}, {"api": before})


def test_compare_requires_same_page_samples_and_no_preload():
    before = {
        "samples": [
            {
                "repeat": i,
                "label": "home",
                "ms": 80,
                "bytes": 5000,
                "cpu": 30,
                "audio_requests": 0,
                "media": 0,
            }
            for i in range(4)
        ]
    }
    after = deepcopy(before)
    assert not compare(before, after)
    after["samples"][2]["audio_requests"] = 1
    assert "原音频" in compare(before, after)[0]
    after["samples"][0]["bytes"] = 6250
    assert any("bytes" in error for error in compare(before, after))
    with pytest.raises(ValueError, match="网络延迟"):
        compare(before, {**after, "latency": 80})
    after["samples"].pop(1)
    with pytest.raises(ValueError, match="顺序不完整"):
        compare(before, after)


def test_compare_sheet_requires_same_notes_without_overlapping_seconds():
    before = {"turns": 17, "notes": 54000, "output_digest": "same", "ms": [30, 25, 25]}
    assert not compare(before, {**before, "separated": True})
    errors = compare(before, {**before, "notes": 53000, "ms": [25, 40, 40]})
    assert len(errors) == 3


def test_audition_budget_rejects_missing_and_excessive_reads():
    row = {
        "name": "parts",
        "ms": {"solo": 78, "original": 24},
        "preBytes": 320000,
        "bytes": 510000,
        "requests": 5,
    }
    before = [{"settle": 2500, "results": [deepcopy(row)]} for _ in range(3)]
    after = deepcopy(before)
    after[0]["results"][0]["ms"]["solo"] = 900
    assert not compare(before, after)
    after[1]["results"][0]["ms"]["solo"] = 901
    after[2]["results"][0].update(preBytes=2000000, bytes=2300000)
    assert len(compare(before, after)) == 2
    after[2]["wan"] = True
    with pytest.raises(ValueError, match="网络配置"):
        compare(before, after)
    after[2]["wan"] = False
    after[2]["results"][0]["ms"].pop("original")
    with pytest.raises(ValueError, match="缺少点击"):
        compare(before, after)
    with pytest.raises(ValueError, match="至少需要三轮"):
        compare(before[:2], before[:2])


def test_score_stream_has_its_own_bounded_budget_and_counts_toward_total():
    row = {
        "name": "parts",
        "ms": {"solo": 45},
        "bytes": 3300000,
        "requests": 3,
        "preBytes": 2300000,
        "scoreBytes": 3000000,
        "preScoreBytes": 2000000,
        "voices": 3,
        "duration": 26,
        "scoreRequests": 1,
    }
    before = [{"settle": 2500, "results": [deepcopy(row)]} for _ in range(3)]
    after = deepcopy(before)
    assert not compare(before, after)
    after[0]["results"][0]["duration"] = 3
    assert "整谱传输超过" in compare(before, after)[0]
    after[0]["results"][0]["scoreRequests"] = 2
    with pytest.raises(ValueError, match="整谱传输"):
        compare(before, after)
    after = deepcopy(before)
    for report in after:
        report["results"][0].update(bytes=6500000, scoreBytes=6200000)
    assert "播放传输量回退" in compare(before, after)[0]
