"""单独导出可回听的制作笔记，不改写正式发布报告。"""

from __future__ import annotations

import html
import re

from .astra import AstraError
from .astra_production import PROFILES
from .models import ProjectManifest
from .reporting import _time

ROLES = {
    "first": "首选",
    "alternate": "备选",
    "keep": "保留",
    "eliminate": "淘汰",
    "uncertain": "待定",
}
OPERATIONS = {
    "replace_section": "Replace Section",
    "edit_lyrics": "Edit Lyrics",
    "extend": "Extend",
    "crop": "Crop",
    "retry": "调整方向再试",
}
VOTES = {"A": "A 段", "B": "B 段", "tie": "无明显偏好", "uncertain": "无法确定"}


def _text(value: str) -> str:
    # 曲名、模型回复和提问都只按纯文本排版，避免插入远程图片或 HTML。
    flat = " ".join(value.split())
    return re.sub(r"([\\`*_{}\[\]#!|])", r"\\\1", html.escape(flat, quote=False))


def _range(span: dict) -> str:
    return f"{_time(span['start_s'])} – {_time(span['end_s'])}"


def _production(plan: dict, titles: dict) -> list[str]:
    actions = {
        "revise": "局部精修",
        "recompose": "重写一版",
        "keep": "保留原版",
        "verify": "先核实",
    }
    model = "v6-mini" if plan["version"] == 1 else plan["suno_model"]
    lines = [
        f"## Suno 作曲方案 · {model}"
        + ("（历史）" if model == "v6-mini" else f"（{PROFILES[model][0]}）"),
        {
            "recommend": "首选也可以继续打磨。",
            "none": "整批不采用，以下只提供下一版的思路。",
            "abstain": "证据不足，先复听再决定。",
        }[plan["decision"]],
        "依据原听评笔记整理，未再次发送音频。参数是新一轮试验起点，不能保证生成效果。",
        f"在 Songs → Advanced 选择 {model}，复用原曲提示时请再次核对模型。"
        "保持原词顺序与字句，中文说明勿粘进 Lyrics。手动生成会消耗 Suno credits。",
    ]
    for item in sorted(
        plan["songs"].values(), key=lambda i: list(ROLES).index(i["role"])
    ):
        point = item["point"]
        lines += [
            f"### {item['track']} · {titles[item['artifact_id']]}"
            f" · {actions[item['action']]}",
            f"**{_range(point)}** · {_text(point['section'])}"
            f" · {_text(point['heard'])}",
            _text(item["priority"]),
            "保留 · " + _text(item["protect"]),
            "旋律 · " + _text(item["melody"]),
            "节奏与句读 · " + _text(item["phrasing"]),
            "和声与配器 · " + _text(item["arrangement"]),
        ]
        if not (recipe := item["recipe"]):
            continue
        lines.extend(["**Styles · A**", "> " + _text(recipe["styles"])])
        if recipe["exclude"]:
            lines.extend(["**Exclude · 如有此栏**", "> " + _text(recipe["exclude"])])
        lines.append("Lyrics · " + _text(recipe["lyrics_direction"]))
        if cue := recipe.get("production_cue"):
            lines.extend(
                [
                    "**段落制作标记** · 在对应段落前另起一行，保留原词。",
                    f"`{cue}`",
                ]
            )
        if midi := recipe.get("midi_direction"):
            lines.append("MIDI 引导（可选） · " + _text(midi))
        if recipe["section_prompt"]:
            lines.extend(
                ["**局部编辑 · 仅当可用时**", "> " + _text(recipe["section_prompt"])]
            )
        if raw := item["recorded"]:
            lines.append(
                "历史字段，未经跨版本换算 · "
                + " / ".join(f"`{k}={v}`" for k, v in raw.items())
            )
        duration = (
            f"Custom · {_time(recipe['duration_s'])}"
            if recipe["duration_s"]
            else "Auto"
        )
        lines.extend(
            [
                "**More Options · A**",
                f"Weirdness {recipe['weirdness']}% · "
                + _text(recipe["weirdness_reason"]),
                f"Style Influence {recipe['style_influence']}% · "
                + _text(recipe["style_reason"]),
                f"Variety {recipe['variety']}"
                f" / Vocal Gender {recipe['vocal_gender'] or '不指定'}"
                f" / Duration {duration} / Max Mode Off / Personalize Off",
                _text(recipe["setup_reason"]),
            ]
        )
        exp = recipe["experiment"]
        value = exp["alternative"]
        lines.extend(
            [
                f"**对照 B · 只改 {exp['field']}**",
                "> " + (_text(value) if isinstance(value, str) else f"{value}%"),
                "回听 · " + _text(exp["listen_for"]),
                "回退 · " + _text(exp["rollback"]),
            ]
        )
    return lines


