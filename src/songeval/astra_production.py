"""将已核验的逐版听评转成可以手动带回 Suno Advanced 的制作方案。"""

from __future__ import annotations

import re
from typing import Annotated, Literal, get_args

from pydantic import Field, model_validator

from .astra import AstraError, Label, Schema, Text
from .models import CreativeBriefVersion, GenerationEvent
from .util import canonical_json, content_hash

Percent = Annotated[int, Field(ge=0, le=100)]
SunoModel = Literal["v6.1", "v6", "v6.1-wild"]
DEFAULT_MODEL: SunoModel = "v6.1"
PLAN_VERSION = 3
BATCH_SIZE = 4
MAX_BYTES = 215_000

# 顺序也是界面顺序。只有制作阶段接收目标模型，初听和选版不随之变化。
PROFILES = {
    "v6.1": (
        "精细控制",
        "逐段安排人声、伴奏和收尾，保留原有旋律与歌词。",
        """以精确复现意图为主。写清具体声部在目标段落的进入、退让和收束，
有依据时细化多语言咬字、对唱交接或后段音色稳定性。保留动机时优先用克制的
Weirdness 与清晰的 Style Influence，具体起点取决于听评，别机械沿用旧参数。""",
    ),
    "v6": (
        "延续旧版",
        "沿用标准 v6 的写法，适合与原有版本做单变量对照。",
        """沿用标准 v6 写法。让整曲 Styles 先明确最重要的主唱、配器和动机，
再给出可独立使用的局部编辑句。优先与已知旧版设置形成单变量对照。
不依赖新版制作标记，production_cue 和 midi_direction 都填 null。""",
    ),
    "v6.1-wild": (
        "探索变化",
        "保留辨识度，探索旋律、音色或配器的一处变化。",
        """保留原词和最有辨识度的音乐锚点，只开放一个探索方向，如旋律走向、
音色或乐器组合。明确哪些地方可变、哪些变化一出现就回退。模型本身变化较大，
不要同时放宽多个滑杆，不把提高 Weirdness 或 Variety 当作必选步骤。""",
    ),
}


def catalog() -> dict:
    return {
        "default_suno_model": DEFAULT_MODEL,
        "suno_models": [
            {"id": key, "label": PROFILES[key][0], "hint": PROFILES[key][1]}
            for key in get_args(SunoModel)
        ],
    }


def supported(version: int | None, model: str | None) -> bool:
    """已保存的方案按写入时的协议校验，不能随新默认值失效。"""
    if version == 1:
        return model in (None, "v6-mini")
    if version == 2:
        return model == "v6"
    return version == PLAN_VERSION and model in get_args(SunoModel)


def complete_prompt(value: str) -> bool:
    """避免结构化输出在字符上限处硬截英文提示词。"""
    return (
        15 <= len(value) <= 800
        and value.endswith(".")
        and not value.endswith("..")
        and re.search("[a-zA-Z]", value) is not None
        and re.search(r"[\u3400-\u9fff]", value) is None
    )


class Experiment(Schema):
    field: Literal["Styles", "Weirdness", "Style Influence"]
    alternative: Text | Percent
    listen_for: Text
    rollback: Text


class Recipe(Schema):
    styles: Text
    exclude: Text | None
    lyrics_direction: Text
    section_prompt: Text | None
    production_cue: Text | None
    midi_direction: Text | None
    weirdness: Percent
    weirdness_reason: Text
    style_influence: Percent
    style_reason: Text
    variety: Literal["0", "Normal"]
    vocal_gender: Literal["Male", "Female"] | None
    duration_s: int | None = Field(ge=1, le=480)
    setup_reason: Text
    experiment: Experiment

    @model_validator(mode="after")
    def single_change(self):
        exp = self.experiment
        current = {
            "Styles": self.styles,
            "Weirdness": self.weirdness,
            "Style Influence": self.style_influence,
        }[exp.field]
        if type(current) is not type(exp.alternative) or current == exp.alternative:
            raise ValueError("对照版仅允许改变指定的一项，且两版必须有差异")
        prompts = [self.styles]
        if self.section_prompt:
            prompts.append(self.section_prompt)
        if isinstance(exp.alternative, str):
            prompts.append(exp.alternative)
        if not all(complete_prompt(value) for value in prompts):
            raise ValueError("英文提示词过长或可能被截断")
        if self.exclude and len(self.exclude) > 500:
            raise ValueError("排除项过长")
        if self.production_cue and not re.fullmatch(
            r"\[[A-Za-z][A-Za-z0-9 ,.:/()'&+\-]{2,158}\]", self.production_cue
        ):
            raise ValueError("段落标记必须是单个英文方括号指令")
        return self


class Direction(Schema):
    track: Label
    moment: Label
    action: Literal["revise", "recompose", "keep", "verify"]
    priority: Text
    protect: Text
    melody: Text
    phrasing: Text
    arrangement: Text
    recipe: Recipe | None

    @model_validator(mode="after")
    def actionable(self):
        if (self.recipe is not None) != (self.action in {"revise", "recompose"}):
            raise ValueError("只有有依据的精修或重构才提供生成参数")
        return self


