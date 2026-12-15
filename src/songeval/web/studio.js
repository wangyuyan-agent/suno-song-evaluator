"use strict";

// 制作方案只读取已经通过后端校验的笔记，所有复制动作都由创作者发起。
window.createSunoSheet = ({
  plan,
  ctx,
  el,
  button,
  line,
  small,
  bold,
  box,
  playButton,
  roles,
  toast,
  display,
  download,
  add,
  formatDuration,
  onSwitch,
  phrase,
  recheck,
  preferredTrack,
}) => {
  const archived = plan.version === 1;
  const model = archived ? "v6-mini" : plan.suno_model;
  const actionNames = {
    revise: "局部精修",
    recompose: "重写一版",
    keep: "保留原版",
    verify: "先核实",
  };
  const order = Object.keys(roles);
  const songs = Object.values(plan.songs).sort(
    (a, b) => order.indexOf(a.role) - order.indexOf(b.role)
  );
  const titles = new Map(ctx.candidates.map((c) => [c.artifact_id, c.title]));
  const title = (s) => titles.get(s.artifact_id) || s.track;
  const caption = {
    recommend: "先听首选还差的那一句，再决定要不要动它。",
    none: "这组暂不采用。逐版挑出值得带到下一首里的写法。",
    abstain: "先回听有疑问的地方，证据充分后再决定。",
  }[plan.decision];
  const body = box("score-body");
  const tabs = box("score-tabs");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "切换作曲方案");
  const sheet = box(
    "section score-sheet",
    box(
      "score-mast",
      box(
        "",
        line(
          "SUNO   /   " + model + "   /   ADVANCED" + (archived ? "   ·   历史方案" : ""),
          "eyeline"
        ),
        el("h2", { text: "下一版，怎么写" }),
        line(caption)
      ),
      button("导出方案", {
        href: download,
        icon: "download",
        title: "保存包含本轮 Suno 方案的 Markdown 笔记",
      })
    ),
    tabs,
    body,
    line(
      "Astra 根据本次听评笔记整理。这里只提供建议，不会操作 Suno。你在 Suno 手动生成时会消耗 credits。",
      "score-colophon"
    )
  );
  sheet.dataset.model = model;
  const copy = (label, text, target) =>
    button(label, {
      variant: "quiet",
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast("已复制到剪贴板");
        } catch {
          if (target) {
            target.focus();
            target.select();
          } else {
            const manual = el("textarea", {
              readOnly: true,
              value: text,
              className: "textarea",
              "aria-label": "手动复制方案",
            });
            const dialog = el(
              "dialog",
              { className: "ear-modal score-copy-dialog", "aria-label": "手动复制方案" },
              [
                bold("请手动复制所选内容"),
                manual,
                button("关闭", { onClick: () => dialog.close() }),
              ]
            );
            dialog.addEventListener("close", () => dialog.remove());
            sheet.append(dialog);
            dialog.showModal();
            manual.focus();
            manual.select();
          }
          toast("已选中文本，可手动复制");
        }
      },
    });
  const field = (label, text, description = "") => {
    const entry = el("textarea", {
      readOnly: true,
      value: text,
      "aria-label": label,
      rows: Math.min(8, Math.max(2, Math.ceil(text.length / 65))),
      className: "score-text",
    });
    return box(
      "score-field",
      box("score-label", bold(label), copy("复制 " + label, text, entry)),
      description ? small(description) : null,
      entry
    );
  };
  const details = (label, ...children) =>
    el("details", { className: "score-more" }, [el("summary", { text: label }), ...children]);
  const part = (heading, text) => box("score-part", bold(heading), line(display(text)));
  const slider = (label, value, reason) =>
    box(
      "score-slider",
      box(
        "score-label",
        bold(label),
        el("strong", { className: "score-value", text: value + "%" })
      ),
      el("meter", { min: 0, max: 100, value, "aria-label": label }),
      line(reason)
    );

  function render(s) {
    Array.from(tabs.children).forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.track === s.track))
    );
    const point = { ...s.point, artifact_id: s.artifact_id };
    body.replaceChildren(
      box(
        "score-intro",
        box(
          "",
          line(actionNames[s.action] + "   /   " + title(s), "eyeline"),
          el("h3", { text: display(s.priority) })
        ),
        box(
          "ear-actions",
          playButton(point, "回听 "),
          add ? button("加入复听", { variant: "quiet", onClick: () => add(point) }) : null
        )
      ),
      box(
        "score-cue",
        bold(point.section),
        line(point.heard),
        small("原听评定位 · 请凭耳朵确认乐句边界")
      ),
      phrase(point),
      box(
        "score-parts",
        part("旋律走向", s.melody),
        part("节奏与句读", s.phrasing),
        part("和声与配器", s.arrangement)
      ),
      box("score-protect", bold("要留住的"), line(display(s.protect)))
    );
    const r = s.recipe;
    if (!r) {
      body.append(
        line(
          s.action === "verify"
            ? "这处需要你先核实，暂不给出生成参数。"
            : "这版值得原样保留，暂不建议消耗额度重做。",
          "score-footnote"
        )
      );
      return;
    }
    const brief = ctx.briefs.find((b) => b.id === s.brief_id);
    const raw = Object.entries(s.recorded)
      .map(([k, v]) => k + " = " + v)
      .join("  ·  ");
    const duration = r.duration_s ? "Custom · " + formatDuration(r.duration_s) : "Auto";
    const settings = [
      ["Vocal Gender", r.vocal_gender || "不指定"],
      ["Duration", duration],
      ["Max Mode", "Off"],
      ["Variety", r.variety],
      ["Personalize", "Off"],
    ];
    const exp = r.experiment;
    const variable = exp.field;
    const base =
      variable === "Styles" ? r.styles : variable === "Weirdness" ? r.weirdness : r.style_influence;
    const starter = [
      "Suno · Advanced · " + model + " / " + title(s),
      "Styles",
      r.styles,
      ...(r.exclude ? ["Exclude（如有此栏）", r.exclude] : []),
      "Lyrics · 沿用原词。以下仅为说明",
      r.lyrics_direction,
      ...(r.production_cue ? ["段落制作标记 · 对应段落前单独一行", r.production_cue] : []),
      ...(r.midi_direction ? ["MIDI 引导（可选）", r.midi_direction] : []),
      ...(r.section_prompt ? ["局部编辑 · 仅改选定段落", r.section_prompt] : []),
      "More Options",
      "Weirdness " + r.weirdness + "%",
      "Style Influence " + r.style_influence + "%",
      ...settings.map(([k, v]) => k + " " + v),
      "B 只改 " + variable,
      exp.alternative + (variable === "Styles" ? "" : "%"),
      "回听 · " + exp.listen_for,
      "回退 · " + exp.rollback,
    ].join("\n");
    const prompts = box(
      "score-prompts",
      field("Styles", r.styles),
      r.exclude ? field("Exclude", r.exclude, "仅在有该栏时使用。没有时可跳过。") : null,
      r.production_cue
        ? field("段落制作标记", r.production_cue, "在对应段落前单独一行。复制原词时不会自动插入。")
        : null,
      r.midi_direction ? part("MIDI 引导 · 可选", r.midi_direction) : null,
      box(
        "score-lyrics",
        bold("Lyrics"),
        line(r.lyrics_direction),
        small("上面是演唱说明，不要粘进歌词栏。"),
        brief?.lyrics
          ? details(
              "查看与复制本轮原词",
              field("原词", brief.lyrics, "直接取自本轮创作要求，保留原有字句与换行。")
            )
          : null
      ),
      r.section_prompt
        ? details(
            "只想改这一段？",
            line(
              archived
                ? "从原曲核对完整乐句。没有局部编辑入口就用上面的整曲 Styles。"
                : "选中原曲中这句前后的完整乐句。用 " + model + " 文字编辑描述想改的细节，回听接缝和没改的段落。没有局部编辑入口时，可用上面的整曲 Styles。"
            ),
            field("局部提示词", r.section_prompt)
          )
        : null
    );
    const controls = box(
      "score-controls",
      box("score-label", el("h4", { text: "More Options" }), small("A · 建议起点")),
      slider("Weirdness", r.weirdness, r.weirdness_reason),
      slider("Style Influence", r.style_influence, r.style_reason),
      box(
        "score-settings",
        ...settings.map(([k, v]) => box("score-setting", el("span", { text: k }), bold(v)))
      ),
      line(r.setup_reason),
      small(
        archived
          ? "保留当时的参数，选项以实际界面为准。"
          : (r.variety === "0"
              ? "Variety 设为 0，保留写好的风格词。"
              : "Variety 允许系统调整风格词。") + "两版先关闭 Max Mode，避免额外消耗。"
      ),
      raw
        ? details("查看历史参数", line(raw), small("原始字段只作对照，未换算成新版滑杆。"))
        : small("本版没有可靠的原滑杆记录。")
    );
    body.append(
      box(
        "score-howto",
        box(
          "",
          el("h4", { text: "A  ·  先按这版试" }),
          line(
            archived
              ? "此份历史方案按 v6-mini 编写，原有参数已保留。"
              : "Suno → Songs → Advanced → " + model + "。复用原曲提示时，重新核对模型和原词。可用选项以你的账号为准。"
          )
        ),
        copy("复制试验清单", starter)
      ),
      box("score-columns", prompts, controls),
      box(
        "score-test",
        el("h4", { text: "B  ·  只改 " + variable }),
        line("固定歌词、模型和其余设置。生成结果有随机性，重点听同一句的变化。"),
        variable === "Styles"
          ? field("Styles B", exp.alternative)
          : box(
              "score-delta",
              bold(variable),
              el("span", { text: base + "%  →  " + exp.alternative + "%" })
            ),
        part("对照听什么", exp.listen_for),
        part("何时退回", exp.rollback),
        recheck ? button("带这版比较修改稿", { onClick: () => recheck(s.artifact_id) }) : null
      )
    );
  }

  for (const s of songs) {
    const tab = button("", {
      title: title(s),
      onClick: () => {
        onSwitch?.();
        render(s);
      },
    });
    tab.dataset.track = s.track;
    tab.setAttribute("aria-label", s.track + " " + roles[s.role] + " · " + title(s));
    tab.append(
      bold(s.track),
      el("span", {}, [
        roles[s.role],
        el("span", { className: "score-tab-title", text: " · " + title(s) }),
      ])
    );
    tabs.append(tab);
  }
  render(songs.find((s) => s.track === preferredTrack) || songs[0]);
  return sheet;
};