def render_notes(job: dict, manifest: ProjectManifest) -> str:
    result = job.get("result")
    if job["project_id"] != manifest.project_id or not result:
        raise AstraError("仅能导出本项目已完成的听评。")
    titles = {a.id: _text(a.title or a.id) for a in manifest.artifacts}
    lines = [
        f"# {_text(manifest.title)} · Astra 听评",
        f"{_text(result['model'])} · {_text(job['created_at'])} · {_text(job['id'])}",
        "> 本文是模型听感与制作建议。时间点供回听核对，最终选择由创作者决定。",
    ]
    if result["mode"] == "production":
        lines.append("对应听评 · " + _text(result["review_id"]))
        return "\n\n".join(lines + _production(result["production"], titles)) + "\n"
    if result["mode"] == "parts":
        span = result["excerpts"][0]
        lines += [
            "## 乐器分谱 · 混音听辨",
            f"{titles[span['artifact_id']]} · {_range(span)}",
            "乐器与人声 · "
            + ("、".join(_text(p["name"]) for p in result["parts"]) or "暂无法确认"),
            "仅展示有音高依据的近似声部，时间对应原录音。听评室可在本机估计各声部供试听，可能串音。",
        ]
        for part in result["parts"]:
            confidence = "较高" if part["confidence"] == "high" else "中等"
            lines += [
                f"### {_text(part['name'])} · 把握{confidence}",
                _text(part["timbre"]),
            ]
            names = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"]
            lines.append(
                "  \n".join(
                    f"{n['start_s']:.2f}–{n['end_s']:.2f} s　"
                    f"{names[n['midi'] % 12]}{n['midi'] // 12 - 1}"
                    for n in part["notes"]
                )
            )
        lines.append("仍需核实 · " + _text(result["uncertainty"]))
        return "\n\n".join(lines) + "\n"
    if result["mode"] != "review":
        lines += ["## 复听问题", _text(result["question"])]
        for letter, span in zip("ABCD", result["excerpts"], strict=False):
            lines.append(
                f"**{letter}** · {titles[span['artifact_id']]} · {_range(span)}"
            )
        if result["mode"] == "ask":
            answer = result["answer"]
            lines.extend(
                [
                    _text(answer["answer"]),
                    "依据片段 · " + "、".join(answer["evidence"]),
                    "仍需核实 · " + _text(answer["uncertainty"]),
                    "下一步 · " + _text(answer["next_step"]),
                ]
            )
        else:
            lines.append("换序复听 · " + VOTES[result["consensus"]])
            for order, vote in zip(
                ("原顺序", "A 与 B 对调"), result["rounds"], strict=True
            ):
                lines.append(f"**{order}** · {_text(vote['reason'])}")
        return "\n\n".join(lines) + "\n"

    tracks = {item["label"]: item for item in result["tracks"].values()}
    names = {item["label"]: titles[key] for key, item in result["tracks"].items()}
    verdict = result["verdict"]
    decision = {
        "recommend": "建议优先精修",
        "none": "整批暂不采用",
        "abstain": "暂缓选版",
    }
    moments = {
        m["id"]: m
        for track in tracks.values()
        for stage in ("first", "revisit")
        for part in track[stage]
        for m in part["moments"]
    }
    choices = sorted(verdict["choices"], key=lambda c: list(ROLES).index(c["role"]))
    lines.extend(
        [
            "## " + decision[verdict["decision"]],
            _text(verdict["headline"]),
            *[
                f"- **{ROLES[c['role']]}** · {c['track']} · {names[c['track']]}"
                for c in choices
            ],
            "仅论音乐表现 · " + names.get(verdict["musical_favorite"], "无法确定"),
            _text(verdict["reasoning"]),
        ]
    )
    if verdict["shared_problem"]:
        lines.append("整批共性 · " + _text(verdict["shared_problem"]))
    if result.get("notes_condensed"):
        lines.append("整组比较使用了分段笔记摘录，逐版细听保留了两遍完整记录。")
    lines.append("仍需核实 · " + _text(verdict["uncertainty"]))
    if ref := result["reference"]:
        lines += [
            "## 参考段",
            titles[ref["artifact_id"]] + " · " + _range(ref),
            _text(verdict["reference_insight"]),
        ]
    for c in choices:
        label = c["track"]
        track = tracks[label]
        lines.extend(
            [
                f"## {ROLES[c['role']]} · {label} · {names[label]}",
                _text(c["reason"]),
                "取舍 · " + _text(c["tradeoff"]),
                "整组选版直接听到的区间 · " + _range(track["excerpt"]),
            ]
        )
        for part in track["revisit"]:
            if match := part.get("reference_match"):
                if match["moment"]:
                    lines.append("参考对应处 · " + _range(moments[match["moment"]]))
                else:
                    lines.append("没有定位到可靠的参考对应处。")
                lines += [
                    "保留 · " + _text(match["retained"]),
                    "差异 · " + _text(match["difference"]),
                ]
        lines.append("### 判断依据")
        for key in dict.fromkeys(c["evidence"]):
            m = moments[key]
            lines.extend(
                [
                    f"**{_range(m)}** · {_text(m['section'])}",
                    _text(m["heard"]) + " " + _text(m["interpretation"]),
                ]
            )
    if verdict["edits"]:
        lines.append("## 修改与回退")
    for edit in verdict["edits"]:
        lines.extend(
            [
                f"### {edit['track']} · {OPERATIONS[edit['operation']]} · "
                + _range(moments[edit["moment"]]),
                _text(edit["change"]),
                "保护 · " + _text(edit["protect"]),
                "> " + _text(edit["prompt"]),
                "改后复核 · " + _text(edit["check_after"]),
            ]
        )
    if result.get("production"):
        lines.extend(_production(result["production"], titles))
    if result.get("production_error"):
        lines.append("Suno 方案未完成 · " + _text(result["production_error"]))
    return "\n\n".join(lines) + "\n"