class SunoPlan(Schema):
    songs: list[Direction] = Field(min_length=1, max_length=BATCH_SIZE)


PROMPT = """你是这组候选的作曲与制作顾问。此步没有新音频，只依据已核验的两遍笔记、
整组选版、原始创作约束与参考意见。不要再评名次。简短、具体地写给会用 Suno 的创作者。
tracks 的每个编号恰好给一份不同的方案，只能引用本曲所列的一个 moment.id。
即使是首选也要指出最值得改的一处。整批 none 时仍要找共同症结和各自可救的音乐材料，
可以从某版借鉴一处写法再重新作曲，不得另立赢家。abstain 时全部先 verify。
有清楚收益用 revise（小修）或 recompose（新写一版）。确实不值得冒险用 keep，
证据不足或需先听清时用 verify，后两者 recipe 为 null，明确如何验证，勿强造问题。
priority 一句话说明先动哪里、为什么，protect 写具体不能损失的听感。
melody 写旋律动机、走向和落点，phrasing 写节奏、句读、重音与留白，
arrangement 写和声张力、配器进退或声部关系。结合具体段落或歌词，说明改法和听感目标。
不可把想尝试的拍数或音高说成测得的事实。尊重冻结歌词和硬约束，不改字、增删词或改序。
使用 Songs → Advanced，全程固定本次指定的 Suno 目标版本。原曲的生成模型可能不同。
把具体的音乐关系写成自然语言，先说人声与乐器的角色，再点出哪个段落怎样变化、
哪些动机与质感要保留。区别重新生成一首歌的 Styles 和仅改一处的局部编辑指令。
recipe.styles 是可以独立粘入 Styles 的简练英文音乐提示词，不引用候选编号、旧笔记、
不存在的参考输入或艺人名。正向写清风格、配器、人声、曲式，以及这一处的作曲动作。
exclude 只写英文排除词列表，无需则 null。即使界面没有 Exclude 也要让 Styles 自足。
lyrics_direction 是中文演唱或段落操作说明，别输出改写歌词，别建议将说明粘进歌词。
section_prompt 仅当可局部修时给出英文自然语言编辑指令，明确从哪句或哪一段开始、
在哪个换气点收束，只改这里，具体写出其他部分要保留什么。其余 null。
原始 recorded 是可能跨模型的历史原始字段，缺失即未知，不可反推、宣称原参数或准确换算。
以下数值仅作为下一轮手动实验起点，绝非评分。Weirdness 与 Style Influence 各给
0 到 100 整数和独立的中文听感理由，前者 50 常规，越低越稳，后者越高越贴 Styles。
精修与固定 Styles 的单变量对照使用 Variety "0" 保持风格词。
重写时才可选 "Normal" 允许系统调整风格描述。Vocal Gender 只在明确指定声线时填
Male 或 Female，其他含器乐填 null。Duration 默认 Auto 即 null，确有目标才给自定义秒数。
初试 A/B 的 Max Mode 与 Personalize 固定 Off。setup_reason 解释本曲其他选项的取舍，
若为两分钟以上长曲、贴近原版的 Cover 或人声稳定性关键，可建议定稿时单独尝试
开启 Max Mode 并提醒额外消耗。不将开关作为初试 A/B 的第二个变量。
experiment 是对上述起点 A 的单变量对照 B。只选一个最值得试的变量。
若 field 为 Styles，alternative 给只改一个音乐动作的完整英文 Styles，保留其余措辞；
若为滑杆则给不同的整数值。listen_for 写对照回听哪个细节，rollback 写什么损失要退回。
禁止声称能锁定旋律、保证生成或已操作 Suno。每段中文一两句，不套用通用模板。
严格控制长度：Styles 只写 50–75 个英文单词，约 450 字符。不要抄全原要求，精炼重写。
Styles A、Styles B 和 section_prompt 都必须是纯英文、以英文句点 . 结尾的完整文本，
不用中文、引用歌词或省略号。section_prompt 限 45 个单词。Exclude 限 20 个英文词组。"""


def prompt_for(model: SunoModel) -> str:
    instructions = f"目标模型为 Suno {model}。\n{PROFILES[model][2]}"
    if model != "v6":
        instructions += """
每份可执行的 recipe 给出 production_cue，一条只用于目标段落的英文制作指令，
用一对方括号包住，最多 160 个 ASCII 字符。例如 [Chorus: soften the guitar]。
仅用英文字母开头，可含空格、数字、英文逗号、句点、冒号、斜线、圆括号、直引号、
&、+、连字符。不要写歌词，标记勿混入 Styles 或原词。lyrics_direction 说明位置。
midi_direction 只有在需要保留具体旋律或节奏时才给出中文的可选 MIDI 引导建议，
说明若已有核对过的 MIDI 应用哪一段，不能假设已提供文件，其他情况填 null。"""
    return PROMPT + "\n" + instructions


