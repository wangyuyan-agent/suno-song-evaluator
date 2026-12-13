(() => {
  "use strict";

  const bootstrapNode = document.getElementById("app-bootstrap");
  const bootstrap = JSON.parse(bootstrapNode.textContent || "{}");
  bootstrapNode.remove();
  const app = document.getElementById("app");
  const nav = document.getElementById("app-nav");
  const main = document.getElementById("app-main");
  const toastRegion = document.getElementById("toast-region");
  // 复用真正的播放元素，让浏览器自己取得文件头和当前时间点附近的字节。
  // 不创建第二个静音播放器，也不把私有录音写进 CacheStorage 或 IndexedDB。
  const prep = window.AudioPrep = (() => {
    const block = Number(bootstrap.playback_block_s) || 0;
    function enabled() {
      const net = navigator.connection;
      return block > 0 && !document.hidden && !net?.saveData &&
        !["slow-2g", "2g"].includes(net?.effectiveType);
    }
    function cue(audio, time) {
      if (Math.abs(audio.currentTime - time) > 0.001 || audio.ended) audio.currentTime = time;
    }
    function prime(audio, url = audio.getAttribute("src"), time = 0) {
      if (!enabled() || !audio.isConnected || !audio.paused || !url ||
          audio.played.length || audio.error) return;
      const target = new URL(url, location.href);
      if (target.origin !== location.origin) return;
      if (audio.getAttribute("src") !== url) audio.src = url;
      if (audio.preload !== "metadata") audio.preload = "metadata";
      if (time > 0) cue(audio, time);
    }
    function intent(target, prepare) {
      if (!block) return target;
      let timer;
      const stop = () => clearTimeout(timer);
      function run() {
        stop();
        if (enabled() && target.isConnected) prepare();
      }
      target.addEventListener("pointerenter", () => { stop(); timer = setTimeout(run, 90); });
      target.addEventListener("pointerleave", stop);
      target.addEventListener("focusin", run);
      target.addEventListener("pointerdown", run, { passive: true });
      return target;
    }
    function soon(target, prepare, delay = 90) {
      if (!block) return;
      setTimeout(() => {
        if (enabled() && target.isConnected) prepare();
      }, delay);
    }
    return { block, enabled, prime, intent, soon, cue };
  })();

  const waveforms = new Map();
  const waveformRequests = new WeakMap();
  const deferredWaveforms = new WeakMap();
  const waveformObserver =
    "IntersectionObserver" in window
      ? new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              waveformObserver.unobserve(entry.target);
              const request = deferredWaveforms.get(entry.target);
              deferredWaveforms.delete(entry.target);
              if (request) drawWaveform(entry.target, request.url, request.options);
            });
          },
          { rootMargin: "160px" }
        )
      : null;

  const ICONS = {
    link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 15 6-6M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2"/></svg>',
    code: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"/></svg>',
    projects:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/></svg>',
    overview:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 17V6l11-3v11M9 9l11-3"/><g fill="currentColor"><ellipse cx="6" cy="17.6" rx="3.2" ry="2.3" transform="rotate(-20 6 17.6)"/><ellipse cx="17" cy="14.6" rx="3.2" ry="2.3" transform="rotate(-20 17 14.6)"/></g></svg>',
    astra: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 15v-3a9 9 0 0 1 18 0v3M3 13h4v7H5a2 2 0 0 1-2-2ZM21 13h-4v7h2a2 2 0 0 0 2-2ZM10 11v4m4-6v8"/></svg>',
    blind:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h2l1.4-5 2.4 10 2.2-13 2.2 15 2.4-12 1.6 8 1.3-3H21"/></svg>',
    named:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
    plan: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 12h4a4 4 0 0 0 4-4V6m0 12v-2a4 4 0 0 0-4-4"/></svg>',
    download:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 20h14"/></svg>',
    arrow:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"/></svg>',
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7Z"/></svg>',
    pause:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5v14M15 5v14"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg>',
    forward:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 6 6 6-6 6"/></svg>',
  };

  const REASON_LABELS = {
    warmth_fullness: "温暖度与饱满度",
    hook_catchiness: "旋律是否抓耳",
    vocal_timbre_identity: "人声音色与辨识度",
    arrangement_harmony_development: "编曲与和声发展",
    lyric_delivery: "歌词表达",
    ending_completeness: "结尾完成度",
    overall_preference: "整体偏好",
  };

  const AXIS_LABELS = {
    compliance: ["需求匹配", "REQUIREMENT FIT"],
    craft: ["作品完成度", "COMPLETENESS"],
    release_readiness: ["直接发布可行性", "RELEASE READINESS"],
    distinctiveness: ["差异身份", "DISTINCT IDENTITY"],
  };

  const STATUS_LABELS = {
    pass: "通过",
    fail: "未通过",
    indeterminate: "需要人工确认",
    not_evaluated: "未采集",
    ready: "可直接发布",
    needs_suno_edit: "需要 Suno 内编辑",
    blocked: "暂不推荐",
    recommended: "建议发布",
    unique_survivor: "唯一通过候选",
    abstain: "暂不推荐",
    no_release_candidate: "没有可发布候选",
  };

  const CONFIDENCE_LABELS = {
    high: "高",
    medium: "中",
    low: "低",
    indeterminate: "待定",
  };

  const REQUIREMENT_LABELS = {
    "Frozen burden-bearing lyric lines": "关键歌词保持原文",
    "No drums or percussion": "不加入鼓或打击乐",
    "Captured generation lyrics and section order": "捕获的歌词与段落顺序",
    "Captured generation style intent": "捕获的生成风格意图",
    "Frozen lyrics must remain correct and intelligible":
      "冻结歌词必须正确且清晰可辨",
    "Declared style intent": "已声明的风格意图",
  };

  const ENDING_LABELS = {
    silence_tail: "静音尾段",
    natural_decay: "自然衰减",
    active_audio_at_boundary: "边界仍有活动音频",
    likely_abrupt_boundary: "疑似突然截断",
    indeterminate: "待确认",
  };

  const PRESERVATION_LABELS = {
    structural_gesture: "结构感觉",
    melody_rhythm: "旋律 / 节奏",
    exact_audio: "精确音频",
  };

  const PLAN_TEXT = new Map([
    [
      "Open the target song in Library or Create; choose More Actions, then Edit and Replace Section.",
      "在 Library 或 Create 打开目标歌曲，依次选择 More Actions、Edit、Replace Section。",
    ],
    [
      "Select from a clean boundary before the complete Bridge phrase through a clean boundary after the first complete Chorus phrase.",
      "从完整 Bridge 前的干净边界开始，选到第一段完整 Chorus 后的干净边界。",
    ],
    [
      "Keep the frozen lyrics unchanged and enter only the positive local transition direction.",
      "冻结歌词保持原文，只填写正向、局部的转场方向。",
    ],
    [
      "Confirm one batch of two versions; do not choose by title or order.",
      "确认生成一批两个版本；不要按标题或出现顺序选择。",
    ],
    [
      "Download or retain both Whole Song results and rerun this evaluator.",
      "下载或保留两个 Whole Song 结果，再回到本工具重新评估。",
    ],
    [
      "Stop after two batches; if neither passes, keep the target fallback.",
      "最多两批；若都未通过，停止生成并保留目标候选作为回退。",
    ],
    [
      "wrong, missing, reordered, or unintelligible frozen lyric",
      "冻结歌词错误、缺失、乱序或无法听清",
    ],
    ["mid-line hard cut or obvious edit seam", "句中硬切或明显编辑接缝"],
    [
      "unexpected vocalist or vocal-register identity change",
      "歌手或声区身份发生非预期变化",
    ],
    ["long instrumental detour before Chorus", "进入 Chorus 前出现过长器乐绕行"],
    [
      "new drums or percussion that violate the Brief",
      "新增鼓或打击乐违反 Brief",
    ],
    [
      "surrounding protected target material regresses",
      "替换区周围原本受保护的目标内容出现退化",
    ],
    [
      "User must explicitly initiate every generation; the tool never spends credits.",
      "每次生成都必须由你明确发起；本工具不会自动消耗 credits。",
    ],
    [
      "Replace Section requires a paid Pro or Premier subscription.",
      "Replace Section 需要 Pro 或 Premier 付费订阅。",
    ],
    [
      "The tool will not substitute a Sample workflow because it cannot enforce section-relative placement.",
      "工具不会改用 Sample 流程，因为它无法强制参考内容落在指定歌曲段落。",
    ],
    [
      "A 16-second Sample or audio upload cannot guarantee exact placement inside a new full song.",
      "16 秒 Sample 或音频上传无法保证它在新完整歌曲中的精确位置。",
    ],
    [
      "Without measured retention evidence, the tool will not relabel a structural resemblance as exact or melody-rhythm preservation.",
      "缺少测得的保留证据时，工具不会把结构相似改称为精确、旋律或节奏保留。",
    ],
    [
      "Studio availability does not by itself prove that a generative edit retained the requested audio identity.",
      "拥有 Studio 本身不能证明生成式编辑保留了要求的音频身份。",
    ],
    [
      "Studio-only multitrack operations are unavailable on Pro.",
      "Pro 订阅不能使用仅限 Studio 的多轨操作。",
    ],
  ]);

  const SOURCE_RULE_LABELS = {
    use_target_as_edit_parent: "使用目标候选作为编辑父级",
    do_not_attach_reference_as_sample: "不要把参考音频作为 Sample 附加",
  };

  const EVIDENCE_TRANSLATIONS = new Map([
    [
      "Analysis is available, but formal recommendation is withheld.",
      "本地分析已完成。以下项目还需核实，暂缓给出发布建议。",
    ],
    [
      "ProjectDecisionPolicy is missing",
      "请在具名复核中设置发布规则",
    ],
    ["ProjectDecisionPolicy has not been fully declared by the user", "请在具名复核中确认发布规则"],
    ["Compliance floor is missing", "尚未设置需求匹配的最低标准"],
    ["N/A ceiling is missing", "尚未设置未判断项（N/A）的比例上限"],
    ["critical Compliance evidence is indeterminate", "关键创作要求是否满足仍需核实"],
    ["cross-Brief compliance_vs_target is missing", "各版创作要求不同，尚未按同一目标逐版复核"],
    ["No candidates were supplied.", "没有可供比较的版本。"],
    ["candidate set is empty", "请先导入候选录音"],
    ["All candidates failed the T1 gate.", "全部版本都有已确认的严重问题。"],
    ["The hard failure is common-mode; selecting another take in this batch cannot fix it.",
      "这批录音都有同一处问题，换一个版本也无法满足这项硬性要求。"],
    ["The T1 failures are candidate-specific.", "不同版本需要分别处理各自的严重问题。"],
    ["No T1 survivor met the declared Compliance floor.", "排除严重问题后，余下的版本均未达到需求匹配的最低标准。"],
    ["Compliance floor eliminated every survivor", "没有版本满足全部发布条件"],
    ["Only one candidate survived T1 and Compliance gating.", "只有这个版本同时通过了严重问题与需求匹配检查。"],
    ["Only one Take survived T1 and Compliance gating.", "只有这一条录音通过了严重问题与需求匹配检查。"],
    ["Artifact-level selection within a Take is tied.", "同一条录音有多个成品并列，请再听一遍。"],
    ["All declared directional axes tie or conflict.", "各项判断打平或互有取舍，暂时选不出唯一版本。"],
    [
      "blind-listening probes failed; subjective round invalid",
      "盲听还未通过校准，这轮选择暂不计入复核",
    ],
    [
      "no valid blind-listening evidence",
      "尚无有效的匿名盲听证据",
    ],
  ]);

  function localizeEvidence(value, context = null) {
    const text = displayValue(value, "");
    const missing = text.match(/^(.+): Compliance is missing$/);
    if (missing) {
      const candidate = context && findCandidate(context, missing[1]);
      return `${candidate?.title || missing[1]} 尚未核对创作要求`;
    }
    const tied = text.match(/^take (.+): no unique ReleaseArtifact$/);
    if (tied) return `录音 ${tied[1]} 还需人工选定发布文件`;
    const axis = text.match(/^(\w+) exceeds the declared noise threshold$/);
    if (axis && AXIS_LABELS[axis[1]]) return `${AXIS_LABELS[axis[1]][0]}的差异超过了设定的容差`;
    const cost = text.match(/^alternate loses on (\w+)(?: at ([\d.]+)s)?$/);
    if (cost && AXIS_LABELS[cost[1]]) {
      return `${AXIS_LABELS[cost[1]][0]}稍弱${cost[2] ? "（" + formatTime(Number(cost[2])) + "）" : ""}`;
    }
    const complianceNa = text.match(
      /^(.+): Compliance N\/A exceeds policy ceiling$/
    );
    if (complianceNa) {
      const candidate = context ? findCandidate(context, complianceNa[1]) : null;
      return `${candidate?.title || complianceNa[1]}：需求匹配的 N/A 比例超过已确认上限`;
    }
    const normalizedDivergence = text.match(
      /^time-normalized (pitch_harmony|rhythm_onset|energy_structure) divergence$/
    );
    if (normalizedDivergence) {
      const family = {
        pitch_harmony: "旋律 / 和声",
        rhythm_onset: "节奏 / 起音",
        energy_structure: "能量 / 结构",
      }[normalizedDivergence[1]];
      return `按时间归一后的${family}差异`;
    }
    return EVIDENCE_TRANSLATIONS.get(text) || text;
  }

  function requirementLabel(value) {
    return REQUIREMENT_LABELS[value] || displayValue(value);
  }

  function requirementSummary(requirement) {
    if (typeof requirement.value === "boolean") return requirement.value ? "是" : "否";
    const value =
      typeof requirement.value === "string"
        ? requirement.value
        : JSON.stringify(requirement.value);
    const compact = displayValue(value).replace(/\s+/g, " ").trim();
    if (requirement.id.toLowerCase().includes("lyric")) {
      const sectionCount = (compact.match(/\[[^\]]+\]/g) || []).length;
      return `已冻结 ${compact.length} 字${
        sectionCount ? ` · ${sectionCount} 个段落标记` : ""
      }`;
    }
    return compact.length > 160 ? `${compact.slice(0, 157)}…` : compact;
  }

  function endingLabel(value) {
    return ENDING_LABELS[value] || displayValue(value);
  }

  function preservationLabel(value) {
    return PRESERVATION_LABELS[value] || displayValue(value);
  }

  function directiveTargetId(directive) {
    return directive.resolved_target_id || directive.target_artifact_id || null;
  }

  function localizePlanText(value) {
    return PLAN_TEXT.get(displayValue(value, "")) || displayValue(value);
  }

  function create(tag, options = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(options)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "className") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "html") node.innerHTML = value;
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key === "on") {
        for (const [eventName, handler] of Object.entries(value)) {
          node.addEventListener(eventName, handler);
        }
      } else if (key in node && key !== "form") {
        try {
          node[key] = value;
        } catch {
          node.setAttribute(key, value);
        }
      } else {
        node.setAttribute(key, value);
      }
    }
    const values = Array.isArray(children) ? children : [children];
    for (const child of values) {
      if (child === undefined || child === null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function fragment(...children) {
    const result = document.createDocumentFragment();
    children.flat().forEach((child) => {
      if (child !== undefined && child !== null && child !== false) result.append(child);
    });
    return result;
  }

  function button(label, options = {}) {
    const node = create(
      options.href ? "a" : "button",
      {
        className: `button${options.variant ? ` ${options.variant}` : ""}`,
        href: options.href,
        type: options.href ? undefined : options.type || "button",
        disabled: options.disabled,
        title: options.title,
        on: options.onClick ? { click: options.onClick } : undefined,
      },
      []
    );
    if (options.icon) node.insertAdjacentHTML("beforeend", ICONS[options.icon]);
    node.append(document.createTextNode(label));
    if (options.trailingIcon) node.insertAdjacentHTML("beforeend", ICONS[options.trailingIcon]);
    return node;
  }

  function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || seconds === "") return "未采集";
    if (!Number.isFinite(Number(seconds))) return "未采集";
    const total = Math.max(0, Math.round(Number(seconds)));
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${minutes}:${String(rest).padStart(2, "0")}`;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return "00:00";
    const total = Math.max(0, Math.floor(seconds));
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(
      total % 60
    ).padStart(2, "0")}`;
  }

  function displayValue(value, fallback = "未采集") {
    if (value === undefined || value === null || value === "") return fallback;
    return String(value);
  }

  function statusChip(label, kind = "") {
    return create("span", {
      className: `status-chip${kind ? ` ${kind}` : ""}`,
      text: label,
    });
  }

  function pageHeader({ kicker, title, subtitle = [], actions = [], overture = false }) {
    const titleBlock = create("div", {}, [
      create("p", { className: "page-kicker", text: kicker }),
      create("h1", { className: "page-title", text: title }),
      create(
        "p",
        { className: "page-subtitle" },
        subtitle.map((item) => create("span", { text: item }))
      ),
    ]);
    return create("header", { className: "page-head" }, [
      titleBlock,
      create("div", { className: "head-actions" }, actions),
      overture ? window.Notation.cover(bootstrap.overture) : null,
    ]);
  }

  function section(title, subtitle = "", body = null, meta = "") {
    const titleNode = create("h2", { className: "section-title" }, [
      create("span", { text: title }),
      subtitle ? create("small", { text: subtitle }) : null,
    ]);
    return create("section", { className: "section" }, [
      create("header", { className: "section-head" }, [
        titleNode,
        meta ? create("div", { className: "section-meta", text: meta }) : null,
      ]),
      body,
    ]);
  }

  function emptyState(title, text, action = null) {
    return create("div", { className: "empty-state" }, [
      create("div", { className: "empty-symbol", text: "○", "aria-hidden": "true" }),
      create("h3", { text: title }),
      create("p", { text }),
      action ? create("div", { style: "margin-top:16px" }, [action]) : null,
    ]);
  }

  async function api(path, options = {}) {
    const isFormData = options.body instanceof FormData;
    const response = await fetch(path, {
      ...options,
      headers: {
        Accept: "application/json",
        ...(options.body && !isFormData
          ? { "Content-Type": "application/json" }
          : {}),
        ...(options.headers || {}),
      },
    });
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json")
      ? await response.json()
      : await response.text();
    if (!response.ok) {
      let detail = payload;
      if (payload && typeof payload === "object") {
        detail = payload.detail || payload;
      }
      if (Array.isArray(detail)) {
        detail = detail
          .map((item) => {
            if (!item || typeof item !== "object") return String(item);
            const location = Array.isArray(item.loc) ? item.loc.join(" → ") : "";
            return `${location ? `${location}：` : ""}${item.msg || JSON.stringify(item)}`;
          })
          .join("；");
      } else if (detail && typeof detail === "object") {
        detail = JSON.stringify(detail);
      }
      const error = new Error(detail || `请求失败（${response.status}）`);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  // 任务本身在服务端继续。标签页不可见时不发进度请求，回来后只补一次。
  function deferRefresh(callback, delay) {
    const tick = () => {
      if (document.hidden) {
        document.addEventListener("visibilitychange", tick);
        return;
      }
      cancel();
      callback();
    };
    const timer = window.setTimeout(tick, delay);
    function cancel() {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    }
    return cancel;
  }

  // 全屏元素以外的提示不可见。复听区增加、重复和已满都沿用同一反馈。
  document.addEventListener("fullscreenchange", () => {
    (document.fullscreenElement || document.body).append(toastRegion);
  });

  function toast(message, kind = "") {
    const node = create("div", {
      className: `toast${kind ? ` ${kind}` : ""}`,
      text: message,
      role: kind === "error" ? "alert" : "status",
    });
    toastRegion.append(node);
    window.setTimeout(() => node.remove(), 4200);
  }

  function setBusy(value) {
    app.setAttribute("aria-busy", value ? "true" : "false");
  }

  function renderError(error) {
    document.body.classList.remove("blind-page");
    main.replaceChildren(
      create("div", { className: "error-page", role: "alert" }, [
        create("h1", { text: "无法打开此复核界面" }),
        create("p", {
          text: error instanceof Error ? error.message : String(error),
        }),
        button("返回项目列表", { href: "/", variant: "primary" }),
      ])
    );
    setBusy(false);
  }

  function navItem({ label, icon, href, active, disabled, onClick }) {
    const item = create(href && !disabled ? "a" : "button", {
      className: "nav-item",
      type: href ? undefined : "button",
      href: disabled ? undefined : href,
      "aria-label": label,
      "aria-current": active ? "page" : undefined,
      "aria-disabled": disabled ? "true" : undefined,
      dataset: { label },
      html: ICONS[icon],
      on: onClick && !disabled ? { click: onClick } : undefined,
    });
    const navLabels = {
      projects: "项目", overview: "总览", astra: "听评室", blind: "盲听", named: "复核", plan: "参考段",
    };
    item.append(create("span", { className: "nav-caption", text: navLabels[icon], "aria-hidden": "true" }));
    return item;
  }

  function renderNavigation({ active, project, blindUrl, onWorkspaceView }) {
    const projectId = project?.id;
    const list = create("div", { className: "nav-list" });
    list.append(
      navItem({
        label: "项目列表",
        icon: "projects",
        href: "/",
        active: active === "projects",
      })
    );
    if (projectId) {
      list.append(
        navItem({
          label: "项目总览",
          icon: "overview",
          href: `/projects/${encodeURIComponent(projectId)}?view=overview`,
          active: active === "overview",
          onClick: onWorkspaceView
            ? (event) => {
                event.preventDefault();
                onWorkspaceView("overview");
              }
            : undefined,
        }),
        navItem({
          label: "Astra 听评",
          icon: "astra",
          href: `/projects/${encodeURIComponent(projectId)}?view=astra`,
          active: active === "astra",
          onClick: onWorkspaceView ? (event) => {
            event.preventDefault();
            onWorkspaceView("astra");
          } : undefined,
        }),
        navItem({
          label: blindUrl ? "盲听工作台" : "尚未创建盲听轮次",
          icon: "blind",
          href: blindUrl || undefined,
          active: active === "blind",
          disabled: !blindUrl && active !== "blind",
        }),
        navItem({
          label: "具名复核",
          icon: "named",
          href: `/projects/${encodeURIComponent(projectId)}?view=named`,
          active: active === "named",
          onClick: onWorkspaceView
            ? (event) => {
                event.preventDefault();
                onWorkspaceView("named");
              }
            : undefined,
        }),
        navItem({
          label: "参考段计划",
          icon: "plan",
          href: `/projects/${encodeURIComponent(projectId)}?view=plan`,
          active: active === "plan",
          onClick: onWorkspaceView
            ? (event) => {
                event.preventDefault();
                onWorkspaceView("plan");
              }
            : undefined,
        })
      );
    }
    nav.replaceChildren(
      create("a", {
        className: "brand",
        href: "/",
        "aria-label": "Song Evaluator 项目列表",
      }, [create("img", {src:document.querySelector('link[rel="icon"]').href,width:44,height:44,alt:""})]),
      list,
      create("div", { className: "nav-meta" }, [
        create("strong", { text: project?.title || "私有分析" }),
        create("span", {
          text: project ? "不上传至 Suno" : "PRIVATE",
        }),
      ])
    );
  }

  async function fetchWaveform(url, { start, end }) {
    const wave = new URL(url, location.origin);
    if (wave.origin !== location.origin) throw new Error("仅支持本地录音");
    wave.pathname = wave.pathname.endsWith("/audio")
      ? wave.pathname.slice(0, -5) + "waveform"
      : wave.pathname + "/waveform";
    if (Number.isFinite(start)) wave.searchParams.set("start", start);
    if (Number.isFinite(end)) wave.searchParams.set("end", end);
    const key = wave.href;
    let pending = waveforms.get(key);
    if (!pending) {
      pending = fetch(wave).then(async (response) => {
        if (!response.ok) throw new Error("所选区间暂时无法读取");
        const peaks = new Uint8Array(await response.arrayBuffer());
        const seconds = Number(response.headers.get("X-Clip-Seconds"));
        if (!peaks.length || !seconds) throw new Error("未读到有效的波形");
        return { peaks, seconds };
      });
      // 仅留当前标签页最近的缩略图，不让浏览器为绘图下载完整录音。
      if (waveforms.size >= 96) waveforms.delete(waveforms.keys().next().value);
      waveforms.set(key, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (waveforms.get(key) === pending) waveforms.delete(key);
      throw error;
    }
  }

  async function drawWaveform(canvas, url, options = {}) {
    const requestToken = Symbol("waveform");
    waveformRequests.set(canvas, requestToken);
    const parentWidth = canvas.clientWidth || 320;
    const parentHeight = canvas.clientHeight || 60;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.floor(parentWidth * scale));
    canvas.height = Math.max(1, Math.floor(parentHeight * scale));
    const context = canvas.getContext("2d");
    context.clearRect(0, 0, canvas.width, canvas.height);
    try {
      const { peaks, seconds } = await fetchWaveform(url, options);
      if (waveformRequests.get(canvas) !== requestToken) return null;
      const columns = Math.min(peaks.length, Math.max(40,
        Math.floor(canvas.width / (options.dense ? 3 : 5))
      ));
      const center = canvas.height / 2;
      const maxHeight = canvas.height * 0.42;
      context.strokeStyle = options.color || "rgba(23,22,19,.48)";
      context.lineWidth = Math.max(1, scale);
      context.beginPath();
      for (let index = 0; index < columns; index += 1) {
        const start = Math.floor((index * peaks.length) / columns);
        const end = Math.floor(((index + 1) * peaks.length) / columns);
        let peak = 0;
        for (let i = start; i < end; i++) peak = Math.max(peak, peaks[i]);
        const x = ((index + 0.5) / columns) * canvas.width;
        const height = Math.max(scale, (peak / 255) * maxHeight);
        context.moveTo(x, center - height);
        context.lineTo(x, center + height);
      }
      context.stroke();
      canvas.setAttribute(
        "aria-label",
        `由当前音频解码生成的波形，时长 ${formatDuration(seconds)}`
      );
      return seconds;
    } catch (error) {
      if (waveformRequests.get(canvas) !== requestToken) return null;
      context.strokeStyle = options.errorColor || "rgba(23,22,19,.18)";
      context.lineWidth = scale;
      context.beginPath();
      context.moveTo(0, canvas.height / 2);
      context.lineTo(canvas.width, canvas.height / 2);
      context.stroke();
      canvas.setAttribute("aria-label", `波形不可用：${error.message}`);
      return null;
    }
  }

  function drawWaveformWhenVisible(canvas, url, options = {}) {
    if (!waveformObserver) {
      drawWaveform(canvas, url, options);
      return;
    }
    deferredWaveforms.set(canvas, { url, options });
    waveformObserver.observe(canvas);
  }

  function findCandidate(context, artifactId) {
    return context.candidates.find((item) => item.artifact_id === artifactId);
  }

  function candidateLabel(candidate) {
    if (!candidate) return "";
    return `${candidate.title} · ${formatDuration(
      candidate.measured_duration_s || candidate.platform_duration_s
    )}`;
  }

  function operationLabel(operation) {
    const labels = {
      raw: "原始候选",
      crop: "裁剪",
      edit_crop: "裁剪",
      cover: "翻唱",
      replace_section: "替换片段",
      extend: "续写",
      remaster: "重新母带处理",
      unknown: "操作未知",
    };
    return labels[operation] || displayValue(operation, "操作未知");
  }

  function intakeField(label, control, helper = "", className = "") {
    return create("div", { className: `field${className ? ` ${className}` : ""}` }, [
      create("label", { text: label, htmlFor: control.id }),
      control,
      helper ? create("small", { className: "field-helper", text: helper }) : null,
    ]);
  }

  function humanFileSize(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function parseParentDeclarations(value) {
    return value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf("=");
        if (separator < 1 || separator === line.length - 1) {
          throw new Error("父级关系必须使用 CHILD_CLIP_ID=PARENT_CLIP_ID_OR_SUNO_URL");
        }
        return {
          child_clip_id: line.slice(0, separator).trim(),
          parent: line.slice(separator + 1).trim(),
        };
      });
  }

  function buildIntakeComposer(onJobCreated) {
    let source = "suno";
    let previewClips = [];
    const root = create("div", { className: "intake-composer", id: "new-analysis" });
    const modeRoot = create("div", { className: "intake-mode", role: "tablist" });
    const panel = create("div", {
      className: "intake-panel",
      id: "intake-source-panel",
      role: "tabpanel",
      tabIndex: 0,
    });
    const modePanels = new Map();

    function metadataFields(prefix) {
      const projectId = create("input", {
        id: `${prefix}-project-id`,
        className: "input",
        required: true,
        maxLength: 80,
        pattern: "[\\w\\u4e00-\\u9fff\\-]{1,80}",
        placeholder: "spring-final",
        autocomplete: "off",
      });
      const title = create("input", {
        id: `${prefix}-title`,
        className: "input",
        required: true,
        maxLength: 160,
        placeholder: "春 · 发布候选",
        autocomplete: "off",
      });
      const lyrics = create("textarea", {
        id: `${prefix}-lyrics`,
        className: "textarea",
        maxLength: 100000,
        placeholder: "可留空；填写时会作为冻结歌词要求",
      });
      const style = create("textarea", {
        id: `${prefix}-style`,
        className: "textarea compact",
        maxLength: 10000,
        placeholder: "例如：饱满、温暖、女声克制",
      });
      const exclude = create("textarea", {
        id: `${prefix}-exclude`,
        className: "textarea compact",
        maxLength: 10000,
        placeholder: "例如：避免突然转冷、过长器乐绕行",
      });
      const analyze = create("input", {
        id: `${prefix}-analyze`,
        type: "checkbox",
        checked: true,
      });
      return { projectId, title, lyrics, style, exclude, analyze };
    }

    function advancedFields(fields, extra = null) {
      return create("details", { className: "intake-advanced" }, [
        create("summary", { text: "创作约束与高级选项" }),
        create("div", { className: "form-grid" }, [
          intakeField("冻结歌词（可选）", fields.lyrics, "只作为评估要求，不会发送给 Suno。", "span-2"),
          intakeField("Style（可选）", fields.style),
          intakeField("Exclude（可选）", fields.exclude),
          extra,
          create("label", { className: "check-row span-2" }, [
            fields.analyze,
            create("span", {}, [
              create("strong", { text: "导入完成后立即运行技术分析" }),
              create("small", { text: "分析在你的服务器上执行，可在任务区查看进度。" }),
            ]),
          ]),
        ]),
      ]);
    }

    function resetIdentityFields(fields) {
      fields.projectId.value = "";
      fields.title.value = "";
    }

    function renderSuno() {
      previewClips = [];
      let previewedUrl = "";
      let maxSelectable = 24;
      const fields = metadataFields("suno");
      const url = create("input", {
        id: "suno-url",
        className: "input",
        type: "url",
        required: true,
        placeholder: "https://suno.com/s/... 或 /playlist/...",
        autocomplete: "off",
      });
      const parents = create("textarea", {
        id: "suno-parents",
        className: "textarea compact mono",
        placeholder: "每行一条：CHILD_CLIP_ID=PARENT_CLIP_ID_OR_SUNO_URL",
      });
      const previewStatus = create("div", { className: "form-status", role: "status" });
      const clipRoot = create("div", { className: "intake-clips" });
      const submit = button("创建分析项目", { variant: "primary", type: "submit", disabled: true });

      function renderClips() {
        clipRoot.replaceChildren(
          ...previewClips.map((clip, index) => {
            const checkbox = create("input", {
              type: "checkbox",
              value: clip.id,
              checked: index < maxSelectable,
              on: {
                change: () => {
                  const selected = clipRoot.querySelectorAll("input:checked");
                  if (checkbox.checked && selected.length > maxSelectable) {
                    checkbox.checked = false;
                    previewStatus.className = "form-status error";
                    previewStatus.textContent = `一次最多选择 ${maxSelectable} 个候选。`;
                  }
                  submit.disabled = !clipRoot.querySelector("input:checked");
                },
              },
            });
            return create("label", { className: "intake-clip" }, [
              checkbox,
              create("span", { className: "intake-clip-copy" }, [
                create("strong", { text: clip.title || "未命名 Suno 候选" }),
                create("small", { text: `${formatDuration(clip.duration)} · ${clip.id}` }),
              ]),
              clip.audio_url
                ? create("audio", { controls: true, preload: "none", src: clip.audio_url })
                : statusChip("无公开音频", "unknown"),
            ]);
          })
        );
      }

      const preview = button("读取候选", {
        onClick: async () => {
          if (!url.reportValidity()) return;
          preview.disabled = true;
          previewStatus.className = "form-status";
          previewStatus.textContent = "正在读取 Suno 公开页面…";
          try {
            const result = await api("/intakes/suno/preview", {
              method: "POST",
              body: JSON.stringify({ url: url.value.trim() }),
            });
            previewClips = result.clips;
            maxSelectable = result.max_selectable || 24;
            previewedUrl = url.value.trim();
            renderClips();
            submit.disabled = previewClips.length === 0;
            previewStatus.className = "form-status success";
            previewStatus.textContent = result.count > maxSelectable
              ? `已读取 ${result.count} 个候选；一次最多选择 ${maxSelectable} 个。`
              : `已读取 ${result.count} 个候选；请选择要比较的版本。`;
          } catch (error) {
            previewStatus.className = "form-status error";
            previewStatus.textContent = error.message;
          } finally {
            preview.disabled = false;
          }
        },
      });
      url.addEventListener("input", () => {
        if (!previewedUrl || url.value.trim() === previewedUrl) return;
        previewedUrl = "";
        previewClips = [];
        clipRoot.replaceChildren();
        submit.disabled = true;
        previewStatus.className = "form-status";
        previewStatus.textContent = "链接已改变，请重新读取候选。";
      });
      const form = create("form", {
        className: "intake-form",
        on: {
          submit: async (event) => {
            event.preventDefault();
            if (!form.reportValidity()) return;
            if (!previewedUrl || url.value.trim() !== previewedUrl) {
              previewStatus.className = "form-status error";
              previewStatus.textContent = "请先读取当前链接的候选。";
              return;
            }
            const selected = [...clipRoot.querySelectorAll("input:checked")].map(
              (item) => item.value
            );
            if (!selected.length) {
              previewStatus.className = "form-status error";
              previewStatus.textContent = "至少选择一个候选。";
              return;
            }
            submit.disabled = true;
            previewStatus.className = "form-status";
            previewStatus.textContent = "正在创建任务…";
            try {
              const job = await api("/intakes/suno", {
                method: "POST",
                body: JSON.stringify({
                  project_id: fields.projectId.value.trim(),
                  title: fields.title.value.trim(),
                  url: url.value.trim(),
                  selected_clip_ids: selected,
                  lyrics: fields.lyrics.value.trim() || null,
                  style: fields.style.value.trim() || null,
                  exclude: fields.exclude.value.trim() || null,
                  parents: parseParentDeclarations(parents.value),
                  analyze_now: fields.analyze.checked,
                }),
              });
              previewStatus.className = "form-status success";
              previewStatus.textContent = "任务已创建，可在下方继续查看进度。";
              onJobCreated(job);
              resetIdentityFields(fields);
              submit.disabled = false;
            } catch (error) {
              previewStatus.className = "form-status error";
              previewStatus.textContent = error.message;
              submit.disabled = false;
            }
          },
        },
      }, [
        create("div", { className: "intake-lead" }, [
          create("div", {}, [
            create("h3", { text: "从 Suno 导入" }),
            create("p", { text: "粘贴公开链接，读取歌单后勾选要比较的版本。" }),
          ]),
          statusChip("只读 Suno", "recorded"),
        ]),
        create("div", { className: "form-grid intake-primary-fields" }, [
          intakeField("Suno 分享或 Playlist 链接", url, "仅限 suno.com", "span-2"),
          intakeField("项目名称", fields.title),
          intakeField("项目 ID", fields.projectId, "创建后不可修改。可用中文、字母、数字和连字符。"),
        ]),
        create("div", { className: "intake-preview-action" }, [preview, previewStatus]),
        clipRoot,
        advancedFields(
          fields,
          intakeField("已知父级关系（可选）", parents, "浏览器端只接受候选 Clip ID 或 Suno URL，不接受服务器路径。", "span-2")
        ),
        create("footer", { className: "form-footer" }, [
          create("span", { className: "intake-privacy", text: "音频会下载到你的私有服务器，保持原始字节。" }),
          submit,
        ]),
      ]);
      return form;
    }

    function renderUpload() {
      const fields = metadataFields("upload");
      const fileInput = create("input", {
        id: "upload-files",
        type: "file",
        accept: ".wav,.wave,.mp3,.m4a,.flac,.ogg,.aac,audio/*",
        multiple: true,
        required: true,
        className: "sr-file-input",
      });
      const fileList = create("div", { className: "upload-file-list" });
      const uploadStatus = create("div", { className: "form-status", role: "status" });
      const submit = button("上传并分析", { variant: "primary", type: "submit" });

      function renderFiles() {
        const files = [...fileInput.files];
        fileList.replaceChildren(
          ...(files.length
            ? files.map((file) => create("div", { className: "upload-file" }, [
                create("span", { text: file.name }),
                create("small", { text: humanFileSize(file.size) }),
              ]))
            : [create("p", { text: "支持 WAV、MP3、M4A、FLAC、OGG、AAC；最多 24 首。" })])
        );
      }
      fileInput.addEventListener("change", renderFiles);
      const drop = create("label", { className: "upload-drop", htmlFor: fileInput.id }, [
        create("span", { className: "upload-mark", text: "+", "aria-hidden": "true" }),
        create("strong", { text: "选择要比较的歌曲" }),
        create("small", { text: "可一次选择多个文件；服务器会验证实际音频，不会转码。" }),
        fileInput,
      ]);
      renderFiles();

      const form = create("form", {
        className: "intake-form",
        on: {
          submit: async (event) => {
            event.preventDefault();
            if (!form.reportValidity()) return;
            const files = [...fileInput.files];
            if (!files.length) return;
            submit.disabled = true;
            uploadStatus.className = "form-status";
            uploadStatus.textContent = "正在上传并校验原始音频，请保持页面打开…";
            const body = new FormData();
            body.append("project_id", fields.projectId.value.trim());
            body.append("title", fields.title.value.trim());
            body.append("lyrics", fields.lyrics.value.trim());
            body.append("style", fields.style.value.trim());
            body.append("exclude", fields.exclude.value.trim());
            body.append("analyze_now", String(fields.analyze.checked));
            files.forEach((file) => body.append("files", file, file.name));
            try {
              const job = await api("/intakes/upload", { method: "POST", body });
              uploadStatus.className = "form-status success";
              uploadStatus.textContent = "上传完成，分析任务已进入队列。";
              onJobCreated(job);
              resetIdentityFields(fields);
              submit.disabled = false;
            } catch (error) {
              uploadStatus.className = "form-status error";
              uploadStatus.textContent = error.message;
              submit.disabled = false;
            }
          },
        },
      }, [
        create("div", { className: "intake-lead" }, [
          create("div", {}, [
            create("h3", { text: "上传已经下载的候选" }),
            create("p", { text: "适合 WAV 或从 Suno 下载的完整歌曲。上传只发生在浏览器与你的私有服务器之间。" }),
          ]),
          statusChip("Byte exact", "measured"),
        ]),
        create("div", { className: "form-grid intake-primary-fields" }, [
          intakeField("项目 ID", fields.projectId, "可使用中文、字母、数字和连字符。"),
          intakeField("项目名称", fields.title),
          create("div", { className: "span-2" }, [drop, fileList]),
        ]),
        advancedFields(fields),
        create("footer", { className: "form-footer" }, [uploadStatus, submit]),
      ]);
      return form;
    }

    function renderAdvanced() {
      const fields = metadataFields("advanced");
      fields.projectId.required = false;
      fields.title.required = false;
      const payload = create("textarea", {
        id: "advanced-json",
        className: "textarea intake-json mono",
        required: true,
        spellcheck: "false",
        placeholder: "粘贴 song-eval fetch-suno 输出的 JSON 数组，或完整 ProjectManifest JSON 对象",
      });
      const status = create("div", { className: "form-status", role: "status" });
      const submit = button("验证并导入", { variant: "primary", type: "submit" });
      const form = create("form", {
        className: "intake-form",
        on: {
          submit: async (event) => {
            event.preventDefault();
            if (!form.reportValidity()) return;
            submit.disabled = true;
            status.className = "form-status";
            status.textContent = "正在验证 JSON…";
            try {
              const parsed = JSON.parse(payload.value);
              if (Array.isArray(parsed)) {
                const job = await api("/intakes/suno/snapshot", {
                  method: "POST",
                  body: JSON.stringify({
                    project_id: fields.projectId.value.trim(),
                    title: fields.title.value.trim(),
                    snapshots: parsed,
                    lyrics: fields.lyrics.value.trim() || null,
                    style: fields.style.value.trim() || null,
                    exclude: fields.exclude.value.trim() || null,
                    analyze_now: fields.analyze.checked,
                  }),
                });
                status.className = "form-status success";
                status.textContent = "快照任务已创建。";
                onJobCreated(job);
                resetIdentityFields(fields);
                submit.disabled = false;
              } else if (parsed && typeof parsed === "object") {
                const imported = await api("/manifests/import", {
                  method: "POST",
                  body: JSON.stringify(parsed),
                });
                if (fields.analyze.checked) {
                  await api(`/projects/${encodeURIComponent(imported.project_id)}/analysis?compact=true`, {
                    method: "POST",
                    body: JSON.stringify({ review: null }),
                  });
                }
                status.className = "form-status success";
                status.textContent = "Manifest 已导入；正在打开项目。";
                window.location.assign(`/projects/${encodeURIComponent(imported.project_id)}`);
              } else {
                throw new Error("JSON 必须是 Suno 快照数组或 ProjectManifest 对象");
              }
            } catch (error) {
              status.className = "form-status error";
              status.textContent = error.message;
              submit.disabled = false;
            }
          },
        },
      }, [
        create("div", { className: "intake-lead" }, [
          create("div", {}, [
            create("h3", { text: "离线快照或完整 Manifest" }),
            create("p", { text: "用于可复现导入。数组按 Suno 快照处理；对象按 ProjectManifest 处理，本地路径仍必须位于已配置的可信目录。" }),
          ]),
          statusChip("Advanced", "manual"),
        ]),
        create("div", { className: "form-grid" }, [
          intakeField("项目 ID（快照数组必填）", fields.projectId),
          intakeField("项目名称（快照数组必填）", fields.title),
          intakeField("JSON", payload, "请求体上限为 8 MB。", "span-2"),
        ]),
        advancedFields(fields),
        create("footer", { className: "form-footer" }, [status, submit]),
      ]);
      return form;
    }

    const modeDefinitions = [
      ["suno", "Suno 链接"],
      ["upload", "本地音频"],
      ["advanced", "高级 JSON"],
    ];
    const renderers = {
      suno: renderSuno,
      upload: renderUpload,
      advanced: renderAdvanced,
    };
    let modes = [];

    function selectMode(value, { focus = false } = {}) {
      source = value;
      const activeIndex = modeDefinitions.findIndex(([key]) => key === value);
      modes.forEach((item, index) => {
        const active = index === activeIndex;
        item.classList.toggle("active", active);
        item.setAttribute("aria-selected", active ? "true" : "false");
        item.tabIndex = active ? 0 : -1;
      });
      if (!modePanels.has(value)) modePanels.set(value, renderers[value]());
      panel.setAttribute("aria-labelledby", `intake-tab-${value}`);
      panel.replaceChildren(modePanels.get(value));
      if (focus) modes[activeIndex].focus();
    }

    modes = modeDefinitions.map(([value, label]) => button(label, {
      icon: {suno:"link",upload:"blind",advanced:"code"}[value],
      variant: value === source ? "active" : "",
      onClick: () => selectMode(value),
    }));
    modes.forEach((item, index) => {
      const value = modeDefinitions[index][0];
      item.id = `intake-tab-${value}`;
      item.setAttribute("role", "tab");
      item.setAttribute("aria-controls", panel.id);
      item.setAttribute("aria-selected", index === 0 ? "true" : "false");
      item.tabIndex = index === 0 ? 0 : -1;
      item.addEventListener("keydown", (event) => {
        const current = modes.indexOf(event.currentTarget);
        let next = current;
        if (event.key === "ArrowRight") next = (current + 1) % modes.length;
        else if (event.key === "ArrowLeft") next = (current - 1 + modes.length) % modes.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = modes.length - 1;
        else return;
        event.preventDefault();
        selectMode(modeDefinitions[next][0], { focus: true });
      });
    });
    modeRoot.append(...modes);
    root.append(modeRoot, panel);
    selectMode("suno");
    return root;
  }

  function intakeJobCard(job, onChanged) {
    const statusLabels = {
      queued: "等待中",
      running: "处理中",
      succeeded: "已完成",
      failed: "失败",
      canceled: "已取消",
    };
    const actions = [];
    if (job.status === "queued" || job.status === "running") {
      actions.push(button("取消", {
        onClick: async () => {
          try {
            await api(`/intake-jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST" });
            onChanged();
          } catch (error) {
            toast(error.message, "error");
          }
        },
      }));
    } else if (job.status === "failed" || job.status === "canceled") {
      let discardPartialProject = false;
      const cleanup = button("清理", {
        onClick: async () => {
          try {
            const query = discardPartialProject
              ? "?discard_partial_project=true"
              : "";
            await api(`/intake-jobs/${encodeURIComponent(job.id)}${query}`, {
              method: "DELETE",
            });
            onChanged();
          } catch (error) {
            if (
              !discardPartialProject &&
              error.status === 409 &&
              error.message.includes("discard_partial_project=true")
            ) {
              discardPartialProject = true;
              cleanup.textContent = "确认放弃项目";
              toast("项目已导入但分析未完成；再次点击会删除这个不完整项目。", "error");
              return;
            }
            toast(error.message, "error");
          }
        },
      });
      actions.push(
        button("重试", {
          variant: "primary",
          onClick: async () => {
            try {
              await api(`/intake-jobs/${encodeURIComponent(job.id)}/retry`, { method: "POST" });
              onChanged();
            } catch (error) {
              toast(error.message, "error");
            }
          },
        }),
        cleanup
      );
    } else if (job.project_url || job.result?.project_url) {
      actions.push(button("打开项目", { href: job.project_url || job.result.project_url, variant: "primary", trailingIcon: "arrow" }));
    }
    return create("article", { className: `intake-job ${job.status}` }, [
      create("div", { className: "intake-job-main" }, [
        create("div", { className: "intake-job-title" }, [
          create("strong", { text: job.title }),
          statusChip(statusLabels[job.status] || job.status, job.status === "succeeded" ? "recorded" : job.status === "failed" ? "unknown" : "manual"),
        ]),
        create("small", { text: `${job.kind === "suno" ? "Suno 链接" : `${job.file_count ?? job.source.filenames.length} 个上传文件`} · ${job.step}` }),
        create("div", { className: "job-progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": job.progress }, [
          create("span", { style: `width:${job.progress}%` }),
        ]),
        job.error ? create("p", { className: "job-error", text: job.error }) : null,
      ]),
      create("div", { className: "intake-job-actions" }, actions),
    ]);
  }

  async function bootProjectList() {
    renderNavigation({ active: "projects" });
    const [projects, initialJobs] = await Promise.all([
      api("/projects"),
      api("/intake-jobs?compact=true"),
    ]);
    const page = create("div", { className: "page library-page" });
    const projectBody = create("div");
    const jobBody = create("div", { className: "intake-jobs" });
    const guardrails = create("div", { className: "intake-guardrails" }, [
      create("p", { text: "只读公开链接，不登录或操作你的 Suno 账户。" }),
      create("p", { text: "原始音频保存在私有服务上。确认 Astra 听评前，录音不会发往 OpenAI。" }),
      create("p", { text: "作曲方案由你带回 Suno。本工具不生成歌曲，不消耗 Suno credits。" }),
    ]);
    let jobs = initialJobs;
    let cancelRefresh, sequence = 0;
    const projectSection = section("已有项目", `${projects.length} 个项目`, projectBody);

    function scheduleRefresh(delay) {
      cancelRefresh?.();
      cancelRefresh = deferRefresh(refreshJobs, delay);
    }

    function renderProjects(items) {
      const count = projectSection.querySelector(".section-title small");
      if (count) count.textContent = `${items.length} 个项目`;
      if (!items.length) {
        projectBody.replaceChildren(
          emptyState(
            "还没有已完成项目",
            "可直接在上方从 Suno 链接或本地音频创建第一个分析项目。"
          )
        );
        return;
      }
      projectBody.replaceChildren(
        create(
          "div",
          { className: "project-list" },
          items.map((project) =>
            create("a", {
              className: "project-row",
              href: `/projects/${encodeURIComponent(project.id)}`,
            }, [
              create("i", { className: "album-spine", "aria-hidden": "true", html: ICONS.overview }),
              create("div", {}, [
                create("strong", { text: project.title }),
                create("small", { text: project.id }),
              ]),
              create("span", { html: ICONS.arrow, "aria-hidden": "true" }),
            ])
          )
        )
      );
    }

    async function refreshJobs() {
      cancelRefresh?.();
      const ticket = ++sequence;
      const previous = new Map(jobs.map((job) => [job.id, job.status]));
      try {
        const fresh = await api("/intake-jobs?compact=true");
        if (ticket !== sequence) return;
        if (JSON.stringify(jobs) === JSON.stringify(fresh)) {
          if (jobs.some((job) => job.status === "queued" || job.status === "running"))
            scheduleRefresh(900);
          return;
        }
        jobs = fresh;
        renderJobs();
        const newlySucceeded = jobs.some(
          (job) => job.status === "succeeded" && previous.get(job.id) !== "succeeded"
        );
        if (newlySucceeded) {
          renderProjects(await api("/projects"));
        }
      } catch (error) {
        if (ticket !== sequence) return;
        toast(error.message, "error");
        if (jobs.some((job) => job.status === "queued" || job.status === "running")) {
          scheduleRefresh(3000);
        }
      }
    }

    function renderJobs() {
      jobBody.replaceChildren(
        ...(jobs.length
          ? jobs.map((job) => intakeJobCard(job, refreshJobs))
          : [
              create("p", {
                className: "intake-jobs-empty",
                text: "还没有导入任务。上传或读取 Suno 候选后，进度会显示在这里。",
              }),
            ])
      );
      if (jobs.some((job) => job.status === "queued" || job.status === "running")) {
        scheduleRefresh(900);
      } else cancelRefresh?.();
    }

    const composer = buildIntakeComposer((job) => {
      ++sequence;
      jobs = [job, ...jobs.filter((item) => item.id !== job.id)];
      renderJobs();
      jobBody.scrollIntoView({ behavior: "smooth", block: "center" });
      scheduleRefresh(300);
    });
    window.addEventListener("pagehide", () => cancelRefresh?.());
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) scheduleRefresh(0);
    });
    page.append(
      pageHeader({
        kicker: "SONG EVALUATOR",
        overture: true,
        title: "听见每一版的不同",
        subtitle: ["对照录音、挑选版本，把修改建议带回 Suno。"],
        actions: [
          button("查看已有项目", {
            trailingIcon:"arrow",
            onClick: () => projectBody.scrollIntoView({ behavior: "smooth" }),
          }),
        ],
      })
    );
    page.append(
      create("div", { className: "intake-dashboard" }, [
        create("div", { className: "intake-primary-column" }, [
          section("新建分析项目", "", composer, "本地分析  /  可选 Astra 听评"),
          section("导入与分析任务", "可恢复、取消或重试", jobBody),
        ]),
        create("aside", { className: "intake-side-column", "aria-label": "项目与安全边界" }, [
          projectSection,
          section("录音与隐私", "", guardrails),
        ]),
      ])
    );
    renderProjects(projects);
    renderJobs();
    main.replaceChildren(page);
    setBusy(false);
  }

  function buildEvidenceState(context) {
    const report = context.latest_report;
    const candidates = context.candidates;
    const allDurations = candidates.length > 0 && candidates.every((item) => item.measured_duration_s);
    const validBlind = Boolean(context.latest_listening?.valid);
    const named = Boolean(context.latest_review);
    const policy = Boolean(context.policy);
    const finalChoice = Boolean(context.latest_release_decision);
    const lyrics = context.lyric_analyses.length > 0;
    const hotspots = report
      ? (report.comparisons || []).reduce(
          (count, item) => count + (item.hotspots?.length || 0),
          0
        )
      : null;
    const lineageKnown = context.lineage.known_edges > 0;
    const sourceKnown = context.source_assessments.some(
      (item) => item.relationship !== "unknown"
    );
    const references = context.references.length > 0;
    const entries = [
      ["候选时长", allDurations ? "已测量" : "未采集", allDurations ? "measured" : "unknown"],
      ["技术分析", report ? "已测量" : "未采集", report ? "measured" : "unknown"],
      ["盲听轮次", validBlind ? "已记录" : context.latest_listening?.failures?.length ? "待复听" : context.latest_listening ? "进行中" : "未开始", validBlind ? "recorded" : "manual"],
      ["具名复核", named ? "已记录" : "需要人工", named ? "recorded" : "manual"],
      ["决策规则", policy ? "已确认" : "需要人工", policy ? "recorded" : "manual"],
      ["最终人工选择", finalChoice ? "已记录" : "需要人工", finalChoice ? "recorded" : "manual"],
      ["歌词定位", lyrics ? "已记录" : "未采集", lyrics ? "recorded" : "unknown"],
      ["差异定位", hotspots === null ? "未采集" : `${hotspots} 处`, hotspots === null ? "unknown" : "measured"],
      ["谱系关系", lineageKnown ? "已记录" : "来源未知", lineageKnown ? "recorded" : "unknown"],
      ["参考段", references ? "已记录" : sourceKnown ? "不适用" : "未采集", references || sourceKnown ? "recorded" : "unknown"],
    ];
    return entries;
  }

  function recommendationSection(context) {
    const report = context.latest_report;
    if (!report) {
      return section(
        "建议",
        "等待分析证据",
        emptyState(
          "尚未运行分析",
          "先分析录音，再按项目中约定的优先顺序比较各版。",
          button("运行初次分析", {
            variant: "primary",
            onClick: async () => {
              try {
                setBusy(true);
                await api(`/projects/${encodeURIComponent(context.project.id)}/analysis?compact=true`, {
                  method: "POST",
                  body: JSON.stringify({ review: null }),
                });
                window.location.reload();
              } catch (error) {
                toast(error.message, "error");
                setBusy(false);
              }
            },
          })
        )
      );
    }
    const recommendation = report.recommendation;
    const recommended = findCandidate(context, recommendation.recommended_artifact_id);
    const alternate = findCandidate(context, recommendation.alternate_artifact_id);
    const rationale = recommendation.rationale || [];
    const gaps = recommendation.evidence_gaps || [];
    const recordedChoiceId =
      context.latest_release_decision?.recommendation?.user_final_choice || null;
    const recordedChoice = findCandidate(context, recordedChoiceId);
    const primary = create("div", { className: "recommendation-primary" }, [
      create("p", {
        className: "eyeline",
        text:
          recommendation.status === "recommended"
            ? "建议发布"
            : "当前结论",
      }),
      create("h2", { className: "recommendation-name" }, [
        create("span", {
          text: recommended ? recommended.title : STATUS_LABELS[recommendation.status] || "暂不推荐",
        }),
        recommended
          ? create("small", {
              text: `${recommended.artifact_id} · ${formatDuration(
                recommended.measured_duration_s || recommended.platform_duration_s
              )}`,
            })
          : null,
        statusChip(
          recommendation.confidence
            ? `置信度 ${CONFIDENCE_LABELS[recommendation.confidence] || recommendation.confidence}`
            : "证据不足",
          recommendation.status === "recommended" ? "recorded" : "manual"
        ),
      ]),
      create(
        "ul",
        { className: "evidence-list" },
        rationale.length || gaps.length
          ? [
              ...rationale
                .slice(0, 4)
                .map((item) =>
                  create("li", { text: localizeEvidence(item, context) })
                ),
              ...gaps.slice(0, 3).map((item) =>
                create("li", {
                  className: "warning",
                  text: `证据缺口：${localizeEvidence(item, context)}`,
                })
              ),
            ]
          : [
              create("li", {
                className: "warning",
                text: "没有足够证据形成具体建议。",
              }),
            ]
      ),
    ]);
    const alternatePanel = create("div", { className: "recommendation-alternate" }, [
      create("p", { className: "eyeline", text: "备选与不确定性" }),
      alternate
        ? create("div", { className: "alternate-row" }, [
            create("span", { className: "rank", text: "02" }),
            create("div", {}, [
              create("strong", {
                text: `${alternate.title} · ${formatDuration(
                  alternate.measured_duration_s || alternate.platform_duration_s
                )}`,
              }),
              create("p", {
                text:
                  recommendation.alternate_costs?.map((item) => localizeEvidence(item, context)).join(" · ") ||
                  "按项目设定的优先顺序保留为备选。",
              }),
            ]),
          ])
        : create("p", {
            className: "table-note",
            text: "目前还没有足够依据选出备选版本。",
          }),
      create("p", {
        className: "table-note",
        text: "按你确认的优先顺序逐项比较，各项不合并为总分。",
      }),
    ]);
    if (recordedChoice) {
      alternatePanel.append(
        create("div", { className: "decision-record" }, [
          create("strong", { text: `最终人工选择：${recordedChoice.title}` }),
          create("p", {
            className: "table-note",
            text:
              context.latest_release_decision.recommendation.user_override_reason ||
              "未填写补充理由。该记录不改写上方的策略建议。",
          }),
        ])
      );
    } else {
      const choice = create(
        "select",
        { className: "select", "aria-label": "最终人工发布选择" },
        context.candidates.map((candidate) =>
          create("option", {
            value: candidate.artifact_id,
            text: `${candidate.title} · ${formatDuration(
              candidate.measured_duration_s || candidate.platform_duration_s
            )}`,
          })
        )
      );
      if (recommended) choice.value = recommended.artifact_id;
      const reason = create("input", {
        className: "input",
        type: "text",
        maxlength: "1000",
        placeholder: "可选：说明为什么最终采用这个版本",
      });
      let decisionPending = false;
      const recordDecision = async () => {
        if (decisionPending) return;
        decisionPending = true;
        try {
          setBusy(true);
          await api(
            `/projects/${encodeURIComponent(context.project.id)}/release-decisions`,
            {
              method: "POST",
              body: JSON.stringify({
                artifact_id: choice.value,
                reason: reason.value.trim() || null,
                run_id: report.run.id,
                confirm: true,
              }),
            }
          );
          toast("最终人工选择已独立记录；策略建议保持不变。");
          window.location.reload();
        } catch (error) {
          decisionPending = false;
          toast(error.message, "error");
          setBusy(false);
        }
      };
      alternatePanel.append(
        create("div", { className: "decision-record" }, [
          create("strong", { text: "记录最终人工选择" }),
          create("p", {
            className: "table-note",
            text: "人工选择单独保存，不会倒写或伪装成策略建议。",
          }),
          choice,
          reason,
          button("确认记录", {
            variant: "quiet",
            onClick: recordDecision,
          }),
        ])
      );
    }
    return create("section", { className: "section" }, [
      create("header", { className: "section-head" }, [
        create("h2", { className: "section-title" }, [
          create("span", { text: "发布规则建议" }),
          create("small", { text: "独立于 Astra 意见，依据人工复核与本地证据" }),
        ]),
        create("span", {
          className: "section-meta",
          text: recommendation.status === "recommended" ? "已按优先顺序选出" : "证据不足或仍然并列",
        }),
      ]),
      create("div", { className: "recommendation-grid" }, [primary, alternatePanel]),
    ]);
  }

  function evidenceSection(context) {
    const entries = buildEvidenceState(context);
    const complete = entries.filter(([, , kind]) => ["measured", "recorded"].includes(kind)).length;
    const manual = entries.filter(([, , kind]) => kind === "manual").length;
    const unknown = entries.length - complete - manual;
    const strip = create(
      "div",
      {
        className: "status-strip",
        "aria-hidden": "true",
        style: `grid-template-columns:repeat(${entries.length},minmax(0,1fr))`,
      },
      entries.map(([, , kind]) =>
        create("span", {
          className: ["measured", "recorded"].includes(kind)
            ? "complete"
            : kind === "manual"
              ? "manual"
              : "",
        })
      )
    );
    const grid = create(
      "div",
      { className: "evidence-grid" },
      entries.map(([label, state, kind]) =>
        create("div", { className: "evidence-cell" }, [
          create("span", { text: label }),
          statusChip(state, kind),
        ])
      )
    );
    return create("section", { className: "section" }, [
      create("header", { className: "section-head" }, [
        create("h2", { className: "section-title" }, [
          create("span", { text: "证据完整度" }),
          create("small", { text: "Evidence completeness" }),
        ]),
        create("div", {
          className: "section-meta",
          text: `${complete} 项已获取 · ${manual} 项待人工 · ${unknown} 项未采集`,
        }),
      ]),
      strip,
      grid,
    ]);
  }

  // 试听按钮与波形共用一个音频元素，谱面、键盘和试听进度始终来自同一个时钟。
  function recordingStrip(audio, candidate, { select, onPlay, ending = false } = {}) {
    const length = () => Number.isFinite(audio.duration) ? audio.duration :
      (candidate.measured_duration_s || candidate.platform_duration_s || 0);
    const toggle = button("", { icon: "play", variant: "record-play" });
    const clock = create("time", { className: "strip-time" });
    const canvas = create("canvas", { className: "strip-wave", role: "img", "aria-label": "加载波形" });
    const seek = create("input", {
      type: "range", step: 0.05, min: 0, max: length() || 1, value: 0,
      "aria-label": "定位 " + candidate.title, disabled: !length(),
    });
    const wave = create("div", { className: "strip-rail" }, [canvas, seek]);
    const play = () => audio.play().catch(error => {
      if (error.name !== "AbortError") toast("音频暂时无法播放，请检查本地录音。", "error");
    });
    function update() {
      const duration = length(), t = Math.min(duration, audio.currentTime);
      clock.textContent = t > 0 ? formatDuration(t) + " / " + formatDuration(duration) : formatDuration(duration);
      seek.max = duration || 1;
      seek.disabled = !duration;
      seek.value = t;
      seek.setAttribute("aria-valuetext", formatTime(t) + " / " + formatTime(duration));
      wave.classList.toggle("has-played", t > 0);
      wave.style.setProperty("--position", (duration ? (t / duration) * 100 : 0) + "%");
    }
    function state() {
      const playing = !audio.paused && !audio.ended;
      toggle.innerHTML = playing ? ICONS.pause : ICONS.play;
      toggle.setAttribute("aria-label", (playing ? "暂停 " : "播放 ") + candidate.title);
      toggle.title = playing ? "暂停" : "播放录音";
      toggle.classList.toggle("is-playing", playing);
      toggle.setAttribute("aria-busy", String(playing && audio.readyState < 3));
      update();
    }
    toggle.addEventListener("click", () => {
      if (!audio.paused) return audio.pause();
      select?.(true);
      if (audio.ended) audio.currentTime = 0;
      play();
    });
    seek.addEventListener("input", () => {
      const value = Number(seek.value);
      select?.();
      audio.currentTime = value;
      // preload=none 时浏览器只记下起点，尚不会触发 seeking 或 timeupdate。
      audio.dispatchEvent(new Event("scoreseek"));
      update();
    });
    // 拖动或点击进度不自动播放。激活其他候选时暂停原来的音源。
    audio.addEventListener("play", () => {
      main.querySelectorAll("audio").forEach(other => {
        if (other !== audio && !other.paused) other.pause();
      });
      onPlay?.();
    });
    for (const event of ["play", "playing", "waiting", "pause", "ended", "loadedmetadata", "error"]) {
      audio.addEventListener(event, state);
    }
    for (const event of ["timeupdate", "seeked", "seeking"]) audio.addEventListener(event, update);
    const tail = ending && length() ? button("听结尾", {
      variant: "quiet listen-ending",
      title: "从最后 10 秒开始播放",
      onClick: () => {
        audio.currentTime = Math.max(0, length() - 10);
        play();
      },
    }) : null;
    const host = create("div", { className: "record-strip" }, [toggle, wave, clock, tail, audio]);
    audio.hidden = true;
    prep.intent(host, () => prep.prime(audio));
    state();
    drawWaveformWhenVisible(canvas, candidate.audio_url, { color: "#537d6a", dense: true });
    return host;
  }

  function candidateSection(context) {
    if (!context.candidates.length) {
      return { root: section("候选录音", "", emptyState("没有候选", "当前项目没有可分析的发布候选。")) };
    }
    const library = partLibrary(context);
    const recommendation = context.latest_report?.recommendation;
    const list = create("div", { className: "candidate-table" });
    const score = create("div");
    const comparison = create("div", { className: "compare-phrase", hidden: true });
    const panel = create("div", { className: "audition-score" }, [comparison, score]);
    let excerpt = null;
    const sync = create("input", { type: "checkbox" });
    const syncLabel = create("label", { className: "sync-position", title: "按时长比例跳转，段落可能不同" }, [
      sync, "切换时跟随进度",
    ]);
    const heading = create("div", { className: "audition-head" }, [
      create("h2", { text: "候选试听" }),
      context.candidates.length > 1 ? syncLabel : null,
    ]);
    let selected = null;
    const rows = context.candidates.map((candidate, index) => {
      const id = candidate.artifact_id;
      const number = String(index + 1).padStart(2, "0");
      const name = candidate.title || id;
      const duration = candidate.measured_duration_s || candidate.platform_duration_s || 0;
      const audio = create("audio", { preload: "none", src: candidate.audio_url });
      const facts = [operationLabel(candidate.operation)];
      if (candidate.parent_state === "unknown") facts.push("来源待确认");
      if (id === recommendation?.recommended_artifact_id) facts.push("发布建议首选");
      else if (id === recommendation?.alternate_artifact_id) facts.push("备选");
      else if (!candidate.assessment) facts.push("待评估");
      const pick = create("button", { type: "button", className: "record-title",
        "aria-pressed": "false", title: name + " · " + id }, [
        create("i", { text: number, "aria-hidden": "true" }),
        create("strong", { text: name }),
        create("small", { text: facts.join(" · ") }),
      ]);
      const row = create("div", { className: "record-row" });
      const item = { audio, pick, row, duration, select, id, number, name };
      window.Notation.limitPlayback(audio, () => selected === item ? excerpt?.end_s : null);
      function select(follow = false, fragment = null) {
        if (selected === item && excerpt === fragment) return;
        const previousAudio = selected?.audio;
        const resume = follow && sync.checked && selected?.duration && duration;
        const playing = resume && !previousAudio.paused;
        const fraction = resume ? previousAudio.currentTime / selected.duration : 0;
        if (selected) {
          selected.pick.setAttribute("aria-pressed", "false");
          selected.row.classList.remove("selected");
          previousAudio.pause();
        }
        selected = item;
        excerpt = fragment;
        comparison.hidden = !fragment;
        row.classList.add("selected");
        pick.setAttribute("aria-pressed", "true");
        if (resume) audio.currentTime = Math.min(0.999, fraction) * duration;
        if (duration && candidate.audio_url) {
          score.replaceChildren(listeningScore(library, audio, candidate.audio_url, {
            artifact_id: id, start_s: 0, end_s: duration, section: name, ...fragment,
          }, fragment ? "播放片段" : "播放全曲"));
        } else {
          score.replaceChildren(emptyState("暂时没有随听谱", "录音时长或文件不可用。"));
        }
        if (playing && !fragment) audio.play().catch(error => {
          if (error.name !== "AbortError") toast("无法继续播放这版录音。", "error");
        });
      }
      pick.addEventListener("click", () => select(true));
      row.append(pick, recordingStrip(audio, candidate, {
        select,
        onPlay: () => { if (selected !== item) select(); },
      }));
      list.append(row);
      return item;
    });
    function auditionPair(spans, startIndex, label) {
      const sides = spans.map(({id, start_s, end_s}) => {
        const item = rows.find(r => r.id === id);
        if (!item || !item.duration || !Number.isFinite(start_s) || start_s < 0 ||
            !Number.isFinite(end_s) || end_s <= start_s || start_s >= item.duration) return null;
        return { item, span: { start_s, end_s: Math.min(end_s, item.duration), section: item.name } };
      });
      if (sides.some(side => !side)) return toast("对应录音或时间范围不可用。", "error");
      function listen(i) {
        const { item, span } = sides[i];
        item.select(false, span);
        controls.forEach((b, k) => b.setAttribute("aria-pressed", String(k === i)));
        item.audio.currentTime = span.start_s;
        item.audio.play().catch(error => {
          if (error.name !== "AbortError") toast("无法播放这段录音。", "error");
        });
      }
      const controls = sides.map(({item, span}, i) =>
        button("听 " + item.number + " · " + formatTime(span.start_s), {
          icon: "play", variant: "quiet", title: item.name, onClick: () => listen(i),
        })
      );
      comparison.replaceChildren(create("strong", { text: label }), ...controls,
        button("返回全曲", { variant: "quiet", onClick: () => {
          selected.select();
          selected.pick.focus({ preventScroll: true });
        } }));
      listen(startIndex);
      controls[startIndex].focus({ preventScroll: true });
      panel.scrollIntoView({ block: "center" });
    }

    rows[0].select();
    // 先准备当前版本，再分散相邻两版的请求。长列表只在明确指向该行时补读。
    rows.slice(0, 3).forEach(({ audio }, index) =>
      prep.soon(audio, () => prep.prime(audio), 60 + index * 300)
    );
    const root = create("section", { className: "audition", "aria-label": "候选试听" }, [
      create("div", { className: "audition-library" }, [
        heading, list,
        create("p", { className: "audition-help", text: "点曲名换谱，拖动波形定位。跟随进度按时长比例跳转，歌词可能错开。" }),
      ]),
      panel,
    ]);
    return { root, auditionPair };
  }

  function hotspotSection(context, auditionPair) {
    const comparisons = context.latest_report?.comparisons || [];
    // 先展示每对录音最值得听的一处，避免长列表里前两个版本占满首屏。
    const hotspots = comparisons.flatMap((comparison) =>
      (comparison.hotspots || []).map((hotspot, order) => ({ comparison, hotspot, order }))
    ).sort((a,b) => a.order - b.order);
    if (!hotspots.length) return section(
      "听听差异", "",
      emptyState("还没有可对照的片段", "至少需要两个候选版本，并完成音频分析。")
    );
    const body = create("div", { className: "requirements highlights" });
    let count = 0;
    const more = button("显示更多片段", { variant: "quiet", onClick: appendRows });
    function appendRows() {
      more.remove();
      for (const { comparison, hotspot } of hotspots.slice(count, count + 6)) {
        const a = findCandidate(context, comparison.artifact_a_id);
        const b = findCandidate(context, comparison.artifact_b_id);
        const spans = [
          { id: a?.artifact_id, start_s: hotspot.a_start_s, end_s: hotspot.a_end_s },
          { id: b?.artifact_id, start_s: hotspot.b_start_s, end_s: hotspot.b_end_s },
        ];
        const kind = {
          pitch_harmony: "旋律与和声",
          rhythm_onset: "节奏与起音",
          energy_structure: "力度与结构",
        }[hotspot.feature_family] || hotspot.feature_family;
        count++;
        const controls = [a,b].map((candidate, i) => {
          const span = spans[i];
          const n = String(context.candidates.indexOf(candidate) + 1).padStart(2, "0");
          const disabled = !candidate?.audio_url || !auditionPair;
          return button((disabled ? "录音不可用" : "听 " + n) + " · " +
            formatTime(span.start_s) + "–" + formatTime(span.end_s), {
              icon: "play", variant: "quiet", title: candidate?.title, disabled,
              onClick: () => auditionPair(spans, i, kind),
            });
        });
        body.append(create("div", { className: "highlight-row" }, [
          create("div", {}, [
            create("strong", {text: kind}),
            create("p", {
              title: localizeEvidence(hotspot.evidence, context),
              text: [a?.title || "版本 A", b?.title || "版本 B"].join("  /  "),
            }),
          ]),
          create("div", {className:"highlight-actions"}, controls),
        ]));
      }
      if (count < hotspots.length) body.append(more);
    }
    appendRows();
    return section("听听差异", "按全曲进度匹配，点击时间对照原声", body, hotspots.length + " 处");
  }

  function axisSection(context) {
    const assessments = context.candidates
      .map((candidate) => candidate.assessment)
      .filter(Boolean);
    const body = create(
      "div",
      { className: "axis-list" },
      Object.entries(AXIS_LABELS).map(([axis, [label, english]]) => {
        const evaluations =
          axis === "compliance"
            ? assessments
                .map(
                  (assessment) =>
                    assessment.compliance_vs_target ||
                    assessment.compliance_as_generated ||
                    (assessment.evaluations || []).find(
                      (evaluation) => evaluation.axis === axis
                    )
                )
                .filter(Boolean)
            : assessments
                .flatMap((assessment) => assessment.evaluations || [])
                .filter((evaluation) => evaluation.axis === axis);
        const passCount = evaluations.filter(
          (evaluation) => evaluation.status === "pass"
        ).length;
        const failCount = evaluations.filter(
          (evaluation) => evaluation.status === "fail"
        ).length;
        const evidenceCount = evaluations.reduce(
          (count, evaluation) => count + (evaluation.observation_count ?? evaluation.observations?.length ?? 0),
          0
        );
        const status = !evaluations.length
          ? "未采集"
          : failCount
            ? `${failCount} 条未通过`
            : passCount === evaluations.length
              ? `${passCount} 条已评估`
              : `${evaluations.length - passCount} 条待确认`;
        const ignored = evaluations.some(
          (evaluation) => evaluation.ignored_for_ordering
        );
        return create("div", { className: "axis" }, [
          create("span", { className: "axis-label", text: english }),
          create("strong", { text: `${label} · ${status}` }),
          create("p", {
            text: evaluations.length
              ? `${evidenceCount} 条独立观察；${
                  ignored ? "本轴只作描述，不参与排序。" : "不与其它轴相加。"
                }`
              : "当前没有可归属到此轴的评估证据。",
          }),
        ]);
      })
    );
    return section("四个独立轴", "", body, "各轴不合并、不加权");
  }

  function overviewView(context, navigate) {
    const report = context.latest_report;
    let blindRequestPending = false;
    const canCreateBlind = Boolean(
      report?.comparisons?.some((comparison) => comparison.hotspots?.length)
    );
    const subtitle = [
      `${context.candidates.length} 个版本`,
      report ? "已完成本地分析" : "尚未运行分析",
      context.lineage.unknown_parent_count
        ? `${context.lineage.unknown_parent_count} 个父级来源未知`
        : "已记录版本来源",
    ];
    const actions = [];
    if (report) {
      actions.push(
        button("导出证据包", {
          href: `/projects/${encodeURIComponent(context.project.id)}/evidence.json`,
          icon: "download",
        })
      );
    }
    const createBlindRound = async () => {
      if (!report || !canCreateBlind || blindRequestPending) return;
      try {
        blindRequestPending = true;
        setBusy(true);
        const payload = await api(
          `/projects/${encodeURIComponent(context.project.id)}/blind-sessions`,
          {
            method: "POST",
            body: JSON.stringify({
              run_id: report.run.id,
              max_hotspots_per_pair: 1,
            }),
          }
        );
        window.location.href = payload.review_url;
      } catch (error) {
        blindRequestPending = false;
        toast(error.message, "error");
        setBusy(false);
      }
    };
    if (context.latest_listening?.valid && canCreateBlind) {
      actions.push(
        button("新建盲听轮次", {
          variant: "quiet",
          onClick: createBlindRound,
        })
      );
    }
    actions.push(
      button(
        context.latest_listening?.valid
          ? "进入具名复核"
          : context.latest_listening
            ? "继续盲听"
            : canCreateBlind
              ? "进入盲听"
              : "暂无可比盲听片段",
        {
          variant: "primary",
          trailingIcon: "arrow",
          disabled: !context.latest_listening && !canCreateBlind,
          title:
            !context.latest_listening && !canCreateBlind
              ? "至少需要两个有可比片段的版本"
              : undefined,
          onClick: async () => {
            if (context.latest_listening?.valid) {
              await navigate("named");
              return;
            }
            if (context.latest_listening) {
              window.location.href = context.latest_listening.review_url;
              return;
            }
            if (!report) {
              toast("请先运行分析，找出适合盲听的片段。", "error");
              return;
            }
            await createBlindRound();
          },
        }
      )
    );
    const audition = candidateSection(context);
    const page = create("div", { className: "page" }, [
      pageHeader({
        kicker: "PROJECT OVERVIEW",
        title: context.project.title,
        subtitle,
        actions,
      }),
      audition.root,
      report ? astra.banner(context, navigate) : null,
      canCreateBlind ? hotspotSection(context, audition.auditionPair) : null,
      recommendationSection(context),
      evidenceSection(context),
      create("div", { className: "two-column" }, [
        axisSection(context),
        create("div", {}, [
          create("div", { className: "warning-panel", style: "margin-top:18px" }, [
            create("h2", { text: "不确定性 · 暂不推荐的部分" }),
            create(
              "ul",
              { className: "plain-list" },
              [
                context.lineage.unknown_parent_count
                  ? `${context.lineage.unknown_parent_count} 个 Crop / 编辑父级来源未知，谱系不做推断。`
                  : null,
                ...(report?.recommendation?.evidence_gaps || [])
                  .slice(0, 4)
                  .map((item) => localizeEvidence(item, context)),
                "温暖度、Hook、人声身份、编曲发展、歌词表达和结尾完成度由人听辨，不由测量替代。",
              ]
                .filter(Boolean)
                .map((item) => create("li", { text: item }))
            ),
            button("前往具名复核", {
              variant: "warning",
              onClick: () => navigate("named"),
            }),
          ]),
        ]),
      ]),
    ]);
    return page;
  }

  function latestReviewByArtifact(context) {
    const reviews = context.latest_review?.review_packet?.artifact_reviews || [];
    return new Map(reviews.map((item) => [item.artifact_id, item]));
  }

  function audioWasAuditioned(audio, select, helper) {
    const playedIntervals = [];
    let previousTime = null;
    let previousWallTime = null;
    const mergeInterval = (start, end) => {
      if (end <= start) return;
      playedIntervals.push([start, end]);
      playedIntervals.sort((a, b) => a[0] - b[0]);
      for (let index = playedIntervals.length - 1; index > 0; index -= 1) {
        const current = playedIntervals[index];
        const prior = playedIntervals[index - 1];
        if (current[0] <= prior[1] + 0.15) {
          prior[1] = Math.max(prior[1], current[1]);
          playedIntervals.splice(index, 1);
        }
      }
    };
    const update = (forcePlaying = false) => {
      if (!Number.isFinite(audio.duration)) return;
      const now = performance.now();
      const zoneStart = Math.max(0, audio.duration - 10);
      const currentTime = Math.min(audio.duration, audio.currentTime);
      const wallDelta =
        previousWallTime === null ? 0 : (now - previousWallTime) / 1000;
      if (
        previousTime !== null &&
        (forcePlaying || !audio.paused) &&
        currentTime >= previousTime &&
        currentTime - previousTime <= wallDelta + 0.75
      ) {
        mergeInterval(
          Math.max(zoneStart, previousTime),
          Math.min(audio.duration, currentTime)
        );
      }
      previousTime = currentTime;
      previousWallTime = now;
      const auditioned = playedIntervals.reduce(
        (total, [start, end]) => total + Math.max(0, end - start),
        0
      );
      const required = audio.duration - zoneStart;
      if (auditioned >= Math.max(0, required - 0.4)) {
        select.disabled = false;
        helper.textContent = "已真实播放完整结尾区域，可以记录人工判断。";
        helper.dataset.auditioned = "true";
      } else {
        helper.textContent = `结尾已真实试听 ${auditioned.toFixed(
          1
        )} / ${required.toFixed(1)} 秒；拖动进度条不会解锁。`;
      }
    };
    audio.addEventListener("play", () => {
      previousTime = audio.currentTime;
      previousWallTime = performance.now();
    });
    audio.addEventListener("seeking", () => {
      previousTime = null;
      previousWallTime = null;
    });
    audio.addEventListener("seeked", () => {
      previousTime = audio.currentTime;
      previousWallTime = performance.now();
      update();
    });
    audio.addEventListener("timeupdate", () => update());
    audio.addEventListener("ended", () => {
      update(true);
      previousTime = null;
      previousWallTime = null;
    });
  }

  function partLibrary({ project, astra }) {
    return window.createPartLibrary(project.id, () => astra.jobs, api);
  }

  function listeningScore(library, audio, url, span, playLabel) {
    return window.Notation.listen({
      audio,
      playLabel,
      library,
      readParts: library.exact(span) ? () => library.read(span) : null,
      url: url.replace(/\/audio$/, "/note-trace"),
      span,
      active: () => span,
      play: (_, start) => {
        prep.cue(audio, start);
        audio.play().catch((e) => {
          if (e.name !== "AbortError") toast("无法播放，请检查音频来源。", "error");
        });
      },
    });
  }

  function candidateReviewCard(candidate, serverReview, draft, formState, library) {
    const duration = candidate.measured_duration_s || candidate.platform_duration_s;
    const card = create("section", { className: "section", dataset: { artifactId: candidate.artifact_id } });
    const audio = create("audio", {
      controls: true,
      preload: "none",
      src: candidate.audio_url,
    });
    const endingSelect = create("select", {
      className: "select",
      "aria-label": `${candidate.title} 结尾人工确认`,
    }, [
      create("option", { value: "", text: "尚未判断" }),
      create("option", { value: "pass", text: "结尾自然、可发布" }),
      create("option", { value: "fail", text: "结尾不自然或疑似硬切" }),
    ]);
    const savedEnding =
      draft?.ending ||
      serverReview?.technical_confirmations?.ending_boundary ||
      "";
    endingSelect.value = savedEnding;
    endingSelect.disabled = !savedEnding;
    const endingHelper = create("small", {
      text: savedEnding
        ? "已载入上一轮人工确认；可重新播放后修改。"
        : "听完末尾 10 秒后，就可以记录结尾判断。",
    });
    audioWasAuditioned(audio, endingSelect, endingHelper);
    prep.soon(audio, () => {
      if (main.querySelector(".record-strip audio") === audio) prep.prime(audio);
    });
    const requirements = create("div", { className: "requirements" });
    const requirementSelects = new Map();
    candidate.requirements.forEach((requirement, index) => {
      const select = create("select", {
        className: "select",
        "aria-label": `${candidate.title}：${requirementLabel(requirement.label)}`,
      }, [
        create("option", { value: "", text: "N/A 尚未判断" }),
        create("option", { value: "3", text: "3 完全符合" }),
        create("option", { value: "2", text: "2 基本符合" }),
        create("option", { value: "1", text: "1 明显偏离" }),
        create("option", { value: "0", text: "0 不符合" }),
      ]);
      const saved =
        draft?.requirements?.[requirement.id] ??
        serverReview?.requirement_observations?.[requirement.id]?.value;
      select.value = saved === null || saved === undefined ? "" : String(saved);
      requirementSelects.set(requirement.id, select);
      requirements.append(
        create("div", { className: "requirement-row" }, [
          create("span", {
            className: "row-index",
            text: String(index + 1).padStart(2, "0"),
          }),
          create("div", {}, [
            create("strong", {
              text: `${requirementLabel(requirement.label)}${
                requirement.hard ? "（硬要求）" : ""
              }`,
            }),
            create("p", {
              text: `已声明值：${requirementSummary(requirement)}`,
            }),
          ]),
          select,
        ])
      );
    });
    if (!candidate.requirements.length) {
      requirements.append(
        emptyState(
          "这版还没有可核对的创作要求",
          "请在创作约束中填写要求后再评估。"
        )
      );
    }
    const endingSummary = candidate.ending
      ? candidate.ending.classification === "active_audio_at_boundary" ||
        candidate.ending.classification === "likely_abrupt_boundary"
        ? "录音结束时仍有声音，请听一下有没有被截断。"
        : `结尾初判为「${endingLabel(candidate.ending.classification)}」，请听后确认。`
      : "尚未运行结尾诊断。";
    card.append(
      create("header", { className: "section-head" }, [
        create("h2", { className: "section-title" }, [
          create("span", { text: candidate.title }),
          create("small", {
            title: candidate.artifact_id,
            text: `${formatDuration(
              candidate.measured_duration_s || candidate.platform_duration_s
            )}`,
          }),
        ]),
        statusChip(operationLabel(candidate.operation), "recorded"),
      ]),
      create("div", { className: "audio-card-body" }, [
        candidate.audio_url ? recordingStrip(audio, candidate, { ending: true }) : audio,
        candidate.audio_url && duration
          ? create("details", { className: "named-phrase" }, [
              create("summary", { text: "随听谱与乐器分谱" }),
              listeningScore(library, audio, candidate.audio_url, {
                artifact_id: candidate.artifact_id,
                start_s: 0,
                end_s: duration,
                section: candidate.title,
              }, "播放全曲"),
            ])
          : null,
        create("div", { className: "audio-meta" }, [

          create("span", { text: endingSummary }),
        ]),
      ]),
      create("div", { className: "form-grid" }, [
        create("div", { className: "field span-2" }, [
          create("label", { text: "人工确认结尾" }),
          endingSelect,
          endingHelper,
        ]),
      ]),
      requirements
    );
    formState.set(candidate.artifact_id, {
      candidate,
      endingSelect,
      requirementSelects,
    });
    return card;
  }

  function lyricsSection(context) {
    const targetBrief =
      context.briefs.find(
        (item) =>
          item.id === context.latest_review?.review_packet?.target_brief_id
      ) ||
      context.briefs[0];
    const lyrics = targetBrief?.lyrics || "";
    const sections = lyrics.includes("[")
      ? lyrics.split(/\s*(?=\[[^\]]+\])/)
      : lyrics.split(/\r?\n/);
    const lines = sections
      .map((line) => line.trim())
      .filter(Boolean);
    const analyses = context.lyric_analyses;
    if (!lines.length) {
      return section(
        "歌词行",
        "冻结内容",
        emptyState("没有已声明歌词", "当前 Brief 没有可显示的冻结歌词行。")
      );
    }
    const located = new Map();
    analyses.forEach((analysis) => {
      analysis.locations.forEach((location) => {
        if (!located.has(location.expected_text)) located.set(location.expected_text, location);
      });
    });
    const block = create(
      "div",
      { className: "lyric-block" },
      lines.map((line, index) => {
        const location = located.get(line);
        const text = location
          ? `${location.status} · ${
              location.start_s === null
                ? "没有可靠时间点"
                : `${formatTime(location.start_s)}–${formatTime(location.end_s)}`
            }`
          : "ASR 未运行；仅显示冻结原文";
        return create("div", { className: "lyric-line" }, [
          create("span", {
            className: "line-number",
            text: String(index + 1).padStart(2, "0"),
          }),
          create("div", {}, [
            create("p", { text: line }),
            create("small", { text }),
          ]),
          statusChip(location ? "标记疑问" : "待人工核对", "manual"),
        ]);
      })
    );
    return section(
      lyrics.includes("[") ? "歌词段落" : "歌词行",
      "已冻结",
      block,
      "ASR 仅作定位，任何判断都需人工确认"
    );
  }

  function namedView(context, navigate) {
    const library = partLibrary(context);
    const draftKey = `song-eval:named:${context.project.id}`;
    let draft = {};
    try {
      draft = JSON.parse(localStorage.getItem(draftKey) || "{}");
    } catch {
      draft = {};
    }
    const formState = new Map();
    let submitPending = false;
    const serverReviews = latestReviewByArtifact(context);
    const page = create("div", { className: "page" });
    page.append(
      pageHeader({
        kicker: "NAMED REVIEW",
        title: "具名复核",
        subtitle: [
          context.project.title,
          "自动分析只提供定位",
          "不提供版权或法律结论",
        ],
        actions: [
          button("返回总览", { variant: "quiet", onClick: () => navigate("overview") }),
        ],
      }),
      create("div", { className: "review-banner" }, [
        create("div", {}, [
          create("strong", {
            text: context.latest_review ? "已有复核记录" : "等待人工确认",
          }),
          create("p", {
            text:
              "逐版听完结尾，再核对歌词与编曲要求。未听清的项目可以暂时留空。",
          }),
        ]),
        context.latest_review ? statusChip("可追加新版本", "recorded") : null,
      ])
    );
    const candidateRoot = create("div", {className:"review-recordings"});
    context.candidates.forEach((candidate) => {
      candidateRoot.append(
        candidateReviewCard(
          candidate,
          serverReviews.get(candidate.artifact_id),
          draft.artifacts?.[candidate.artifact_id],
          formState,
          library
        )
      );
    });
    page.append(
      section(
        "逐版核对",
        `${context.candidates.length} 个版本`,
        candidateRoot,
        context.latest_listening?.valid ? "已完成盲听" : "建议先盲听，再看版本名"
      ),
      lyricsSection(context)
    );
    const policyChecks = [
      [
        "priority",
        "按以下优先顺序逐项比较",
        "需求匹配 > 作品完成度 > 直接发布可行性 > 差异身份；各轴不相加。",
      ],
      [
        "abstain",
        "我确认关键未知时弃权",
        "前一项打平才比较下一项。缺少关键证据、盲听未通过或最终仍打平时，暂不推荐。",
      ],
      [
        "preservation",
        "我确认必须保留项需要通过",
        "若目标声明必须保留参考内容，缺少有效比对证据时继续弃权。",
      ],
    ];
    const policyBody = create("div", { style: "padding:6px 20px" });
    const checkNodes = new Map();
    policyChecks.forEach(([id, title, text]) => {
      const input = create("input", {
        type: "checkbox",
        checked: Boolean(draft.policy?.[id] ?? context.policy),
      });
      checkNodes.set(id, input);
      policyBody.append(
        create("label", { className: "check-row" }, [
          input,
          create("span", {}, [
            create("strong", { text: title }),
            create("small", { text }),
          ]),
        ])
      );
    });
    const maxNa = create("input", {
      className: "input",
      type: "number",
      min: "0",
      max: "1",
      step: "0.05",
      value:
        draft.policy?.maxNa ??
        context.policy?.max_na_ratio ??
        "0.25",
    });
    const status = create("div", { className: "form-status", role: "status" });
    const persistDraft = () => {
      const artifacts = {};
      for (const [artifactId, state] of formState) {
        artifacts[artifactId] = {
          ending: state.endingSelect.value,
          requirements: Object.fromEntries(
            [...state.requirementSelects].map(([id, select]) => [id, select.value])
          ),
        };
      }
      const policy = {
        ...Object.fromEntries([...checkNodes].map(([id, input]) => [id, input.checked])),
        maxNa: maxNa.value,
      };
      localStorage.setItem(draftKey, JSON.stringify({ artifacts, policy }));
    };
    page.addEventListener("change", persistDraft);
    const submit = async () => {
      if (submitPending) return;
      status.className = "form-status";
      if ([...checkNodes.values()].some((input) => !input.checked)) {
        status.classList.add("error");
        status.textContent = "请逐条确认三项发布规则；工具不会从页面行为推断你的同意。";
        return;
      }
      const maxNaValue = Number(maxNa.value);
      if (!Number.isFinite(maxNaValue) || maxNaValue < 0 || maxNaValue > 1) {
        status.classList.add("error");
        status.textContent = "N/A 上限必须在 0 到 1 之间。";
        return;
      }
      submitPending = true;
      const artifactReviews = [];
      for (const [artifactId, state] of formState) {
        const requirementObservations = {};
        for (const [requirementId, select] of state.requirementSelects) {
          requirementObservations[requirementId] = {
            criterion: requirementId,
            value: select.value === "" ? null : Number(select.value),
            evidence: "human confirmation in local named review",
          };
        }
        const technicalConfirmations = {};
        if (state.endingSelect.value) {
          technicalConfirmations.ending_boundary = state.endingSelect.value;
        }
        artifactReviews.push({
          artifact_id: artifactId,
          requirement_observations: requirementObservations,
          technical_confirmations: technicalConfirmations,
        });
      }
      status.textContent = "正在保存策略、人工复核并重新分析…";
      try {
        await api(`/projects/${encodeURIComponent(context.project.id)}/policy`, {
          method: "POST",
          body: JSON.stringify({
            confirm: true,
            max_na_ratio: maxNaValue,
            require_preservation: true,
          }),
        });
        await api(`/projects/${encodeURIComponent(context.project.id)}/reviews`, {
          method: "POST",
          body: JSON.stringify({
            project_id: context.project.id,
            artifact_reviews: artifactReviews,
          }),
        });
        const analysis = await api(
          `/projects/${encodeURIComponent(context.project.id)}/analysis?compact=true`,
          {
            method: "POST",
            body: JSON.stringify({ review: null }),
          }
        );
        localStorage.removeItem(draftKey);
        status.classList.add("success");
        status.textContent = `已保存并重新分析：${
          STATUS_LABELS[analysis.recommendation.status] ||
          analysis.recommendation.status
        }。`;
        toast("复核证据已写入本地数据库。");
      } catch (error) {
        submitPending = false;
        status.classList.add("error");
        status.textContent = `保存失败：${error.message}`;
        return;
      }
      try {
        await navigate("overview", true, true);
      } catch {
        window.location.href = `/projects/${encodeURIComponent(
          context.project.id
        )}?view=overview`;
      }
    };
    page.append(
      create("section", { className: "section" }, [
        create("header", { className: "section-head" }, [
          create("h2", { className: "section-title" }, [
            create("span", { text: "发布决策规则" }),
            create("small", { text: "需要显式确认" }),
          ]),
          statusChip(context.policy ? "已有声明" : "尚未声明", context.policy ? "recorded" : "manual"),
        ]),
        policyBody,
        create("div", { className: "form-grid" }, [
          create("div", { className: "field" }, [
            create("label", { text: "N/A 证据上限" }),
            maxNa,
          ]),
          create("div", { className: "field" }, [
            create("label", { text: "固定轴顺序" }),
            create("input", {
              className: "input",
              readOnly: true,
              value: "需求匹配 > 完成度 > 发布可行性 > 差异身份",
            }),
          ]),
        ]),
        create("footer", { className: "form-footer" }, [
          status,
          button("保存复核并重新分析", {
            variant: "primary",
            onClick: submit,
          }),
        ]),
      ])
    );
    return page;
  }

  function referenceGraphic(projectId, reference, library) {
    const url = `/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(reference.source_artifact_id)}/audio`;
    const wave = create("canvas", { className: "ear-wave", role: "img" });
    const { start_s: start, end_s: end } = reference;
    drawWaveformWhenVisible(wave, url, { start, end, dense: true, color: "#50846d" });
    const audio = create("audio", { preload: "none", src: url });
    const toggle = button("试听参考段", {
      icon: "play",
      onClick: async () => {
        if (!audio.paused) return audio.pause();
        prep.cue(audio, start);
        try {
          await audio.play();
        } catch {
          toast("无法播放参考录音，请核对音频来源。", "error");
        }
      },
    });
    prep.intent(toggle, () => prep.prime(audio, url, start));
    prep.soon(audio, () => {
      if (main.querySelector(".reference-timeline audio") === audio)
        prep.prime(audio, url, start);
    });
    window.Notation.limitPlayback(audio, () => end);
    audio.addEventListener("play", () => toggle.replaceChildren("暂停"));
    audio.addEventListener("pause", () => toggle.replaceChildren("重听参考段"));
    return create("div", {}, [
      create("div", { className: "reference-timeline" }, [toggle, wave, audio]),
      listeningScore(library, audio, url, {
        ...reference, artifact_id: reference.source_artifact_id, section: reference.title || "参考段",
      }),
    ]);
  }

  function renderPlanResult(result, target) {
    if (result.status !== "actionable" || !result.plan) {
      return create("div", { className: "warning-panel", style: "margin-top:18px" }, [
        create("h3", { text: "暂不推荐执行" }),
        create("p", {
          text:
            result.rationale?.map(localizePlanText).join("；") ||
            "当前证据不足。",
        }),
        create("p", {
          text: `建议回退：${
            candidateLabel(target) ||
            displayValue(result.suggested_fallback, "保留当前目标")
          }`,
        }),
      ]);
    }
    const plan = result.plan;
    const steps = create(
      "div",
      { className: "step-list" },
      plan.steps.map((step, index) =>
        create("label", { className: "step-row" }, [
          create("input", { type: "checkbox" }),
          create("span", {}, [
            create("strong", { text: localizePlanText(step) }),
            create("p", {
              text:
                index === 0
                  ? `编辑父级保持为 ${
                      candidateLabel(target) || plan.target_artifact_id
                    }。`
                  : "完成后由你决定是否继续；工具不操作 Suno。",
            }),
          ]),
          create("span", { className: "step-number", text: `步骤 ${index + 1}` }),
        ])
      )
    );
    return create("div", {}, [
      section(
        "替换段落（Replace Section）步骤",
        "真实计划输出",
        steps,
        `${plan.steps.length} 步`
      ),
      create("div", { className: "two-column" }, [
        section(
          "生成边界",
          "",
          create("div", { className: "plan-metrics" }, [
            create("div", { className: "plan-metric" }, [
              create("small", { text: "每批 TAKE 数" }),
              create("strong", { text: String(plan.takes_per_batch) }),
              create("p", { text: "不多不少" }),
            ]),
            create("div", { className: "plan-metric" }, [
              create("small", { text: "最大批次" }),
              create("strong", { text: String(plan.max_batches) }),
              create("p", {
                text: `共 ≤ ${plan.takes_per_batch * plan.max_batches} 个 take`,
              }),
            ]),
            create("div", { className: "plan-metric" }, [
              create("small", { text: "编辑父级 / 回退" }),
              create("strong", {
                text: candidateLabel(target) || plan.target_artifact_id,
              }),
              create("p", { text: "保持同一候选，不覆盖" }),
            ]),
            create("div", { className: "plan-metric" }, [
              create("small", { text: "工作面" }),
              create("strong", {
                text: plan.workflow_surface === "song_editor" ? "Song Editor" : plan.workflow_surface,
              }),
              create("p", {
                text: plan.studio_available ? "Studio 可用" : "无需 Studio",
              }),
            ]),
          ])
        ),
        create("div", { className: "warning-panel", style: "margin-top:18px" }, [
          create("h3", {
            text: plan.exact_retention_claimed
              ? "保留状态：有证据支持"
              : "保留状态：不声称精确复现",
          }),
          create("p", {
            text: `参考处理：${plan.source_rules
              .map((rule) => SOURCE_RULE_LABELS[rule] || rule)
              .join("；")}。`,
          }),
          create(
            "ul",
            { className: "plain-list" },
            plan.rejection_conditions.map((item) =>
              create("li", { text: localizePlanText(item) })
            )
          ),
          create("p", { text: localizePlanText(plan.credit_guardrail) }),
        ]),
      ]),
    ]);
  }

  function planView(context, navigate) {
    const library = partLibrary(context);
    const page = create("div", { className: "page" });
    page.append(
      pageHeader({
        kicker: "REFERENCE STUDY",
        title: "参考段计划",
        subtitle: [
          context.project.title,
          `${context.references.length} 个参考段`,
          `${context.directives.length} 条保留指令`,
        ],
        actions: [
          button("回到项目总览", {
            variant: "quiet",
            onClick: () => navigate("overview"),
          }),
          button("查看 Astra 听评", { onClick: () => navigate("astra") }),
        ],
      })
    );
    if (context.references.length) {
      context.references.forEach((reference) => {
        const directive = context.directives.find(
          (item) => item.reference_segment_id === reference.id
        );
        page.append(
          section(
            reference.title || "已登记参考段",
            `${formatDuration(reference.duration_s)} · ${
              directive
                ? preservationLabel(directive.preservation_intent)
                : "意图未提供"
            }`,
            create("div", { className: "reference-summary" }, [
              create("p", {
                className: "table-note",
                text: `来源记录：${
                  reference.source_artifact_title ||
                  reference.source_artifact_id
                }；区间 ${formatTime(reference.start_s)}–${formatTime(
                  reference.end_s
                )}。`,
              }),
              referenceGraphic(context.project.id, reference, library),
            ]),
            "只显示登记区间"
          )
        );
      });
    }
    const targetOptions = context.candidates.map((candidate) =>
      create("option", {
        value: candidate.artifact_id,
        text: `${candidate.title} · ${formatDuration(
          candidate.measured_duration_s || candidate.platform_duration_s
        )}`,
      })
    );
    const referencePath = create("input", {
      className: "input",
      type: "text",
      placeholder: "/Users/…/reference-16s.wav",
      autocomplete: "off",
    });
    const referenceTarget = create("select", { className: "select" }, targetOptions);
    const referenceIntent = create("select", { className: "select" }, [
      create("option", { value: "structural_gesture", text: "只保留结构感觉" }),
      create("option", { value: "melody_rhythm", text: "旋律 / 节奏保留（需要证据）" }),
      create("option", { value: "exact_audio", text: "精确音频（需要证据）" }),
    ]);
    const start = create("input", {
      className: "input",
      type: "number",
      min: "0",
      step: "0.01",
      value: "0",
    });
    const end = create("input", {
      className: "input",
      type: "number",
      min: "0",
      step: "0.01",
      placeholder: "留空表示文件结尾",
    });
    const registrationStatus = create("div", {
      className: "form-status",
      role: "status",
    });
    let registrationPending = false;
    const register = async () => {
      if (registrationPending) return;
      registrationStatus.className = "form-status";
      if (!referencePath.value.trim()) {
        registrationStatus.classList.add("error");
        registrationStatus.textContent = "请输入本机参考音频的绝对路径。";
        return;
      }
      registrationPending = true;
      registrationStatus.textContent = "正在复制并登记参考证据…";
      try {
        await api(
          `/projects/${encodeURIComponent(context.project.id)}/references/register`,
          {
            method: "POST",
            body: JSON.stringify({
              target_artifact_id: referenceTarget.value,
              reference_path: referencePath.value.trim(),
              intent: referenceIntent.value,
              start_s: Number(start.value || 0),
              end_s: end.value === "" ? null : Number(end.value),
            }),
          }
        );
        registrationStatus.classList.add("success");
        registrationStatus.textContent = "参考段已登记；它没有被附加到任何生成事件。";
        toast("参考证据已登记。");
        window.setTimeout(() => window.location.reload(), 650);
      } catch (error) {
        registrationPending = false;
        registrationStatus.classList.add("error");
        registrationStatus.textContent = `登记失败：${error.message}`;
      }
    };
    page.append(
      create("section", { className: "section" }, [
        create("header", { className: "section-head" }, [
          create("h2", { className: "section-title" }, [
            create("span", { text: "登记本地参考证据" }),
            create("small", { text: "不会上传到 Suno" }),
          ]),
          statusChip("本地路径", "recorded"),
        ]),
        create("div", { className: "form-grid" }, [
          create("div", { className: "field span-2" }, [
            create("label", { text: "参考音频绝对路径" }),
            referencePath,
          ]),
          create("div", { className: "field" }, [
            create("label", { text: "目标候选 / 编辑父级" }),
            referenceTarget,
          ]),
          create("div", { className: "field" }, [
            create("label", { text: "保留意图" }),
            referenceIntent,
          ]),
          create("div", { className: "field" }, [
            create("label", { text: "起点（秒）" }),
            start,
          ]),
          create("div", { className: "field" }, [
            create("label", { text: "终点（秒，可留空）" }),
            end,
          ]),
        ]),
        create("footer", { className: "form-footer" }, [
          registrationStatus,
          button("登记参考段", { variant: "primary", onClick: register }),
        ]),
      ])
    );
    if (context.directives.length) {
      const directiveSelect = create(
        "select",
        { className: "select" },
        context.directives.map((directive) =>
          create("option", {
            value: directive.id,
            text: `${preservationLabel(directive.preservation_intent)} · ${
              directive.id
            }`,
          })
        )
      );
      const targetSelect = create(
        "select",
        { className: "select" },
        context.candidates.map((candidate) =>
          create("option", {
            value: candidate.artifact_id,
            text: `${candidate.title} · ${formatDuration(
              candidate.measured_duration_s || candidate.platform_duration_s
            )}`,
          })
        )
      );
      const firstDirective = context.directives[0];
      const syncDirectiveTarget = () => {
        const selectedDirective = context.directives.find(
          (item) => item.id === directiveSelect.value
        );
        const selectedTargetId = selectedDirective
          ? directiveTargetId(selectedDirective)
          : null;
        if (selectedTargetId) targetSelect.value = selectedTargetId;
        targetSelect.disabled = Boolean(selectedTargetId);
        targetSelect.title = targetSelect.disabled
          ? "目标候选在登记此保留指令时已固定"
          : "旧指令未记录目标，可在生成计划前明确选择";
      };
      syncDirectiveTarget();
      directiveSelect.addEventListener("change", syncDirectiveTarget);
      const prompt = create("textarea", {
        className: "textarea",
        placeholder:
          "描述要保留的结构动作，例如：收束桥段、留一拍呼吸、立即进入副歌。不要要求复制具体旋律。",
      });
      const lyrics = create("textarea", {
        className: "textarea",
        placeholder: "可选：冻结歌词原文；工具不会替你改写。",
      });
      const tier = create("select", { className: "select" }, [
        create("option", { value: "pro", text: "Pro（非 Studio）" }),
        create("option", { value: "premier", text: "Premier" }),
        create("option", { value: "unknown", text: "订阅未知" }),
      ]);
      const studio = create("input", { type: "checkbox" });
      const planStatus = create("div", { className: "form-status", role: "status" });
      const resultRoot = create("div");
      let planPending = false;
      const buildPlan = async () => {
        if (planPending) return;
        planStatus.className = "form-status";
        if (!prompt.value.trim()) {
          planStatus.classList.add("error");
          planStatus.textContent = "请用文字描述结构动作；参考音频本身不会成为 Sample。";
          return;
        }
        planPending = true;
        planStatus.textContent = "正在按当前能力边界生成确定性计划…";
        try {
          const result = await api(
            `/projects/${encodeURIComponent(context.project.id)}/suno-plan`,
            {
              method: "POST",
              body: JSON.stringify({
                directive_id: directiveSelect.value,
                target_artifact_id: targetSelect.value,
                prompt: prompt.value.trim(),
                lyrics_excerpt: lyrics.value.trim() || null,
                subscription_tier: tier.value,
                studio_available: studio.checked,
              }),
            }
          );
          planStatus.classList.add("success");
          planStatus.textContent =
            result.status === "actionable"
              ? "计划已生成；执行仍由你在 Suno 中逐步完成。"
              : "证据不足，暂时无法判断。";
          resultRoot.replaceChildren(
            renderPlanResult(result, findCandidate(context, targetSelect.value))
          );
          planPending = false;
        } catch (error) {
          planPending = false;
          planStatus.classList.add("error");
          planStatus.textContent = `计划失败：${error.message}`;
        }
      };
      page.append(
        create("section", { className: "section" }, [
          create("header", { className: "section-head" }, [
            create("h2", { className: "section-title" }, [
              create("span", { text: "生成 Suno 操作计划" }),
              create("small", { text: "确定性规则，不调用 LLM" }),
            ]),
            statusChip("不作为 Sample 上传", "manual"),
          ]),
          create("div", { className: "form-grid" }, [
            create("div", { className: "field" }, [
              create("label", { text: "保留指令" }),
              directiveSelect,
            ]),
            create("div", { className: "field" }, [
              create("label", { text: "编辑父级 / 回退候选" }),
              targetSelect,
            ]),
            create("div", { className: "field span-2" }, [
              create("label", { text: "结构动作描述" }),
              prompt,
            ]),
            create("div", { className: "field span-2" }, [
              create("label", { text: "冻结歌词（可选）" }),
              lyrics,
            ]),
            create("div", { className: "field" }, [
              create("label", { text: "订阅层级" }),
              tier,
            ]),
            create("label", { className: "check-row" }, [
              studio,
              create("span", {}, [
                create("strong", { text: "Studio 可用" }),
                create("small", {
                  text: "未勾选时按 Pro / 非 Studio 的 Song Editor 路径规划。",
                }),
              ]),
            ]),
          ]),
          create("footer", { className: "form-footer" }, [
            planStatus,
            button("生成计划", { variant: "primary", onClick: buildPlan }),
          ]),
        ]),
        resultRoot
      );
    } else {
      page.append(
        create("div", { className: "warning-panel", style: "margin-top:18px" }, [
          create("h3", { text: "尚无可用保留指令" }),
          create("p", {
            text:
              "先登记参考段，再生成计划。可直接规划结构和氛围。要确认是否保留了原声、旋律或节奏，还需要比对录音。",
          }),
        ])
      );
    }
    return page;
  }

  const astra = window.createAstraWorkspace?.({
    create, button, pageHeader, section, api, toast, statusChip, candidateLabel,
    findCandidate, formatTime, formatDuration, drawWaveformWhenVisible, endingLabel, deferRefresh,
  });

  async function bootWorkspace() {
    const projectId = bootstrap.project_id;
    let context = bootstrap.workspace || await api(
      `/projects/${encodeURIComponent(projectId)}/workspace-context?compact=true`
    );
    delete bootstrap.workspace;
    const params = new URLSearchParams(window.location.search);
    let activeView =
      params.get("view") ||
      bootstrap.initial_view ||
      "overview";
    if (!["overview", "named", "plan", "astra"].includes(activeView)) activeView = "overview";
    // 只取消界面读取。后台听评、分析和已提交的保存操作照常进行。
    let pendingRead;
    const navigate = async (view, push = true, refresh = false) => {
      pendingRead?.abort();
      if (refresh) waveforms.clear();
      if (refresh || view === "astra" || activeView === "astra") {
        const request = new AbortController();
        pendingRead = request;
        setBusy(true);
        try {
          const fresh = await api(
            `/projects/${encodeURIComponent(projectId)}/workspace-context?compact=true`,
            { signal: request.signal }
          );
          if (request.signal.aborted) return;
          context = fresh;
        } catch (error) {
          if (request.signal.aborted) return;
          setBusy(false);
          if (refresh) throw error;
          toast("项目暂时无法刷新，已保留当前页面。请稍后重试。", "error");
          return;
        } finally {
          if (pendingRead === request) pendingRead = null;
        }
      }
      activeView = view;
      if (push) {
        const url = new URL(window.location.href);
        url.pathname = `/projects/${encodeURIComponent(projectId)}`;
        url.searchParams.set("view", view);
        url.searchParams.delete("job");
        url.hash = "";
        history.pushState({ view }, "", url);
      }
      render();
      main.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: "auto" });
    };
    const render = () => {
      astra.leave();
      waveformObserver?.disconnect();
      main.querySelectorAll("audio").forEach((audio) => audio.pause());
      document.body.classList.remove("blind-page");
      const blindUrl = context.latest_listening?.review_url || null;
      renderNavigation({
        active: activeView,
        project: context.project,
        blindUrl,
        onWorkspaceView: (view) => navigate(view),
      });
      const view =
        activeView === "astra" ? astra.view(context, navigate) : activeView === "named"
          ? namedView(context, navigate)
          : activeView === "plan"
            ? planView(context, navigate)
            : overviewView(context, navigate);
      main.replaceChildren(view);
      document.title = `${context.project.title} · ${
        activeView === "astra" ? "Astra 听评" : activeView === "named"
          ? "具名复核"
          : activeView === "plan"
            ? "参考段计划"
            : "项目总览"
      }`;
      setBusy(false);
    };
    window.addEventListener("popstate", (event) => {
      pendingRead?.abort();
      const view =
        event.state?.view ||
        new URLSearchParams(window.location.search).get("view") ||
        bootstrap.initial_view ||
        "overview";
      if (["overview", "named", "plan", "astra"].includes(view)) {
        activeView = view;
        render();
      }
    });
    render();
  }

  // 两个片段使用相同的波形颜色；播放状态和听者选择相互独立。
  function blindPlayer(label) {
    const audio = create("audio", { preload: "none", hidden: true });
    const canvas = create("canvas", { className: "waveform", "aria-hidden": "true" });
    const playhead = create("span", { className: "playhead", "aria-hidden": "true" });
    const seek = create("input", {
      className: "blind-seek",
      type: "range",
      step: "0.01",
      min: 0,
      max: 1,
      value: 0,
      "aria-label": "定位片段 " + label,
    });
    const wrap = create("div", { className: "waveform-wrap" }, [canvas, playhead, seek]);
    const playIcon = create("span", { html: ICONS.play });
    const playLabel = create("span", { text: "播放" });
    const toggle = create(
      "button",
      {
        className: "blind-button primary",
        type: "button",
        "aria-label": "播放 " + label,
      },
      [playIcon, playLabel]
    );
    const startOver = create("button", {
      className: "blind-button restart-clip",
      type: "button",
      text: "从头听",
      "aria-label": "从头听 " + label,
    });
    const time = create("span", { className: "timecode" });
    const state = create("span", { className: "clip-state" });
    const card = create("section", { className: "blind-player", "aria-label": "片段 " + label }, [
      create("header", { className: "blind-player-head" }, [
        create("h2", { className: "blind-label" }, [create("span", { text: label }), state]),
        time,
      ]),
      wrap,
      create("div", { className: "player-controls" }, [
        toggle,
        startOver,
        create("small", { text: "点波形定位" }),
      ]),
      audio,
    ]);
    const stamp = (seconds) => formatTime(seconds) + "." + (Math.floor(seconds * 10) % 10);
    let length = 0;
    let frame;
    function update() {
      const duration = Number.isFinite(audio.duration) ? audio.duration : length;
      const t = Math.min(duration, Math.max(0, audio.currentTime));
      const text = stamp(t) + " / " + stamp(duration);
      if (time.textContent !== text) {
        time.textContent = text;
        seek.setAttribute("aria-valuetext", text);
      }
      seek.max = duration || 1;
      seek.value = t;
      playhead.style.left = (duration ? (t / duration) * 100 : 0) + "%";
    }
    function animate() {
      update();
      if (!audio.paused && !audio.ended) frame = requestAnimationFrame(animate);
    }
    function status() {
      const playing = !audio.paused && !audio.ended;
      card.classList.toggle("playing", playing);
      state.textContent = audio.error
        ? "音频不可用"
        : playing
          ? audio.readyState < 3 ? "缓冲中" : "正在播放"
          : audio.ended
            ? "已听完"
            : audio.currentTime > 0
              ? "已暂停"
              : "待试听";
      playLabel.textContent = playing ? "暂停" : "播放";
      playIcon.innerHTML = playing ? ICONS.pause : ICONS.play;
      toggle.setAttribute("aria-label", playLabel.textContent + " " + label);
      cancelAnimationFrame(frame);
      animate();
    }
    let pendingUrl;
    function prepare() {
      if (!pendingUrl) return;
      // 两种格式都来自同一份已校准样本，浏览器不支持 FLAC 时选择原 WAV。
      audio.replaceChildren(
        create("source", { type: "audio/flac", src: pendingUrl + "?codec=flac" }),
        create("source", { type: "audio/wav", src: pendingUrl })
      );
      pendingUrl = null;
      audio.load();
    }
    function load(clip) {
      length = clip.clip_end_s - clip.clip_start_s;
      const eager = prep.enabled();
      audio.preload = eager ? "metadata" : "none";
      if (prep.block && audio.canPlayType("audio/flac")) {
        pendingUrl = clip.media_url;
        if (eager) prepare();
        else if (audio.childElementCount) {
          // 显式 load() 会覆盖 preload=none。换组只卸下上一段，点播或定位时才装入新样本。
          audio.replaceChildren();
          audio.load();
        }
      } else audio.src = clip.media_url;
      status();
      drawWaveform(canvas, clip.media_url, {
        color: "#528468",
        errorColor: "#b5cabb",
        dense: true,
      });
    }
    for (const event of ["play", "playing", "waiting", "pause", "ended", "loadedmetadata", "seeked", "error"]) {
      audio.addEventListener(event, status);
    }
    audio.addEventListener("timeupdate", update);
    // 确认要听哪一侧后，允许浏览器继续缓冲这个短片段，减少首段用尽后的停顿。
    prep.intent(card, () => {
      prepare();
      if (length > 0 && length <= 12 && audio.paused && audio.preload !== "auto")
        audio.preload = "auto";
    });
    return { audio, card, load, prepare, toggle, startOver, seek, get length() { return length; } };
  }

  function blindGuide(summary, total) {
    const lead = create("p");
    const guide = create("details", { className: "blind-guide" });
    const copy = create("div", { className: "guide-text" });
    const add = (label, text) =>
      copy.append(
        create("p", {}, [create("strong", { text: label }), document.createTextNode(text)])
      );
    if (summary?.excerpt_pairs) {
      const {
        version_count: versions,
        version_pairs: pairs,
        excerpt_pairs: clips,
        comparison_trials: trials,
        calibration_trials: checks,
      } = summary;
      const complete = pairs === (versions * (versions - 1)) / 2;
      const intro =
        versions +
        " 个候选版本" +
        (complete && versions > 2 && pairs === clips ? "两两配对" : "，共选出 " + clips + " 对片段");
      const repeated = trials === 2 * clips;
      const compare = repeated
        ? "每对听两遍，第二遍交换 A、B，共 " + trials + " 组"
        : "共 " + trials + " 组片段对比";
      lead.textContent = intro + "。" + compare + (checks ? "，另有 " + checks + " 组校准。" : "。");
    } else {
      lead.textContent = "这一轮共 " + total + " 组。A、B 只表示当前两段，换组后可能交换位置。";
    }
    add(
      "在比什么",
      "从项目里的候选录音中，按歌曲进度截取旋律、节奏或强弱差异明显的两段，匹配响度后试听。歌词有时对不上，难以比较就选「无法判断」。"
    );
    add(
      "为什么换位置",
      "换位复听能减少先后顺序的影响。两遍都能判断时，选中同一版才算它胜出，偏好不同或有一次平手都算平手。「无法判断」会跳过这一遍，两遍都跳过就不计这对。"
    );
    if (summary?.calibration_trials !== 0) {
      add(
        "校准听什么",
        "有两组会重复同一段录音，其中一组只改音量。两组都选「平手」，这轮偏好才会计入复核。校准本身不参与版本比较。"
      );
    }
    add(
      "结果怎么用",
      "你选的版本和原因会作为复核时的听感依据。没勾选原因时，按整体偏好记录。最终发布哪一版，仍由你决定。"
    );
    guide.append(create("summary", { text: "这轮怎么比" }), copy);
    return { lead, guide };
  }

  function blindFailure(failures = []) {
    const same = failures.includes("A-vs-A probe was not rated tie");
    const level = failures.includes("loudness-variant calibration probe was not rated tie");
    if (same && level)
      return "相同录音和只差音量的两组都没选「平手」。再听时，留意唱法和编曲有没有变化。";
    if (same) return "相同录音的对比没有选「平手」。音乐内容相同时，两段可以打平。";
    if (level) return "只改变音量的对比没有选「平手」。请保持设备音量不变，再听唱法和伴奏。";
    if (failures.some((x) => x.startsWith("missing response")))
      return "还有没选的片段，请补齐后再提交。";
    return "请检查每组是否都已作答，再提交这一轮。";
  }

  async function bootBlind() {
    document.body.classList.add("blind-page");
    const sessionId = bootstrap.session_id;
    const data = bootstrap.listening || await api("/listening-sessions/" + encodeURIComponent(sessionId));
    const total = data.trials.length;
    const completed = data.review_status?.valid;
    const empty = !total || data.round_summary?.comparison_trials === 0;
    const overviewUrl = "/projects/" + encodeURIComponent(data.project_id);
    renderNavigation({
      active: "blind",
      project: { id: data.project_id, title: "匿名盲听" },
      blindUrl: data.review_url,
    });
    const kicker = create("p", { className: "page-kicker", text: "匿名盲听" });
    function finished() {
      main.replaceChildren(
        create("div", { className: "blind-workspace blind-complete" }, [
          kicker,
          create("h1", { text: empty ? "暂时没有可比较的片段" : "这轮盲听已完成" }),
          create("p", {
            text: empty
              ? "需要至少两个有可比片段的版本。返回总览，检查录音和分析结果后再试。"
              : "本轮听感已保存，可在项目中核对创作要求和录音质量。最终选哪一版，由你决定。",
          }),
          create("a", {
            className: "blind-button primary",
            href: empty ? overviewUrl : data.project_url,
            text: empty ? "返回项目总览" : "进入具名复核",
          }),
        ])
      );
      setBusy(false);
    }
    if (completed || empty) return finished();

    const storageKey = "song-eval:blind:" + sessionId;
    let stored;
    try {
      stored = JSON.parse(sessionStorage.getItem(storageKey)) || {};
    } catch {
      stored = {};
    }
    const responses = data.trials.map(({ trial_id }) => {
      const draft = stored[trial_id] || {};
      return {
        trial_id,
        outcome: draft.outcome || null,
        reason_tags: Array.isArray(draft.reason_tags) ? draft.reason_tags : [],
        comment: draft.comment || "",
      };
    });
    const storedCurrent = Number(stored.__current);
    let current = Number.isFinite(storedCurrent)
      ? Math.min(total - 1, Math.max(0, Math.floor(storedCurrent)))
      : 0;
    let busy = false;
    const status = create("div", { className: "blind-status", role: "status" });
    function save() {
      const values = Object.fromEntries(responses.map(({ trial_id, ...item }) => [trial_id, item]));
      try {
        sessionStorage.setItem(storageKey, JSON.stringify({ ...values, __current: current }));
      } catch {
        status.textContent = "此浏览器不能暂存，离开前请提交。";
      }
    }

    const a = blindPlayer("A"),
      b = blindPlayer("B");
    const sequenceButton = create("button", { type: "button", className: "blind-button play-pair" });
    let active = a,
      sequence = false,
      playbackToken = 0;
    function setSequence(value) {
      sequence = value;
      sequenceButton.replaceChildren(
        create("span", { html: value ? ICONS.pause : ICONS.play }),
        value ? "停止连听" : "连听 A → B"
      );
    }
    function stop() {
      playbackToken++;
      setSequence(false);
      a.audio.pause();
      b.audio.pause();
    }
    function activate(side) {
      active = side;
      for (const p of [a, b]) p.card.classList.toggle("active", p === side);
    }
    async function play(side, restart = false, both = false) {
      const pause = !restart && !side.audio.paused;
      stop();
      activate(side);
      if (pause) return;
      const token = playbackToken;
      side.prepare();
      if (restart || side.audio.ended) side.audio.currentTime = 0;
      setSequence(both);
      try {
        await side.audio.play();
      } catch {
        if (token !== playbackToken) return;
        stop();
        toast("这个片段暂时无法播放，请检查本地音频后重试。", "error");
      }
    }
    setSequence(false);
    sequenceButton.addEventListener("click", () => (sequence ? stop() : play(a, true, true)));
    for (const side of [a, b]) {
      const other = side === a ? b : a;
      side.toggle.addEventListener("click", () => play(side));
      side.startOver.addEventListener("click", () => play(side, true));
      side.seek.addEventListener("input", () => {
        if (active !== side) stop();
        activate(side);
        side.prepare();
        side.audio.currentTime = Number(side.seek.value);
      });
      side.audio.addEventListener("play", () => other.audio.pause());
      side.audio.addEventListener("ended", () => {
        if (!sequence || active !== side) return;
        if (side === a) play(b, true, true);
        else setSequence(false);
      });
      side.audio.addEventListener("error", () => {
        if (active === side) setSequence(false);
      });
    }
    window.addEventListener("pagehide", stop);

    const progressLabel = create("strong");
    const completedLabel = create("span");
    const currentLabel = create("span", { className: "blind-current" });
    const stepper = create("div", {
      className: "blind-steps",
      role: "group",
      "aria-label": "跳到指定组",
    });
    const progress = create("div", { className: "blind-progress" }, [
      create("div", { className: "blind-count" }, [progressLabel, completedLabel]),
      stepper,
    ]);
    const previous = create("button", {
      className: "blind-button",
      type: "button",
      html: ICONS.back + "上一组",
    });
    const next = create("button", {
      className: "blind-button",
      type: "button",
      html: "下一组" + ICONS.forward,
    });
    const submit = create("button", {
      className: "blind-button primary",
      type: "button",
      text: "提交整轮结果",
    });
    const notice = create("div", { className: "blind-notice", role: "status", hidden: true });
    function showFailure(failures, prior = false) {
      const label = prior ? "上次盲听未计入复核" : "本轮暂未计入复核";
      notice.hidden = false;
      notice.replaceChildren(
        create("strong", { text: label }),
        create("span", { text: blindFailure(failures) }),
        create("button", {
          type: "button",
          text: "知道了",
          on: {
            click: () => {
              notice.hidden = true;
            },
          },
        })
      );
      submit.textContent = "重新提交本轮";
    }
    if (data.review_status?.submitted) showFailure(data.review_status.failures, true);
    const outcomes = create("div", {
      className: "outcome-grid",
      role: "group",
      "aria-label": "选择本组听感",
    });
    const reasons = create("div", { className: "reason-grid" });
    const notes = create("textarea", {
      className: "blind-textarea",
      maxLength: 2000,
      placeholder: "例如，A 的尾音更轻，B 的伴奏盖住了人声。",
      "aria-label": "当前对比的听感备注",
    });
    function updateSelection() {
      const done = responses.filter((r) => r.outcome).length;
      completedLabel.textContent = "已选 " + done + " / " + total;
      progressLabel.textContent = "第 " + (current + 1) + " 组";
      currentLabel.textContent = current + 1 + " / " + total;
      const first = Math.max(0, Math.min(current - 3, total - 8));
      const indices = Array.from({ length: Math.min(8, total) }, (_, i) => i + first);
      // 大型项目一次只显示附近八组，草稿与提交始终按试题 ID 对应。
      if (stepper.dataset.first !== String(first)) {
        stepper.dataset.first = first;
        stepper.replaceChildren(
          ...indices.map((i) =>
            create("button", {
              type: "button",
              text: String(i + 1),
              on: { click: () => go(i) },
            })
          )
        );
      }
      indices.forEach((i, j) => {
        const button = stepper.children[j];
        button.classList.toggle("answered", !!responses[i].outcome);
        button.setAttribute("aria-current", i === current ? "step" : "false");
        button.setAttribute(
          "aria-label",
          "第 " + (i + 1) + " 组，" + (responses[i].outcome ? "已选" : "待选")
        );
      });
      for (const item of outcomes.children) {
        const selected = responses[current].outcome === item.dataset.value;
        item.classList.toggle("selected", selected);
        item.setAttribute("aria-pressed", String(selected));
      }
      previous.disabled = current === 0;
      next.disabled = current === total - 1;
    }
    function choose(value) {
      if (busy) return;
      responses[current].outcome = value;
      status.textContent = "";
      save();
      updateSelection();
    }
    for (const [value, label, hint] of [
      ["a", "更喜欢 A", "更想保留 A 的处理"],
      ["b", "更喜欢 B", "更想保留 B 的处理"],
      ["tie", "平手", "一样、只差音量或没有偏好"],
      ["n/a", "无法判断", "片段太短，或两段对不上"],
    ]) {
      outcomes.append(
        create(
          "button",
          {
            className: "outcome-button",
            type: "button",
            dataset: { value },
            "aria-label": label,
            "aria-description": hint,
            on: { click: () => choose(value) },
          },
          [create("strong", { text: label }), create("small", { text: hint })]
        )
      );
    }
    for (const tag of data.reason_tags) {
      const input = create("input", { type: "checkbox", value: tag });
      input.addEventListener("change", () => {
        responses[current].reason_tags = Array.from(
          reasons.querySelectorAll("input:checked"),
          (el) => el.value
        );
        save();
      });
      reasons.append(
        create("label", { className: "reason-check" }, [input, REASON_LABELS[tag] || tag])
      );
    }
    notes.addEventListener("input", () => {
      responses[current].comment = notes.value;
      save();
    });
    function renderTrial() {
      stop();
      active = a;
      a.card.classList.remove("active");
      b.card.classList.remove("active");
      const trial = data.trials[current];
      a.load(trial.left);
      b.load(trial.right);
      for (const input of reasons.querySelectorAll("input")) {
        input.checked = responses[current].reason_tags.includes(input.value);
      }
      notes.value = responses[current].comment;
      updateSelection();
    }
    function go(index) {
      if (busy || index === current || index < 0 || index >= total) return;
      current = index;
      status.textContent = "";
      save();
      renderTrial();
      if (cue.getBoundingClientRect().top < 60) cue.scrollIntoView({ block: "start" });
    }
    previous.addEventListener("click", () => go(current - 1));
    next.addEventListener("click", () => go(current + 1));

    const { lead, guide } = blindGuide(data.round_summary, total);
    const cue = create("div", { className: "blind-cue" }, [
      create("span", { text: "A、B 只代表本组片段。保持音量不变，听唱法、旋律和编曲。" }),
      sequenceButton,
      guide,
    ]);
    const players = create("div", { className: "blind-players" }, [a.card, b.card]);
    const panelHead = (title, help) =>
      create("header", { className: "judgment-head" }, [
        create("strong", { text: title }),
        create("small", { text: help }),
      ]);
    const workspace = create("div", { className: "blind-workspace" }, [
      create("header", { className: "blind-head" }, [
        create("div", { className: "blind-intro" }, [
          kicker,
          create("h1", { text: "你更想留下哪一段？" }),
          lead,
        ]),
        progress,
      ]),
      notice,
      cue,
      players,
      create("section", { className: "judgment-panel" }, [
        panelHead("这一组的选择", "单选"),
        outcomes,
        create("div", { className: "judgment-grid" }, [
          create("div", {}, [panelHead("哪些地方影响了你？", "可多选，也可以跳过"), reasons]),
          create("div", { className: "blind-notes" }, [panelHead("听感备注", "选填"), notes]),
        ]),
      ]),
    ]);
    const footer = create("footer", { className: "blind-footer" }, [
      create("div", { className: "blind-footer-inner" }, [
        create("div", { className: "blind-footer-nav" }, [previous, currentLabel, next]),
        create("div", {
          className: "shortcut-help",
          text: "空格 播放或暂停　 L / N 切换片段　 A / B 选择偏好　 ← / → 跳 5 秒",
        }),
        status,
        submit,
      ]),
    ]);
    main.replaceChildren(workspace, footer);
    submit.addEventListener("click", async () => {
      if (busy) return;
      const missing = responses.findIndex((item) => !item.outcome);
      if (missing >= 0) {
        go(missing);
        status.textContent = "第 " + (missing + 1) + " 组还没选，请听完再提交。";
        return;
      }
      stop();
      busy = true;
      workspace.inert = true;
      previous.disabled = next.disabled = submit.disabled = true;
      status.textContent = "正在保存这一轮…";
      try {
        const result = await api(data.response_url, {
          method: "POST",
          body: JSON.stringify({
            responses: responses.map((r) => ({ ...r, comment: r.comment || null })),
          }),
        });
        if (result.valid) {
          try {
            sessionStorage.removeItem(storageKey);
          } catch {}
          document.removeEventListener("keydown", shortcut);
          finished();
          main.querySelector("h1")?.scrollIntoView({ block: "center" });
          return;
        }
        showFailure(result.failures);
        status.textContent = "本轮尚未计入，请看上方说明。";
        notice.scrollIntoView({ block: "center" });
      } catch (error) {
        status.textContent = "提交失败，请稍后再试。";
        if (error.message.includes("already has a valid review")) {
          status.textContent = "这轮已在其他页面提交，请刷新查看。";
        }
      } finally {
        workspace.inert = false;
        busy = false;
        submit.disabled = false;
        updateSelection();
      }
    });
    function shortcut(event) {
      if (
        busy ||
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.target.closest?.("input,textarea,select,[contenteditable=true]") ||
        (event.key === " " && event.target.closest?.("button,a[href],summary"))
      )
        return;
      switch (event.key.toLowerCase()) {
        case " ":
          play(active);
          break;
        case "arrowleft":
        case "arrowright":
          active.prepare();
          active.audio.currentTime = Math.max(
            0,
            Math.min(
              active.audio.duration || active.length,
              active.audio.currentTime + (event.key === "ArrowLeft" ? -5 : 5)
            )
          );
          break;
        case "l":
        case "n": {
          const target = event.key.toLowerCase() === "l" ? a : b;
          if (target !== active && !active.audio.paused) play(target);
          else activate(target);
          break;
        }
        case "a":
        case "b":
          choose(event.key.toLowerCase());
          break;
        default:
          return;
      }
      event.preventDefault();
    }
    document.addEventListener("keydown", shortcut);
    renderTrial();
    setBusy(false);
  }

  async function boot() {
    try {
      if (bootstrap.page === "projects") await bootProjectList();
      else if (bootstrap.page === "blind") await bootBlind();
      else await bootWorkspace();
    } catch (error) {
      renderError(error);
    }
  }

  boot();
})();
