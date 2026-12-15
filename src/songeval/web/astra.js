"use strict";

// 只在明确打开听评页后取回模型结论，避免污染人工盲听。
window.createAstraWorkspace = ({
  create: el,
  button,
  pageHeader,
  section,
  api,
  deferRefresh,
  toast,
  statusChip,
  candidateLabel,
  findCandidate,
  formatTime,
  formatDuration,
  drawWaveformWhenVisible,
  endingLabel,
}) => {
  const box = (className, ...children) => el("div", { className }, children);
  const line = (text, className = "") => el("p", { text, className });
  const small = (text) => el("small", { text });
  const bold = (text) => el("strong", { text });
  const option = (value, text) => el("option", { value, text });
  const action = (title, onClick, variant = "quiet") => button(title, { onClick, variant });
  const field = (text, input) => el("label", { className: "field" }, [bold(text), input]);
  const disclosure = (label, ...nodes) =>
    el("details", { className: "ear-details" }, [el("summary", { text: label }), ...nodes]);
  const kinds = {
    highlight: "亮点",
    risk: "待核实",
    lyric: "歌词",
    transition: "转折",
    ending: "结尾",
  };
  const roles = {
    first: "首选",
    alternate: "备选",
    keep: "保留",
    eliminate: "淘汰",
    uncertain: "待定",
  };
  const operations = {
    replace_section: "Replace Section",
    edit_lyrics: "Edit Lyrics",
    crop: "Crop",
    extend: "Extend",
    retry: "调整方向再试",
  };
  const modes = {
    review: "整组听评",
    ask: "片段追问",
    duel: "换序复听",
    parts: "乐器分谱",
    production: "Suno 作曲方案",
  };
  const states = {
    running: "听评中",
    canceling: "停止中",
    canceled: "已停止",
    interrupted: "已中断",
    succeeded: "已完成",
    failed: "未完成",
  };
  const votes = { A: "A 段", B: "B 段", tie: "无明显偏好", uncertain: "无法确定" };
  const pending = (j) => ["running", "canceling"].includes(j?.state);
  const when = (j) =>
    new Date(j.created_at).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  const fmt = (v) => {
    const ticks = Math.round(v * 100);
    return (
      formatTime(ticks / 100) +
      "." +
      String(ticks % 100)
        .padStart(2, "0")
        .replace(/0$/, "")
    );
  };
  const range = (m) => `${fmt(m.start_s)} – ${fmt(m.end_s)}`;
  let dispose;

  function banner(context, navigate) {
    const job = context.astra.jobs[0];
    return box(
      "section ear-banner",
      box(
        "ear-banner-text",
        line("ASTRA", "eyeline"),
        el("h2", {
          text: job ? `${modes[job.mode]} · ${states[job.state]}` : "先听一遍，再看创作要求",
        }),
        line(
          job
            ? "为方便盲听，选版意见只在听评室显示。"
            : "无需先完成人工盲听。让 Astra 选出首选和备选，直接回听影响判断的几秒。"
        )
      ),
      job
        ? button(job.mode === "parts" && job.state === "succeeded" ? "查看乐器分谱" : "查看听评", {
            href: "?view=astra&job=" + encodeURIComponent(job.id),
            variant: "quiet",
            trailingIcon: "arrow",
          })
        : action("开始 Astra 听评", () => navigate("astra"))
    );
  }

  function view(ctx, navigate) {
    const base = `/projects/${encodeURIComponent(ctx.project.id)}/astra`;
    const profiles = ctx.astra.suno_models;
    const defaultModel = ctx.astra.default_suno_model;
    const modelOf = (row) => {
      const plan = row.result?.production;
      if ((plan?.version ?? row.plan_version) === 1) return "v6-mini";
      return plan?.suno_model || row.suno_model || row.spec?.suno_model;
    };
    function modelPicker(initial, onChange, saved = new Map()) {
      const items = [...profiles];
      if (saved.has("v6-mini"))
        items.push({ id: "v6-mini", label: "历史", hint: "保留旧版参数，仅供查看与导出。" });
      const buttons = box("model-options");
      buttons.setAttribute("role", "group");
      buttons.setAttribute("aria-label", "Suno 目标模型");
      const hint = line("", "model-hint");
      hint.setAttribute("aria-live", "polite");
      const panel = box("model-picker", buttons, hint);
      const choose = (id) => {
        const profile = items.find((item) => item.id === id);
        panel.dataset.model = id;
        hint.textContent = profile.hint;
        for (const b of buttons.children)
          b.setAttribute("aria-pressed", String(b.dataset.model === id));
      };
      for (const item of items) {
        const b = el("button", {
          type: "button",
          className: "model-option",
          dataset: { model: item.id },
          on: {
            click() {
              if (panel.dataset.model === item.id) return;
              choose(item.id);
              onChange?.(item.id);
            },
          },
        }, [
          bold(item.id === "v6" ? "v6.0" : item.id),
          small(item.label),
          saved.has(item.id) ? el("span", { className: "model-saved", text: "已生成" }) : null,
        ]);
        buttons.append(b);
      }
      choose(items.some((p) => p.id === initial) ? initial : defaultModel);
      return panel;
    }
    const post = (path, body) => api(base + path, { method: "POST", body: JSON.stringify(body) });
    const candidate = (key) => findCandidate(ctx, key);
    const name = (key) =>
      candidateLabel(candidate(key)) ||
      ctx.references.find((ref) => ref.source_artifact_id === key)?.title ||
      "参考片段";
    const media = (key) =>
      candidate(key)?.audio_url ||
      `/projects/${encodeURIComponent(ctx.project.id)}/artifacts/${encodeURIComponent(key)}/audio`;
    const page = box("page ear-page");
    const contents = box("ear-content");
    const history = el("select", { className: "select", "aria-label": "听评历史" });
    function remember(id) {
      const url = new URL(window.location.href);
      if (url.searchParams.get("job") !== id) url.hash = "";
      if (id) url.searchParams.set("job", id);
      else url.searchParams.delete("job");
      window.history.replaceState(window.history.state, "", url);
    }
    const exportLink = button("导出听评笔记", { href: "#", title: "单独保存本轮模型意见" });
    const toolbar = box(
      "ear-toolbar",
      history,
      box(
        "ear-actions",
        exportLink,
        action("新一轮听评", () => compose(), "primary")
      )
    );
    const player = el("audio", { controls: true, preload: "metadata" });
    const prep = window.AudioPrep;
    const caption = bold("");
    const replay = action("重播片段", () => play(current));
    let current,
      cancelRefresh,
      queuedScore,
      epoch = 0;
    let records = ctx.astra.jobs;
    let activeReview, addSelection;
    // 每轮单独保存本次听评室里的复听选择。只保留原曲的时间位置，不保存或发送混音。
    const queues = new Map();
    function queueFor(id) {
      if (!queues.has(id)) queues.set(id, []);
      return queues.get(id);
    }
    function enqueue(queue, span, notify = toast) {
      const { artifact_id, start_s, end_s, section } = span;
      if (!(end_s > start_s && end_s - start_s <= 60.00001)) {
        notify("复听选段最长 60 秒，请缩短选段。", "error");
        return false;
      }
      if (queue.some((other) =>
        other.artifact_id === artifact_id &&
        Math.abs(other.start_s - start_s) < 0.001 && Math.abs(other.end_s - end_s) < 0.001
      )) {
        notify("这一段已在复听区。");
        return false;
      }
      if (queue.length >= 4) {
        notify("最多选 4 段，请先移除一段。", "error");
        return false;
      }
      queue.push({ artifact_id, start_s, end_s, section });
      notify("原录音片段 " + "ABCD"[queue.length - 1] + " 已加入复听区。");
      return true;
    }
    const library = window.createPartLibrary(ctx.project.id, () => records, api);
    const trace = (clip) => media(clip.artifact_id).replace(/\/audio$/, "/note-trace");
    function prepare(span) {
      if (!current && span) prep.prime(player, media(span.artifact_id), span.start_s);
    }
    const phrase = (span, add, follow = false, direct = null) => {
      const parent = activeReview;
      const panel = window.Notation.listen({
        span,
        parent,
        library,
        readParts: (segment) => direct || library.read(segment, parent),
        openParts: !!direct,
        regionOnly: !!direct,
        prepareOriginal: direct?.queuedScore ? () => {
          if (navigator.onLine !== false) prepare(span);
        } : null,
        requestParts: direct
          ? null
          : (clip, trigger) =>
              preview(
                {
                  mode: "parts",
                  review_id: parent.mode === "review" ? parent.id : parent.result.review_id,
                  excerpts: [clip],
                },
                trigger
              ),
        follow,
        audio: player,
        stopOriginal: () => {
          // 从原曲切到声部不销毁刚刚缓冲好的原声，之后可以无缝切回。
          if (!prep.block) return stop();
          current = null;
          player.pause();
          dock.hidden = true;
        },
        play,
        add,
        url: trace(span),
        active: () => (current?.artifact_id === span.artifact_id ? current : null),
      });
      // 分谱先拿到带宽。选中原曲或声部准备好之后再预读录音。
      if (direct?.queuedScore) return panel;
      if (follow || direct) prep.soon(panel, () => prepare(span), direct ? 5 : 60);
      return prep.intent(panel, () => prepare(span));
    };
    const sheetFor = (job, display = (s) => s, add, recheck, preferredTrack) =>
      window.createSunoSheet({
        plan: job.result.production,
        preferredTrack,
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
        download: base + "/jobs/" + encodeURIComponent(job.id) + "/notes.md",
        add,
        formatDuration,
        onSwitch: stop,
        phrase: (span) => phrase(span, add),
        recheck,
      });
    function stop() {
      current = null;
      player.pause();
      player.removeAttribute("src");
      player.load();
      dock.hidden = true;
    }
    function play(span, offset = span?.start_s) {
      if (!span) return;
      player.pause();
      const src = media(span.artifact_id);
      if (player.getAttribute("src") !== src) player.src = src;
      current = span;
      const record = candidate(span.artifact_id);
      const title = record?.title || name(span.artifact_id);
      const full = span.start_s === 0 && Math.abs(span.end_s - record?.measured_duration_s) < 0.01;
      caption.title = title + " · " + range(span);
      caption.replaceChildren(el("span", { text: title }), small(full ? "全曲" : range(span)));
      replay.textContent = full ? "重播全曲" : "重播片段";
      prep.cue(player, offset);
      dock.hidden = false;
      player.play().catch((e) => {
        if (e.name !== "AbortError") toast("无法播放，请检查原始音频。", "error");
      });
    }
    window.Notation.limitPlayback(player, () => current?.end_s);
    const playButton = (span, prefix = "") =>
      prep.intent(
        button(prefix + range(span), { icon: "play", onClick: () => play(span) }),
        () => prepare(span)
      );
    // 逐版细听、复听队列和历史答复都能在原处打开，避免跳转时丢失选择。
    const scoreButton = (source, followPlayer = false) => {
      const launch = action("乐器分谱", () => {
        const span = typeof source === "function" ? source() : source;
        if (!span) return;
        const parent = activeReview;
        const saved = library.exact(span);
        window.Notation.openParts({
          span: { ...span, section: span.section || name(span.artifact_id) },
          cursor: followPlayer ? player.currentTime : span.start_s,
          url: trace(span),
          launch,
          add: addSelection,
          readSaved: saved ? () => library.read(span, parent, saved) : null,
          error: (text) => toast(text, "error"),
        });
      });
      launch.classList.add("part-open");
      launch.setAttribute("aria-haspopup", "dialog");
      launch.title = followPlayer
        ? "听全曲时从播放位置分离，短乐句保留原有范围"
        : "打开这段的乐器与人声，优先使用已存分谱";
      return launch;
    };
    const dock = box(
      "ear-dock",
      caption,
      player,
      replay,
      scoreButton(() => current, true),
      action("关闭", stop)
    );
    dock.hidden = true;
    let stopIndex;
    function reset() {
      queuedScore?.cancel();
      queuedScore = null;
      stopIndex?.();
      activeReview = null;
      addSelection = null;
      stopIndex = null;
      cancelRefresh?.();
      page.querySelector(".plan-jump")?.remove();
      exportLink.hidden = true;
      page.querySelector("dialog[open]")?.close();
      epoch++;
      stop();
      contents.replaceChildren();
      return epoch;
    }
    dispose = reset;
    const errorBox = (msg) => line(msg, "ear-error");
    page.append(
      pageHeader({
        kicker: "GPT-6.3 ASTRA",
        title: "听评室",
        subtitle: [ctx.project.title, "模型意见独立保存，由你定稿"],
        actions: [action("返回总览", () => navigate("overview"))],
      }),
      toolbar,
      contents,
      dock
    );
    function options() {
      history.replaceChildren(
        option("", "新一轮听评"),
        ...records.map((j) => {
          const target = modelOf(j);
          return option(j.id, [when(j), modes[j.mode], target, states[j.state]].filter(Boolean).join(" · "));
        })
      );
      toolbar.hidden = !records.length;
    }
    history.addEventListener("change", () => (history.value ? open(history.value) : compose()));

    async function preview(spec, trigger, currentScope = () => true) {
      trigger.disabled = true;
      const ticket = epoch;
      try {
        const q = await post("/preview", spec);
        if (ticket !== epoch || !currentScope()) return;
        const modal = el("dialog", { className: "ear-modal", "aria-label": "确认本次外发和费用" });
        const budget = el("input", {
          type: "number",
          className: "input",
          min: 0.01,
          max: 100,
          step: 0.01,
          value: Math.min(100, Math.ceil((q.max_output_usd + q.audio_usd) * 2 + 0.3)),
        });
        const agree = el("input", { type: "checkbox" });
        const issue = el("div", { role: "alert" });
        const send = action(
          "确认并发送",
          async () => {
            if (!agree.checked || !budget.reportValidity() || !budget.valueAsNumber) return;
            send.disabled = true;
            try {
              const result = await post("/jobs", {
                request: spec,
                fingerprint: q.fingerprint,
                confirm_audio_and_cost: true,
                budget_usd: budget.valueAsNumber,
              });
              modal.close();
              if (ticket === epoch) open(result.id);
            } catch (e) {
              issue.replaceChildren(errorBox(e.message));
              send.disabled = false;
            }
          },
          "primary"
        );
        send.disabled = true;
        agree.addEventListener("change", () => {
          send.disabled = !agree.checked || !q.ready;
        });
        modal.addEventListener("close", () => modal.remove());
        const list = el("ul", { className: "ear-scope" });
        (spec.tracks || []).forEach((key) =>
          list.append(
            el("li", { text: `${name(key)} · 两遍全曲及最多 ${q.comparison_seconds} 秒重点片段` })
          )
        );
        if (spec.reference)
          list.append(
            el("li", {
              text: `参考 · ${name(spec.reference.artifact_id)} · ${range(spec.reference)} · 每次复听及选版各带一次，共 ${q.reference_plays} 次`,
            })
          );
        (spec.excerpts || []).forEach((s, i) =>
          list.append(el("li", { text: `${"ABCD"[i]} · ${name(s.artifact_id)} · ${range(s)}` }))
        );
        if (q.production_calls)
          list.append(
            el("li", {
              text: `Suno ${q.suno_model} 作曲方案 · ${q.production_calls} 次纯文字请求。使用匿名听评摘录、对应的目标歌词与创作要求、已记录的两个滑杆字段（如有）。`,
            })
          );
        modal.append(
          line("OPENAI  /  GPT-6.3 ASTRA", "eyeline"),
          el("h2", { text: "发送前核对" }),
          list,
          line(
            spec.mode === "parts"
              ? "只发送这段去标签录音和本地候选音符，按音色估计声部。不会发送其他分轨、歌词或旧听评。"
              : spec.mode === "duel"
                ? "两次匿名对调，只发片段和听辨重点，不带上轮意见。"
                : spec.mode === "ask"
                  ? "只发送选定片段、问题和上轮选版摘要。"
                  : spec.mode === "production"
                    ? "只用本次选定的旧听评，不重新发送录音，也不会访问 Suno。"
                    : "匿名初听后，复听时发送歌词、创作要求与本地测量摘要，最后用听评笔记和重点音频比较。"
          ),
          disclosure(
            "查看随附文本与测量",
            el("pre", {
              text: JSON.stringify(
                {
                  创作补充: spec.intent,
                  问题: spec.question,
                  原要求: q.briefs,
                  共同目标: q.target,
                  测量: q.facts,
                  上轮摘要: spec.mode === "parts" ? undefined : q.history,
                  候选音符: spec.mode === "parts" ? q.history : undefined,
                  方案依据: q.production_inputs || undefined,
                },
                null,
                2
              ),
            })
          ),
          box(
            "ear-cost",
            bold(`最多 ${q.calls} 次请求 · 累计音频约 ${formatDuration(q.audio_seconds)}`),
            line(
              `标准价音频约 $${q.audio_usd}，输出至多约 $${q.max_output_usd}，文字输入和缓存另计。完全相同的有效步骤优先复用。`
            ),
            q.remaining_usd == null
              ? null
              : line(`本库累计预算还可预留 $${q.remaining_usd.toFixed(4)}，与账户余额分别计算。`)
          ),
          field("本轮预算（美元）", budget),
          small("按标准价保守预留，下一步超出即停。实际账单以 OpenAI 为准。"),
          line(
            (spec.mode === "production" ? "上述文字会发到 OpenAI。" : "试听副本会离开私有服务。") +
              "请求设置 store=false，仍适用 OpenAI 数据保留政策。"
          ),
          el("a", {
            className: "ear-link",
            href: "https://developers.openai.com/api/docs/guides/your-data",
            target: "_blank",
            rel: "noreferrer",
            text: "查看 OpenAI 数据政策",
          }),
          el("label", { className: "ear-check" }, [
            agree,
            "同意将上述材料发送至 OpenAI 并使用 API 额度",
          ]),
          issue,
          box(
            "ear-actions",
            action("取消", () => modal.close()),
            send
          )
        );
        if (!q.ready) issue.append(errorBox(q.message));
        page.append(modal);
        modal.showModal();
      } catch (e) {
        toast(e.message, "error");
      } finally {
        trigger.disabled = false;
      }
    }

    function compose(prior = {}) {
      reset();
      history.value = "";
      if (!ctx.latest_report) {
        contents.append(
          section(
            "先建立本地分析",
            "",
            box(
              "ear-pad",
              action("前往总览运行分析", () => navigate("overview"), "primary")
            )
          )
        );
        return;
      }
      const selected = new Map();
      const tracks = box("ear-tracks");
      const count = small("");
      const update = () => {
        const n = [...selected.values()].filter((c) => c.checked).length;
        count.textContent = `已选 ${n} / ${selected.size} 版`;
        next.disabled = !n;
      };
      remember(null);
      const revision = ctx.candidates.some((c) => c.comparison_source_id);
      const intent = el("textarea", {
        className: "textarea",
        maxLength: 2000,
        value:
          prior.intent ??
          (revision
            ? "这是一次修改复核。请比较目标段的改善、其他地方的退步，以及原来的亮点是否值得保留。给出采用或回退建议。"
            : ""),
        placeholder: "例如：我想保留桥段最后一句的停顿。进入副歌时，让情绪打开，别让配器盖掉人声。",
      });
      const target = el("select", { className: "select" }, [
        option("", "分别按每版的创作要求"),
        ...ctx.briefs.map((b) =>
          option(b.id, b.version + " · " + (b.style || b.lyrics || b.id).slice(0, 42))
        ),
      ]);
      target.value = prior.target_brief_id || "";
      const refs = el("select", { className: "select" }, [option("", "不带参考片段")]);
      const choices = new Map();
      const from = el("input", { type: "number", step: 0.01, min: 0, className: "input" });
      const to = el("input", { type: "number", step: 0.01, min: 0, className: "input" });
      const clipFields = box(
        "ear-clip",
        field("从（秒）", from),
        field("到（秒）", to),
        box(
          "ear-actions",
          action("试听参考", () => {
            const s = reference();
            if (s) play(s);
          }),
          scoreButton(reference)
        )
      );
      clipFields.hidden = true;
      function addReference(key, title, start, end) {
        const id = String(choices.size);
        refs.append(option(id, title));
        choices.set(id, { artifact_id: key, start_s: start, end_s: end });
        const r = prior.reference;
        if (r && r.artifact_id === key && r.start_s >= start && r.end_s <= end) refs.value = id;
      }
      function setBounds(span) {
        clipFields.hidden = !span;
        if (span) {
          from.value = span.start_s;
          to.value = Math.min(span.start_s + 60, span.end_s);
        }
      }
      refs.addEventListener("change", () => setBounds(choices.get(refs.value)));
      function reference() {
        const bound = choices.get(refs.value);
        if (!bound) return null;
        const start = from.valueAsNumber,
          end = to.valueAsNumber;
        if (
          !(
            end > start &&
            end - start <= 60.00001 &&
            start >= bound.start_s &&
            end <= bound.end_s + 0.002
          )
        ) {
          toast("参考段须在所选音频内，最长 60 秒。", "error");
          return null;
        }
        return { artifact_id: bound.artifact_id, start_s: start, end_s: end };
      }
      ctx.references.forEach((r) =>
        addReference(
          r.source_artifact_id,
          `已登记 · ${r.title || r.source_artifact_title || "参考段"} · ${range(r)}`,
          r.start_s,
          r.end_s
        )
      );
      ctx.candidates.forEach((c, i) => {
        const key = c.artifact_id;
        const enabled = Boolean(c.audio_available && c.measured_duration_s);
        const check = el("input", {
          type: "checkbox",
          checked: enabled && (!prior.tracks || prior.tracks.includes(key)),
          disabled: !enabled,
          on: { change: update },
        });
        selected.set(key, check);
        const wave = el("canvas", { className: "ear-wave", role: "img" });
        if (enabled) {
          addReference(key, "候选 · " + name(key), 0, c.measured_duration_s);
          drawWaveformWhenVisible(wave, c.audio_url, { dense: true, color: "#54816a" });
        }
        const track = el("label", { className: "ear-track" }, [
          check,
          small(String(i + 1).padStart(2, "0")),
          box(
            "ear-filename",
            bold(c.title),
            small(
              enabled
                ? (c.comparison_source_id ? "原版 · " : "") + formatDuration(c.measured_duration_s)
                : "音频不可用"
            )
          ),
          wave,
        ]);
        // 独立按钮不放进 label，试听不改变所选候选，也不会触发用量预览。
        const audition = enabled
          ? scoreButton({ artifact_id: key, start_s: 0, end_s: c.measured_duration_s })
          : null;
        audition?.setAttribute("aria-label", name(key) + " · 乐器分谱");
        tracks.append(box("ear-track-row", track, audition));
      });
      setBounds(prior.reference);
      const makePlan = el("input", { type: "checkbox", checked: prior.include_production ?? true });
      const model = modelPicker(prior.suno_model || (prior.include_production ? "v6" : defaultModel));
      model.hidden = !makePlan.checked;
      makePlan.addEventListener("change", () => { model.hidden = !makePlan.checked; });
      const next = action(
        "预览用量与发送内容",
        () => {
          const r = reference();
          if (refs.value && !r) return;
          const targetModel = makePlan.checked ? model.dataset.model : null;
          preview(
            {
              mode: "review",
              tracks: [...selected].filter(([, c]) => c.checked).map(([key]) => key),
              target_brief_id: target.value || null,
              intent: intent.value.trim(),
              reference: r,
              include_production: makePlan.checked,
              ...(targetModel ? { suno_model: targetModel } : {}),
            },
            next,
            () => (makePlan.checked ? model.dataset.model : null) === targetModel
          );
        },
        "primary"
      );
      update();
      contents.append(
        box(
          "ear-grid",
          section("候选录音", "匿名初听", box("ear-pane", tracks, box("ear-pad", count))),
          section(
            "创作方向",
            "第二遍听时才提供",
            box(
              "ear-pad ear-form",
              field("你在意什么？", intent),
              field("对照目标", target),
              field("参考段 · 可选，最长 60 秒", refs),
              clipFields,
              small("可从候选里截取亮点作为参考。只用于听辨，不会作为 Sample 上传到 Suno。"),
              el("label", { className: "ear-check sheet-opt-in" }, [
                makePlan,
                box(
                  "",
                  bold("选版后附上 Suno 作曲方案"),
                  line(
                    "只生成所选模型的方案。其他版本可沿用这轮笔记补做，另计文字请求。"
                  )
                ),
              ]),
              model
            )
          )
        ),
        box(
          "section ear-footer",
          box(
            "",
            bold("听完整首，再比较关键片段"),
            line("先核对本次外发内容和费用。原文件、人工盲听记录和最终选择留在本地。")
          ),
          next
        )
      );
      if (!ctx.astra.ready) contents.append(line(ctx.astra.message, "ear-note"));
    }

    async function open(id, showQueue = false) {
      const ticket = reset();
      window.scrollTo({ top: 0, behavior: "auto" });
      contents.append(line("正在读取听评…", "ear-note"));
      const saved = records.find((row) => row.id === id);
      if (saved?.mode === "parts" && saved.state === "succeeded") {
        queuedScore = window.PartMixer.preload(
          saved.instruments?.length ? base + "/jobs/" + encodeURIComponent(id) + "/parts/" : null
        );
        // 页面首次打开时播放器还未挂载。用已知的选段位置提前准备原曲。
        if (saved.excerpt && !queuedScore) prep.soon(player, () => {
          if (ticket === epoch) prepare(saved.excerpt);
        }, 5);
      }
      let progress;
      const poll = async () => {
        if (ticket !== epoch) return;
        try {
          const pendingView = progress || pending(records.find((row) => row.id === id));
          const job = await api(
            base + "/jobs/" + encodeURIComponent(id) + (pendingView ? "?progress=true" : "")
          );
          if (ticket !== epoch) return;
          if (pending(job)) {
            const signature = JSON.stringify([
              job.state,
              job.step,
              job.total,
              job.completed ?? job.receipts.length,
            ]);
            cancelRefresh = deferRefresh(poll, 1800);
            if (progress === signature) return;
            progress = signature;
          }
          remember(job.id);
          const found = records.some((r) => r.id === job.id);
          if (!found) records = [job, ...records];
          else records = records.map((j) => (j.id === id ? { ...j, ...job } : j));
          options();
          history.value = id;
          contents.replaceChildren();
          if (pending(job)) {
            const done = job.completed ?? job.receipts.length;
            const stopJob = action("停止后续请求", async () => {
              stopJob.disabled = true;
              try {
                await post("/jobs/" + id + "/cancel", {});
              } catch (e) {
                stopJob.disabled = false;
                toast(e.message, "error");
              }
            });
            stopJob.disabled = job.state === "canceling";
            contents.append(
              section(
                states[job.state],
                job.step,
                box(
                  "ear-pad ear-form",
                  el("progress", { value: done, max: job.total }),
                  line(
                    `已完成 ${done} / ${job.total} 步。离开页面后任务仍会继续。已发送的请求可能计费。`
                  ),
                  stopJob
                )
              )
            );
          } else if (job.result) {
            activeReview = job;
            if (job.mode === "review") renderReview(job, showQueue);
            else if (job.mode === "parts") {
              const r = job.result,
                clip = r.excerpts[0];
              const back = action("回到这次整组听评", () => open(r.review_id));
              const picks = queueFor(r.review_id);
              const review = action("", () => open(r.review_id, true));
              const update = () => {
                review.hidden = !picks.length;
                review.textContent = "查看复听区 · " + picks.length + " 段";
              };
              update();
              addSelection = (span, notify) => {
                if (enqueue(picks, span, notify)) update();
              };
              contents.append(
                box(
                  "section ear-hero",
                  box(
                    "lead-title",
                    box(
                      "",
                      line("乐器分谱  ·  " + range(clip), "eyeline"),
                      el("h2", { text: name(clip.artifact_id) })
                    ),
                    box("ear-actions", review, back)
                  ),
                  phrase({ ...clip, section: "原声选段" }, addSelection, false, {
                    ...r,
                    queuedScore,
                    stemsUrl: base + "/jobs/" + encodeURIComponent(job.id) + "/parts/",
                    midiUrl: base + "/jobs/" + encodeURIComponent(job.id) + "/parts.mid",
                  }),
                  box(
                    "ear-hero-body",
                    line(r.uncertainty),
                    small("分谱只标出有音高依据的声部，时间以原录音为准。")
                  )
                )
              );
            } else if (job.mode === "production") {
              contents.append(
                box(
                  "ear-back",
                  action("回到这次整组听评", () => open(job.result.review_id))
                ),
                planPanel(job)
              );
            } else renderFollowup(job);
          } else {
            const repeatSpec = { ...job.spec };
            if (job.mode === "production" || repeatSpec.include_production)
              repeatSpec.suno_model ||= "v6";
            const again = action("核对并继续", () => preview(repeatSpec, again), "primary");
            contents.append(
              section(
                states[job.state],
                job.step,
                box(
                  "ear-pad ear-form",
                  line(job.error || "后续请求已停止。"),
                  small("已校验的相同步骤可复用，未返回的请求可能已经计费。"),
                  box(
                    "ear-actions",
                    again,
                    job.mode === "review"
                      ? action("修改听评范围", () => compose(job.spec))
                      : action("回到这次整组听评", () => open(job.spec.review_id))
                  )
                )
              )
            );
          }
          if (!pending(job)) {
            if (job.result) {
              exportLink.href = base + "/jobs/" + job.id + "/notes.md";
              exportLink.hidden = false;
            }
            contents.append(receipt(job));
          }
        } catch (e) {
          if (ticket === epoch) queuedScore?.cancel();
          if (ticket === epoch) stopIndex?.();
          if (ticket === epoch)
            contents.replaceChildren(
              errorBox(e.message),
              action("重新读取", () => open(id, showQueue))
            );
        }
      };
      poll();
    }

    function receipt(job) {
      const logs = job.receipts.map((r) =>
        box(
          "ear-log",
          bold(r.step),
          small(r.model),
          small(
            r.reused
              ? "已复用"
              : `输入 ${r.input_tokens ?? "未知"} · 输出 ${r.output_tokens ?? "未知"} tokens`
          )
        )
      );
      const download = action("下载本轮 JSON", () => {
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(job, null, 2)], { type: "application/json" })
        );
        const a = el("a", { href: url, download: job.id + ".json" });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
      const attempts = job.attempts?.length ? job.attempts : job.receipts.filter((r) => !r.reused);
      const reserved = attempts.reduce((total, r) => total + r.reserved_usd, 0);
      const estimated =
        attempts.length && attempts.every((a) => a.estimated_usd != null)
          ? attempts.reduce((total, a) => total + a.estimated_usd, 0)
          : null;
      const unverified = attempts
        .filter((a) => a.verified === false)
        .map((a) => line(a.step + " · 已尝试，未采纳，可能计费", "ear-note"));
      return disclosure(
        "听评记录与 API 用量",
        line(when(job) + " · " + job.run_id),
        line(
          `本轮预留 $${reserved.toFixed(4)}${job.budget_usd ? " / 预算 $" + job.budget_usd : ""} · 复用 ${job.receipts.filter((r) => r.reused).length} 步`
        ),
        estimated === null
          ? null
          : line(`按返回用量及标准价估算约 $${estimated.toFixed(4)}，以实际账单为准。`),
        ...logs,
        ...unverified,
        line(
          "预留金额不等于实际扣费。超时或停止的请求也可能计费。导出文件含创作补充和模型意见，不含音频或密钥。"
        ),
        download
      );
    }

    // 一轮听评可以有多种制作方案。切换模型仅读取同一轮的结果，不发起生成。
    function planPanel(job, display, add, recheck) {
      const parent = (r) => r.mode === "review" ? r.id :
        r.mode === "production" ? r.review_id || r.spec?.review_id || r.result?.review_id : null;
      const review = parent(job);
      const saved = new Map();
      for (const row of records) {
        if (parent(row) !== review || row.state !== "succeeded") continue;
        if (!row.plan_version && !row.result?.production) continue;
        const key = modelOf(row);
        if (key && !saved.has(key)) saved.set(key, row);
      }
      if (job.result.production) saved.set(modelOf(job), job);
      const initial = job.mode === "production" ? modelOf(job)
        : profiles.find(({ id }) => saved.has(id))?.id || saved.keys().next().value || modelOf(job);
      const stage = box("plan-stage");
      const panel = box("section plan-versions");
      panel.id = "ear-production";
      const picker = modelPicker(initial, (model) => {
        stop();
        show(model);
      }, saved);
      panel.append(picker, stage);
      let generation = 0, preferredTrack;
      async function show(model) {
        const ticket = ++generation;
        const current = () => ticket === generation && panel.isConnected;
        preferredTrack = stage.querySelector('.score-tabs [aria-pressed="true"]')?.dataset.track || preferredTrack;
        let row = saved.get(model);
        if (!row) {
          const more = action(
            "预览 " + model + " 方案用量",
            () => preview({ mode: "production", review_id: review, suno_model: model }, more, current),
            "primary"
          );
          stage.replaceChildren(section(
            "Suno 作曲方案",
            "沿用本轮听评",
            box("ear-pad ear-form",
              job.result.production_error && (job.spec.suno_model || "v6") === model
                ? errorBox(job.result.production_error) : null,
              line("用本轮笔记补做 " + model + " 的写法与参数。只发送文字，不重传录音，确认后才会生成。"),
              box("ear-actions", more)
            )
          ));
          return;
        }
        if (!row.result) {
          stage.replaceChildren(line("读取已生成的方案…", "ear-pad"));
          try {
            row = await api(base + "/jobs/" + encodeURIComponent(row.id));
            if (!current()) return;
            if (row.state !== "succeeded" || parent(row) !== review ||
                !row.result?.production || modelOf(row) !== model) throw new Error();
            saved.set(model, row);
          } catch {
            if (current()) stage.replaceChildren(box("ear-pad ear-actions",
              line("暂时无法读取已生成的方案。"), action("重新读取", () => show(model))));
            return;
          }
        }
        stage.replaceChildren(sheetFor(row, display, add, recheck, preferredTrack));
      }
      show(picker.dataset.model);
      return panel;
    }

    function renderReview(job, showQueue) {
      const { tracks, verdict: v } = job.result;
      const byLabel = new Map(Object.entries(tracks).map(([key, track]) => [track.label, key]));
      const title = (label) => candidate(byLabel.get(label))?.title || label;
      const titles = Array.from(byLabel.keys(), title);
      let prefix = "";
      if (titles.length > 1) {
        for (const part of titles[0].split(/(?<=[\s_·-])/u)) {
          if (
            !titles.every(
              (t) => t.startsWith(prefix + part) && t.length > prefix.length + part.length
            )
          )
            break;
          prefix += part;
        }
      }
      const display = (s) =>
        s.replace(/\bT\d\d\b/g, (id) => (byLabel.has(id) ? title(id).slice(prefix.length) : id));
      const points = new Map();
      Object.entries(tracks).forEach(([key, t]) => {
        [...t.first, ...t.revisit].forEach((p) =>
          p.moments.forEach((m) => points.set(m.id, { ...m, artifact_id: key }))
        );
      });
      const first = v.choices.find((c) => c.role === "first");
      const decision = {
        recommend: "Astra 首选",
        none: "整批暂不采用",
        abstain: "证据不足，暂缓选版",
      }[v.decision];
      const policy = ctx.latest_report?.recommendation?.recommended_artifact_id;
      const final = ctx.latest_release_decision?.recommendation?.user_final_choice;
      const jump = (s, behavior = "auto") => {
        const target = document.getElementById(s);
        if (!target) return;
        const focus = target.matches("details") ? target.querySelector("summary") : target;
        if (focus === target) focus.tabIndex = -1;
        focus.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start", behavior });
      };
      const toSheet = action("Suno 作曲方案", () => jump("ear-production"), "primary");
      toSheet.classList.add("plan-jump");
      page.querySelector(".head-actions").prepend(toSheet);
      const queue = queueFor(job.id);
      addSelection = add;
      const picked = box("ear-picks");
      const queueLink = action("查看复听区", () => jump("ear-compare"));
      queueLink.classList.add("ear-queue-link");
      const task = el("textarea", {
        className: "textarea compact",
        maxLength: 1200,
        placeholder: "例如：这两处副歌，哪一处从克制到舒展的变化更自然？变化来自哪里？",
      });
      const ask = action("预览追问", () => submit("ask"), "primary");
      const duel = action("匿名换序复听", () => submit("duel"));
      function refreshPicks() {
        picked.replaceChildren(
          ...queue.map((span, i) =>
            box(
              "ear-pick",
              bold("ABCD"[i]),
              box("", bold(name(span.artifact_id)), line(span.section)),
              box("ear-actions", playButton(span), scoreButton(span)),
              action("移除", () => {
                queue.splice(i, 1);
                refreshPicks();
              })
            )
          )
        );
        if (!queue.length) picked.append(line("从下方听评中加入 1–4 个片段，也可以自选区间。"));
        ask.disabled = !queue.length;
        duel.disabled = queue.length !== 2;
        queueLink.hidden = !queue.length;
        queueLink.textContent = `复听区 · ${queue.length} 段`;
      }
      function add(span, notify) {
        if (!enqueue(queue, span, notify)) return false;
        refreshPicks();
        return true;
      }
      function submit(mode) {
        const question =
          task.value.trim() ||
          (mode === "duel"
            ? "比较同一音乐段落的情绪表达和演唱自然度。"
            : "请仔细复听，具体说明值得保留的细节、可能的瑕疵和改进方向。");
        preview(
          {
            mode,
            review_id: job.id,
            question,
            excerpts: queue.map(({ artifact_id, start_s, end_s }) => ({
              artifact_id,
              start_s,
              end_s,
            })),
          },
          mode === "duel" ? duel : ask
        );
      }
      const hear = (m) =>
        box(
          "ear-actions",
          playButton(m),
          scoreButton(m),
          action("加入复听", () => add(m))
        );
      const lead = first ? title(first.track) : decision;
      const pickKey = first && byLabel.get(first.track);
      const feature = first && points.get(first.evidence[0]);
      const ref = job.spec.reference;
      const full = first
        ? {
            artifact_id: pickKey,
            start_s: 0,
            end_s: tracks[pickKey].local.duration_s,
            section: "首选全曲",
          }
        : null;
      const hero = box(
        "section ear-hero",
        box(
          "lead-title",
          box(
            "",
            line(first ? decision + "  ·  " + first.track : "Astra 选版意见", "eyeline"),
            el("h2", { text: lead })
          ),
          first
            ? box(
                "ear-actions",
                button("播放首选全曲", { icon: "play", onClick: () => play(full) }),
                feature ? action("回到首选乐句", () => play(feature)) : null
              )
            : null
        ),
        feature ? phrase(feature, add, true) : null,
        box(
          "ear-hero-body",
          bold(display(v.headline)),
          line(display(v.reasoning)),
          feature
            ? box(
                "ear-actions",
                playButton(feature, "再听 "),
                action("加入复听", () => add(feature)),
                small(feature.heard)
              )
            : null
        ),
        box(
          "ear-decisions",
          box(
            "",
            small("仅论音乐表现"),
            bold(v.musical_favorite ? title(v.musical_favorite) : "无法确定")
          ),
          box("", small("按发布规则"), bold(policy ? name(policy) : "暂无正式推荐")),
          box("", small("你的最终选择"), bold(final ? name(final) : "尚未记录")),
          action("到总览定稿", () => navigate("overview"))
        )
      );
      const list = box("ear-shortlist");
      const sorted = [...v.choices].sort(
        (a, b) => Object.keys(roles).indexOf(a.role) - Object.keys(roles).indexOf(b.role)
      );
      sorted.forEach((c) => {
        const m = points.get(c.evidence[0]);
        list.append(
          box(
            "ear-choice",
            statusChip(roles[c.role], c.role === "first" ? "recorded" : ""),
            box(
              "",
              bold(title(c.track)),
              line(display(c.reason)),
              small("取舍 · " + display(c.tradeoff))
            ),
            box(
              "ear-actions",
              playButton(m),
              scoreButton(m),
              action("加入复听", () => add(m)),
              action("查看细听", () => {
                const node = document.getElementById("ear-" + c.track);
                node.open = true;
                jump(node.id);
              })
            )
          )
        );
      });
      hero.id = "ear-lead";
      const choices = section("整组取舍", "每版保留独立意见", list);
      choices.id = "ear-choices";
      choices.querySelector("header").append(action("调整要求再听", () => compose(job.spec)));
      const nav = el("nav", { className: "ear-index", "aria-label": "听评目录" });
      const chapters = [
        ["ear-lead", feature ? "首选乐谱" : "选版结论", feature ? "乐谱" : "结论"],
        ["ear-choices", "整组取舍", "取舍"],
        ["ear-alignment", ref ? "对照参考段" : "回听选版片段", "对照"],
        ["ear-production", "作曲方案", "作曲"],
        ["ear-edits", "修改与复核", "修改"],
        ["ear-compare", "复听与追问", "复听"],
        ["ear-readings", "逐版细听", "细听"],
      ];
      for (const [id, title, brief] of chapters) {
        const item = el(
          "button",
          {
            type: "button",
            "aria-label": title,
            "aria-controls": id,
            on: { click: () => jump(id) },
          },
          [el("span", { text: title }), el("span", { text: brief })]
        );
        nav.append(item);
      }
      // 只在章节变化时更新目录。切换到另一份听评时解除所有监听。
      const controller = new AbortController();
      const { signal } = controller;
      let selected, frame;
      function mark() {
        frame = null;
        if (!nav.isConnected) return;
        const limit = Math.min(innerHeight * 0.4, 210);
        let current = 0;
        for (let i = 1; i < chapters.length; i++) {
          const node = document.getElementById(chapters[i][0]);
          if (node && node.getBoundingClientRect().top <= limit) current = i;
        }
        if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1) {
          // 末两节都可能短于一屏。到达同一滚动位置时跟随读者选择的章节。
          const focused = chapters.findIndex(([id]) => {
            const section = document.getElementById(id);
            return (
              section?.contains(document.activeElement) &&
              section.getBoundingClientRect().top >= nav.getBoundingClientRect().bottom - 1
            );
          });
          current = focused < 0 ? chapters.length - 1 : focused;
        }
        const next = nav.children[current];
        if (next === selected) return;
        selected?.removeAttribute("aria-current");
        selected = next;
        next.setAttribute("aria-current", "location");
      }
      const refreshIndex = () => {
        frame ??= requestAnimationFrame(mark);
      };
      window.addEventListener("scroll", refreshIndex, { passive: true, signal });
      contents.addEventListener("focusin", refreshIndex, { signal });
      const observer = new ResizeObserver(refreshIndex);
      observer.observe(contents);
      stopIndex = () => {
        controller.abort();
        observer.disconnect();
        cancelAnimationFrame(frame);
      };
      contents.append(
        hero,
        nav,
        choices,
        box(
          "ear-note",
          v.shared_problem ? line("整批共性 · " + display(v.shared_problem)) : null,
          job.result.notes_condensed
            ? line("整组比较使用分段笔记摘录。逐版细听保留了完整记录。")
            : null,
          line("仍需核实 · " + display(v.uncertainty)),
          small("时间与引用来自模型，可能有偏差。它们不会确认错词、硬切或替你作出发布决定。")
        )
      );
      const related = records.filter(
        (r) =>
          (r.mode === "ask" || r.mode === "duel") &&
          r.state === "succeeded" &&
          (r.review_id || r.spec?.review_id) === job.id
      );
      if (related.length) {
        const updates = box("ear-pad ear-form");
        contents.append(section("后续复听", "保留每一次判断，便于核对是否改判", updates));
        for (const r of related.slice(0, 5)) {
          const item = box(
            "ear-reference",
            action(when(r) + " · " + modes[r.mode], () => open(r.id))
          );
          updates.append(item);
          api(base + "/jobs/" + encodeURIComponent(r.id))
            .then(({ result }) => {
              if (!item.isConnected) return;
              const conclusion =
                result.mode === "ask"
                  ? result.answer.answer
                  : "两轮换序 · " + votes[result.consensus];
              item.prepend(bold(result.question), line(conclusion));
            })
            .catch(() => item.prepend(line("未能读取摘要，可单独打开记录。")));
        }
      }
      const alignment = box("ear-pad ear-form");
      if (ref)
        alignment.append(
          box(
            "ear-reference",
            bold("参考段的处理"),
            line(display(v.reference_insight)),
            box(
              "ear-actions",
              playButton(ref, "参考 "),
              scoreButton(ref),
              action("加入参考段", () => add({ ...ref, section: "本轮参考段" }))
            )
          )
        );
      sorted.forEach((c) => {
        const key = byLabel.get(c.track),
          track = tracks[key];
        const selected = track.excerpt;
        const point = points.get(selected.moment);
        const match = track.revisit
          .map((p) => p.reference_match)
          .find((m) => m?.moment && m.moment === selected.moment);
        const description =
          selected.basis === "reference"
            ? "参考对应段"
            : ref
              ? "重点片段 · 未按参考定位"
              : "初听重点";
        const span = {
          artifact_id: key,
          start_s: selected.start_s,
          end_s: selected.end_s,
          section: description,
        };
        const summary = box(
          "ear-form",
          bold(title(c.track)),
          small(description + (point ? " · " + point.section : ""))
        );
        if (match)
          summary.append(line("保留 · " + match.retained), line("变化 · " + match.difference));
        const wave = el("canvas", { className: "ear-wave", "aria-hidden": true });
        drawWaveformWhenVisible(wave, media(key), { dense: true, color: "#54816a" });
        const band = el("span", { className: "ear-band" });
        band.style.left = (100 * span.start_s) / track.local.duration_s + "%";
        band.style.width = (100 * (span.end_s - span.start_s)) / track.local.duration_s + "%";
        summary.append(box("ear-wave-wrap", wave, band), hear(span));
        alignment.append(summary);
      });
      const clips = section(
        ref ? "参考与对应段" : "选版片段",
        "高亮显示整组选版实际听到的区间",
        alignment
      );
      clips.id = "ear-alignment";
      contents.append(clips);
      const revision = revisionForm(tracks, pickKey, job.spec.target_brief_id);
      const plans = planPanel(job, display, add, revision.selectBaseline);
      contents.append(plans);
      if (location.hash === "#ear-production")
        requestAnimationFrame(() => plans.isConnected && jump("ear-production", "instant"));
      const edits = box("ear-pad ear-form");
      v.edits.forEach((e) => {
        const m = points.get(e.moment);
        const prompt = el("textarea", {
          className: "textarea compact",
          readOnly: true,
          value: e.prompt,
          "aria-label": "局部修改提示词",
        });
        const copy = action("复制提示词", async () => {
          try {
            await navigator.clipboard.writeText(e.prompt);
            toast("已复制提示词");
          } catch {
            prompt.focus();
            prompt.select();
            toast("已选中文本，可手动复制。");
          }
        });
        edits.append(
          box(
            "ear-edit",
            line(operations[e.operation], "eyeline"),
            bold(title(e.track)),
            line(display(e.change)),
            hear(m),
            line("保护 · " + display(e.protect)),
            prompt,
            box(
              "ear-actions",
              copy,
              action("参考段计划", () => navigate("plan"))
            ),
            line("新版本复核 · " + display(e.check_after))
          )
        );
      });
      if (!v.edits.length) edits.append(line("本轮没有具体的修改建议。"));
      edits.append(
        small("在 Suno 中自行操作，保留原版回退。下方可带原版一起复核。"),
        revision.node
      );
      const editSection = section("修改与保留", "通用听感建议 · 各模型的具体写法见作曲方案", edits);
      editSection.id = "ear-edits";
      contents.append(editSection);
      const picker = el(
        "select",
        { className: "select" },
        Object.keys(tracks).map((key) => option(key, name(key)))
      );
      const start = el("input", {
        className: "input",
        type: "number",
        step: 0.1,
        min: 0,
        value: 0,
      });
      const end = el("input", { className: "input", type: "number", step: 0.1, min: 0 });
      const bounds = () => {
        start.value = 0;
        end.value = Math.min(20, tracks[picker.value].local.duration_s);
      };
      picker.addEventListener("change", bounds);
      bounds();
      const manual = () => {
        const a = start.valueAsNumber,
          b = end.valueAsNumber;
        if (
          !(a >= 0 && b > a && b - a <= 60 && b <= tracks[picker.value].local.duration_s + 0.002)
        ) {
          toast("区间须在原曲内，最长 60 秒。", "error");
          return;
        }
        add({ artifact_id: picker.value, start_s: a, end_s: b, section: "自选区间" });
      };
      const compare = section(
        "复听与追问",
        "可对齐同一句歌词，或检查修改前后",
        box(
          "ear-pad ear-form",
          picked,
          disclosure(
            "手动选择原曲区间",
            field("版本", picker),
            box(
              "ear-clip",
              field("起点（秒）", start),
              field("终点（秒）", end),
              action("加入自选区间", manual)
            )
          ),
          field("想再听清什么？", task),
          small("追问带上轮选版摘要。选两段后可换序复听，只发音频和问题，两次独立判断。"),
          box("ear-actions", ask, duel)
        )
      );
      compare.id = "ear-compare";
      refreshPicks();
      contents.append(compare);
      const detail = box("ear-detail-list");
      const labels = {
        character: "整体气质",
        melody_hook: "旋律与记忆点",
        vocal_delivery: "人声与咬字",
        arrangement_arc: "编曲与发展",
        emotional_effect: "情感",
        intent_fit: "意图匹配",
        lyric_delivery: "歌词复核",
        readiness: "发布疑点",
        distinctive: "独特性",
        corrections: "与初听的差异",
        uncertainty: "不确定性",
      };
      sorted.forEach((c) => {
        const key = byLabel.get(c.track),
          track = tracks[key];
        const node = disclosure(roles[c.role] + " · " + name(key));
        node.id = "ear-" + c.track;
        const fill = () => {
          if (!node.open || node.childElementCount > 1) return;
          const local = track.local;
          node.append(
            line(
              `本地测量 · ${formatDuration(local.duration_s)} · ${local.integrated_lufs == null ? "响度未知" : local.integrated_lufs.toFixed(1) + " LUFS"} · ${endingLabel(local.ending)}`,
              "ear-note"
            )
          );
          [
            ["first", "01  匿名初听"],
            ["revisit", "02  对照复听"],
          ].forEach(([stage, label]) => {
            track[stage].forEach((part) => {
              const segment = box("ear-pass", line(label + " · " + range(part), "eyeline"));
              for (const [k, text] of Object.entries(labels)) {
                if (part[k]) segment.append(box("ear-reading", bold(text), line(part[k])));
              }
              const match = part.reference_match;
              if (match) {
                const anchor = points.get(match.moment);
                segment.append(
                  box(
                    "ear-reference",
                    bold(
                      anchor
                        ? (match.confidence === "low" ? "可能对应，需核实 · " : "参考对照 · ") +
                            anchor.section
                        : "未定位到明确的对应处"
                    ),
                    line(match.retained),
                    line(match.difference),
                    anchor ? hear(anchor) : null
                  )
                );
              }
              part.moments.forEach((point) => {
                const m = points.get(point.id);
                segment.append(
                  box(
                    "ear-moment",
                    box(
                      "ear-actions",
                      statusChip(kinds[m.kind], m.kind === "risk" ? "manual" : ""),
                      bold(m.section),
                      small("模型把握 · " + { high: "高", medium: "中", low: "低" }[m.confidence])
                    ),
                    line(m.heard),
                    line(m.interpretation, "ear-muted"),
                    hear(m)
                  )
                );
              });
              node.append(segment);
            });
          });
        };
        node.addEventListener("toggle", fill);
        detail.append(node);
      });
      const readings = section("逐版细听", "展开版本，查看初听与对照复听", detail);
      readings.id = "ear-readings";
      contents.append(readings, queueLink);
      refreshIndex();
      if (showQueue && queue.length) jump("ear-compare");
    }

    function revisionForm(tracks, preferred, targetId) {
      const baseline = el(
        "select",
        { className: "select" },
        Object.keys(tracks).map((k) => option(k, name(k)))
      );
      if (preferred) baseline.value = preferred;
      const files = el("input", {
        type: "file",
        multiple: true,
        accept: ".mp3,.wav,.m4a,.flac,.ogg,.aac",
        required: true,
      });
      const title = el("input", {
        className: "input",
        required: true,
        maxLength: 160,
        value: ctx.project.title.slice(0, 148) + " · 修改复核",
      });
      const requirements = ["lyrics", "style", "exclude"].map((key) => {
        const input = el("textarea", {
          className: "textarea compact",
          maxLength: key === "lyrics" ? 100000 : 10000,
        });
        return { key, input };
      });
      const loadBrief = () => {
        const brief = ctx.briefs.find(
          (b) => b.id === (targetId || candidate(baseline.value)?.brief_id)
        );
        requirements.forEach(({ key, input }) => {
          input.value = brief?.[key] || "";
        });
      };
      loadBrief();
      let edited = false;
      for (const { input } of requirements)
        input.addEventListener("input", () => {
          edited = true;
        });
      baseline.addEventListener("change", () => {
        if (!edited) loadBrief();
        else toast("已保留手动填写的目标，请核对是否适用于当前版本。");
      });
      const progress = box("ear-actions");
      const submit = action(
        "创建本地复核项目",
        async () => {
          if (!files.reportValidity() || !title.reportValidity() || !title.value.trim()) return;
          const ticket = epoch;
          const data = new FormData();
          data.set("comparison_source_id", baseline.value);
          data.set("project_id", "recheck-" + Date.now());
          data.set("title", title.value.trim());
          requirements.forEach(({ key, input }) => data.set(key, input.value));
          for (const file of files.files) data.append("files", file);
          submit.disabled = true;
          progress.replaceChildren(line("正在导入修改版…"));
          let job;
          try {
            job = await api("/intakes/upload", { method: "POST", body: data });
            while (ticket === epoch && ["queued", "running"].includes(job.status)) {
              progress.replaceChildren(
                line(`本地导入与分析 · ${job.progress}%`),
                button("查看任务", { href: "/" })
              );
              await new Promise((resolve) => window.setTimeout(resolve, 1000));
              if (ticket !== epoch) return;
              job = await api("/intake-jobs/" + encodeURIComponent(job.id));
            }
            if (ticket !== epoch) return;
            if (job.status !== "succeeded")
              throw new Error(job.error || "未完成，请在导入页检查任务。");
            window.location.assign(job.result.project_url + "?view=astra");
          } catch (e) {
            if (ticket !== epoch) return;
            progress.replaceChildren(errorBox(e.message), button("查看导入任务", { href: "/" }));
            submit.disabled = Boolean(job);
          }
        },
        "primary"
      );
      const node = disclosure(
        "带原版比较修改版",
        box(
          "ear-form",
          line("将所选原版和新录音一起复制进独立项目，只运行本地分析。原项目与选择保持不变。"),
          field("沿用的原版", baseline),
          field("修改版音频", files),
          field("新项目名称", title),
          disclosure(
            "核对新项目的共同目标",
            box(
              "ear-form",
              small("仅预填原有文本，其他要求请在新项目听评时补充。"),
              ...requirements.map(({ key, input }) =>
                field({ lyrics: "歌词", style: "风格", exclude: "排除项" }[key], input)
              ),
              action("从共同目标或所选原版重新填入", () => {
                loadBrief();
                edited = false;
              })
            )
          ),
          box("ear-actions", submit),
          progress
        )
      );
      return {
        node,
        selectBaseline: (key) => {
          if (!Object.hasOwn(tracks, key)) return;
          baseline.value = key;
          baseline.dispatchEvent(new Event("change"));
          node.open = true;
          node.scrollIntoView({ block: "center" });
          baseline.focus({ preventScroll: true });
        },
      };
    }

    function renderFollowup(job) {
      const r = job.result;
      const body = box("ear-pad ear-form", bold(r.question));
      r.excerpts.forEach((span, i) => {
        body.append(
          box(
            "ear-actions",
            playButton(span, "ABCD"[i] + "  "),
            scoreButton(span),
            bold(name(span.artifact_id))
          )
        );
      });
      if (r.mode === "ask") {
        body.append(
          line(r.answer.answer),
          small("依据片段 · " + r.answer.evidence.join("、")),
          line("仍需核实 · " + r.answer.uncertainty),
          line("下一步 · " + r.answer.next_step)
        );
      } else {
        body.append(
          bold("两次换序后的结论 · " + votes[r.consensus]),
          line("按整曲响度对试听副本做衰减。第二轮音频顺序已对调，以下理由保留模型当轮使用的字母。")
        );
        r.rounds.forEach((round, i) =>
          body.append(
            box(
              "ear-moment",
              bold(
                (i ? "第二轮 · 当轮 A 是原 B，B 是原 A" : "第一轮 · 原顺序") +
                  " · 换算后" +
                  votes[round.canonical]
              ),
              line(round.reason)
            )
          )
        );
      }
      body.append(action("回到这次整组听评", () => open(r.review_id)));
      contents.append(section(modes[r.mode], "GPT-6.3 Astra", body));
    }

    options();
    const requested = new URL(window.location.href).searchParams.get("job");
    if (records.some((j) => j.id === requested)) open(requested);
    else if (records.length)
      open(
        records[0].state !== "succeeded"
          ? records[0].id
          : records.find((j) => j.mode === "review" && j.state === "succeeded")?.id || records[0].id
      );
    else compose();
    return page;
  }
  return {
    banner,
    view,
    leave: () => {
      if (dispose) dispose();
      dispose = null;
    },
  };
};