def recorded_sliders(brief: CreativeBriefVersion, event: GenerationEvent) -> dict:
    """只取明确的数值字段，不转发原始 payload、来源说明或未识别的参数。"""
    values = {}
    for key in ("weirdness_constraint", "style_weight"):
        parameter = event.parameters.get(key)
        value = parameter.value if parameter else brief.raw_sliders.get(key)
        if type(value) in (int, float) and 0 <= value <= 1:
            values[key] = value
    return values


def evidence(review: dict) -> dict:
    """只传匿名笔记及已核实的定位。旧结论与补做方案使用同一份文字输入。"""
    verdict = review["verdict"]
    by_label = {t["label"]: t for t in review["tracks"].values()}
    tracks = {}
    for choice in verdict["choices"]:
        label = choice["track"]
        track = by_label[label]
        edits = [e for e in verdict["edits"] if e["track"] == label]
        points = {
            m["id"]: m
            for stage in ("revisit", "first")
            for part in track[stage]
            for m in part["moments"]
        }
        # 优先保留选版与修改引用，长曲不重复发送所有段落逐字笔记。
        keys = [*choice["evidence"], *(e["moment"] for e in edits), *points]
        selected = list(dict.fromkeys(keys))[:10]
        tracks[label] = {
            "role": choice["role"],
            "reason": choice["reason"],
            "tradeoff": choice["tradeoff"],
            "moments": [points[key] for key in selected],
            "edits": edits,
            "melody_hook": track["first"][0]["melody_hook"],
            "arrangement_arc": track["first"][0]["arrangement_arc"],
            "intent_fit": track["revisit"][0]["intent_fit"],
            "readiness": track["revisit"][-1]["readiness"],
        }
    return {
        "decision": verdict["decision"],
        "direction": review["intent"],
        "reasoning": verdict["reasoning"],
        "shared_problem": verdict["shared_problem"],
        "reference_insight": verdict["reference_insight"],
        "uncertainty": verdict["uncertainty"],
        "tracks": tracks,
    }


def batches(inputs: dict) -> list[list[str]]:
    # 同一目标的候选共享一份歌词。不同目标分开，避免串用别版的冻结词。
    groups: dict[str, list[str]] = {}
    for label, item in sorted(inputs.items()):
        groups.setdefault(content_hash(item["brief"]), []).append(label)
    return [
        group[i : i + BATCH_SIZE]
        for group in groups.values()
        for i in range(0, len(group), BATCH_SIZE)
    ]


def output_limit(count: int) -> int:
    return 1400 + 1800 * count


def payload(history: dict, inputs: dict, group: list[str], model: SunoModel) -> dict:
    context = {
        **history,
        "suno_model": model,
        "brief": inputs[group[0]]["brief"],
        "tracks": {
            label: {
                **history["tracks"][label],
                "recorded": inputs[label]["recorded"],
            }
            for label in group
        },
    }
    if len(canonical_json(context).encode()) > MAX_BYTES:
        raise AstraError("方案所需笔记与创作要求过长，请缩小听评范围。")
    return context


def produce(history: dict, inputs: dict, call, model: SunoModel) -> dict:
    songs = {}
    groups = batches(inputs)
    for index, group in enumerate(groups, 1):
        context = payload(history, inputs, group, model)

        def checked(result: SunoPlan, context=context):
            tracks = context["tracks"]
            if sorted(s.track for s in result.songs) != sorted(tracks):
                raise AstraError("Suno 方案没有逐一覆盖本次候选。")
            for song in result.songs:
                if song.moment not in {m["id"] for m in tracks[song.track]["moments"]}:
                    raise AstraError("Suno 方案引用了其他版本或不存在的片段。")
                if context["decision"] == "abstain" and song.action != "verify":
                    raise AstraError("证据不足时需先复听，不能给出生成指令。")
                if recipe := song.recipe:
                    if model == "v6" and (
                        recipe.production_cue or recipe.midi_direction
                    ):
                        raise AstraError("标准 v6 方案包含不适用的新版提示。")
                    if model != "v6" and not recipe.production_cue:
                        raise AstraError("作曲方案缺少目标段落的制作标记。")
            return result.songs

        directions = call(
            f"Suno {model} 作曲方案 · {index}/{len(groups)}",
            prompt_for(model),
            context,
            [],
            SunoPlan,
            output_limit(len(group)),
            checked,
        )
        for song in directions:
            source = inputs[song.track]
            track = context["tracks"][song.track]
            point = next(m for m in track["moments"] if m["id"] == song.moment)
            songs[song.track] = {
                **song.model_dump(),
                "artifact_id": source["artifact_id"],
                "brief_id": source["brief_id"],
                "recorded": source["recorded"],
                "role": track["role"],
                "point": point,
            }
    return {
        "version": PLAN_VERSION,
        "suno_model": model,
        "decision": history["decision"],
        "songs": songs,
    }
