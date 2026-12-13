"""混音乐器分谱。音高和时间只能来自本地实测，Astra 只负责听辨并关联声部。"""

from __future__ import annotations

import struct
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, StringConstraints

from . import note_trace
from .astra import AstraError, Label, Schema, Text

OUTPUT_LIMIT = 3200
MAX_SECONDS = 30


class Instrument(Schema):
    name: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=12)
    ]
    confidence: Literal["high", "medium"]
    timbre: Label
    note_ids: list[int] = Field(min_length=1, max_length=180)


class Ensemble(Schema):
    parts: list[Instrument] = Field(max_length=6)
    uncertainty: Text


PROMPT = """请逐句听这一段匿名混合录音，辨别同时演奏的乐器和人声。为创作者做随听分谱。
先独立听音色、起音与衰减、咬字和声像，再和候选谱峰对齐。candidates 每行为
[编号, MIDI 实际音高, 起点毫秒, 终点毫秒]，时间相对本片开头。谱峰有漏检、泛音与噪声。
只把你确实听见、与该声部音高及时间同时吻合的编号放入 note_ids，按起音顺序排列。
选择可连成乐句的主干音。可保留听得清的和弦与声部重叠，但同一编号全局最多一次。
不要按高低音区猜乐器，不把同一人声的倍频或颤音解释成伴奏。排除模糊归属、碰撞、混响及鼓声。
每个可辨声部独占一行。
name 写有把握的中文乐器名（如木吉他、大提琴）或人声角色（如主唱、和声）。
无法辨别具体乐器时只写到乐器族或奏法（如弦乐、低音拨弦），并在 uncertainty 中说明。
timbre 用一句话说明能听到的音色依据。
confidence 只保留 high 或 medium。尽量覆盖有证据的整段，尤其注意同音区的不同乐器。
独奏只列一行。若不能可靠关联任何音，parts 返回空数组。uncertainty 一句说明最不确定之处，
也可指出未能记谱的无固定音高打击乐。不要猜人名，不宣称已有分轨或精确原谱。"""


def candidates(path: Path, start: float, end: float) -> dict:
    try:
        notes = note_trace.excerpt_notes(path, start, end)
    except (OSError, RuntimeError, ValueError) as exc:
        raise AstraError("无法读取这段音频，请检查原录音或换一个乐句。") from exc
    if not notes:
        raise AstraError("这段没有足够稳定的音高，未发送。请换一个乐句或导入独立分轨。")
    return {
        "duration_ms": round((end - start) * 1000),
        "candidates": [
            [index, n.midi, round(n.start_s * 1000), round(n.end_s * 1000)]
            for index, n in enumerate(notes, 1)
        ],
    }


def resolve(ensemble: Ensemble, context: dict, start: float, end: float) -> dict:
    indexed = {row[0]: row[1:] for row in context["candidates"]}
    parts = []
    used = set()
    names = set()
    for instrument in ensemble.parts:
        name = instrument.name
        if name in names:
            raise AstraError("同名声部重复，未采用这份分谱。")
        names.add(name)
        notes = []
        for index in instrument.note_ids:
            if index not in indexed or index in used:
                raise AstraError("分谱包含重复或不存在的音符，未采用这份结果。")
            used.add(index)
            midi, lo, hi = indexed[index]
            onset = max(start, round(start + lo / 1000, 6))
            stop = min(end, round(start + hi / 1000, 6))
            if stop <= onset:
                raise AstraError("分谱音符超出选段，未采用这份结果。")
            notes.append({"midi": midi, "start_s": onset, "end_s": stop})
        parts.append(
            {
                **instrument.model_dump(exclude={"note_ids"}),
                "notes": sorted(notes, key=lambda n: (n["start_s"], n["midi"])),
            }
        )
    return {"parts": parts, "uncertainty": ensemble.uncertainty}


def _delta(ticks: int) -> bytes:
    """标准 MIDI 可变长时间差。"""
    out = [ticks & 127]
    while ticks := ticks >> 7:
        out.append(128 | (ticks & 127))
    return bytes(reversed(out))


def export_midi(result: dict, index: int | None = None) -> bytes:
    """以片段开头为零点，每 tick 一毫秒。原混音未给定乐器音色库或拍号。"""
    if not result or result.get("mode") != "parts" or not result.get("parts"):
        raise AstraError("当前记录没有可导出的乐器分谱。")
    parts = result["parts"]
    if index is not None:
        if not 0 <= index < len(parts):
            raise AstraError("此处没有这个声部。")
        parts = [parts[index]]
    start = result["excerpts"][0]["start_s"]

    def track(events: bytes) -> bytes:
        data = events + b"\x00\xff\x2f\x00"
        return b"MTrk" + struct.pack(">I", len(data)) + data

    output = bytearray(b"MThd" + struct.pack(">IHHH", 6, 1, len(parts) + 1, 1000))
    output.extend(track(b"\x00\xff\x51\x03" + (1_000_000).to_bytes(3, "big")))
    for channel, part in enumerate(parts):
        name = part["name"].encode("utf-8")
        data = bytearray(b"\x00\xff\x03" + _delta(len(name)) + name)
        events = []
        for note in part["notes"]:
            onset = max(0, round((note["start_s"] - start) * 1000))
            end = max(onset + 1, round((note["end_s"] - start) * 1000))
            events.append((onset, 0x90 | channel, note["midi"], 76))
            events.append((end, 0x80 | channel, note["midi"], 0))
        last = 0
        # 同一时刻先松键再按键，不指定原录音中无法确认的 Program Change。
        for t, op, pitch, velocity in sorted(events):
            data.extend(_delta(t - last))
            data.extend([op, pitch, velocity])
            last = t
        output.extend(track(data))
    return bytes(output)
