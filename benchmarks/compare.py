"""比较两份本机结果，若输出不同、媒体预加载或资源消耗明显回退则返回非零。"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from statistics import median


def _rows(rows: list[dict], keys: tuple[str, ...]) -> dict[str, dict]:
    if len(rows) < 2:
        raise ValueError("每个场景需要首次与至少一次重复测量")
    return {
        "首次": {k: rows[0][k] for k in keys},
        "重访": {k: median(r[k] for r in rows[1:]) for k in keys},
    }


def _results(data: dict) -> dict:
    if "runs" in data:
        return {"measurement": data}
    if "samples" not in data:
        return data
    groups = {}
    for sample in data["samples"]:
        groups.setdefault(sample["label"], {"runs": []})["runs"].append(sample)
    for group in groups.values():
        if [row["repeat"] for row in group["runs"]] != list(range(len(group["runs"]))):
            raise ValueError("页面测量顺序不完整")
    return groups


def compare(before: dict, after: dict) -> list[str]:
    errors = []
    if "turns" in before:
        for field in ("turns", "notes", "output_digest"):
            if not before.get(field) or before[field] != after.get(field):
                errors.append(f"长谱的 {field} 不同")
        if not after.get("separated"):
            errors.append("二度和弦的符头重叠")
        if len(before["ms"]) < 3 or len(before["ms"]) != len(after["ms"]):
            raise ValueError("长谱测量次数不匹配或不足")
        old = median(before["ms"][1:])
        value = median(after["ms"][1:])
        print(f"长谱翻页耗时中位数 {old:.1f} → {value:.1f} ms")
        if value > max(old * 1.3, old + 5):
            errors.append("乐器分谱翻页变慢")
        return errors
    browser = "samples" in before
    if before.get("latency", 0) != after.get("latency", 0):
        raise ValueError("请使用相同的网络延迟配置")
    a, b = _results(before), _results(after)
    if not a or a.keys() != b.keys():
        raise ValueError("两次测量必须覆盖相同的场景")
    # 微秒级请求易受调度影响。同时要求超过相对和绝对阈值。
    budgets = (
        {"ms": (1.30, 25), "bytes": (1.05, 512), "cpu": (1.35, 15)}
        if browser
        else {"wall_ms": (1.25, 1), "cpu_ms": (1.25, 1), "media_added_bytes": (1, 0)}
    )
    for scenario in a:
        base, new = a[scenario], b[scenario]
        metrics = budgets
        if len(base["runs"]) != len(new["runs"]):
            raise ValueError("请用相同的重复次数进行对比")
        if "response_bytes" in base["runs"][0]:
            metrics = {**budgets, "response_bytes": (1.05, 64)}
        if not browser:
            for field in (
                "output_digest",
                "files",
                "seconds",
                "windows",
                "notes",
                "trials",
                "pairs",
            ):
                if base.get(field) != new.get(field):
                    errors.append(f"{scenario} 的 {field} 不同，请先核对输入与结果")
            if not base.get("output_digest"):
                raise ValueError("缺少输出摘要")
            first = max(r["rss_peak_bytes"] for r in base["runs"])
            second = max(r["rss_peak_bytes"] for r in new["runs"])
            print(f"{scenario} 峰值 RSS  {first:,} → {second:,} B")
            if second > max(first * 1.15, first + (8 << 20)):
                errors.append(f"{scenario} 的峰值内存回退")
        elif any(r["audio_requests"] or r["media"] for r in new["runs"]):
            errors.append(f"{scenario} 在播放前请求了原音频")
        original = _rows(base["runs"], tuple(metrics))
        updated = _rows(new["runs"], tuple(metrics))
        for phase in original:
            parts = []
            for key, (ratio, offset) in metrics.items():
                old, value = original[phase][key], updated[phase][key]
                if value > max(old * ratio, old + offset):
                    errors.append(f"{scenario} {phase} {key} 回退")
                parts.append(f"{key} {old:,.3f} → {value:,.3f}")
            print(scenario, phase, "   ".join(parts))
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    args = parser.parse_args()
    errors = compare(
        json.loads(args.before.read_text()), json.loads(args.after.read_text())
    )
    if errors:
        raise SystemExit("\n".join(errors))


if __name__ == "__main__":
    main()
