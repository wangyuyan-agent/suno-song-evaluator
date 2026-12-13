"use strict";

// 活动范围固定在当前录音。分离和预览都不创建听评任务。
const style = document.createElement("link");
style.rel = "stylesheet";
style.href =
  document.querySelector('meta[name="local-parts-style"]')?.content || "/ui/separation.css";
document.head.append(style);

window.openSeparation = ({
  url,
  span,
  cursor,
  launch,
  node,
  control,
  clock,
  add,
  readSaved,
  voice,
  engine,
}) => {
  const base = url.slice(0, -"/note-trace".length);
  const endpoint = base + "/local-parts";
  const dialog = node("dialog", "separation");
  const header = node("header", "separation-head");
  const canSplit = !!engine && span.end_s - span.start_s >= 0.5;
  const name = node("h2", "", readSaved ? "已存分谱" : canSplit ? "本机分谱" : "乐器分谱");
  const at = node("span", "separation-at");
  const back = control("part-action", "上一段", () =>
    show(Math.max(span.start_s, start - step), start)
  );
  const next = control("part-action", "下一段", () => show(end, Math.min(end + step, span.end_s)));
  const close = control("button", "关闭", () => dialog.close());
  const view = node("div", "separation-view");
  const status = node("p", "separation-status");
  status.setAttribute("role", "status");
  const step = 20;
  const long = !readSaved && canSplit && span.end_s - span.start_s > 30;
  let savedMode = !!readSaved;
  let start, end, controller, audio;
  dialog.setAttribute("aria-label", name.textContent);
  header.append(name, at);
  if (long) header.append(back, next);
  // 乐谱能归属的音符与音频分离的类别可能不同。两组声部不能按序号混用。
  if (readSaved && canSplit) {
    const switcher = control("part-action regroup", "本机分轨", () => {
      savedMode = !savedMode;
      voice = undefined;
      switcher.textContent = savedMode ? "本机分轨" : "返回已存分谱";
      name.textContent = savedMode ? "已存分谱" : "本机分谱";
      dialog.setAttribute("aria-label", name.textContent);
      show(span.start_s, span.end_s);
    });
    header.append(switcher);
  }
  header.append(close);
  dialog.append(header, view, status);
  document.body.append(dialog);
  const leave = () => dialog.close();
  window.addEventListener("popstate", leave);
  window.addEventListener("pagehide", leave);
  const clear = () => {
    controller?.abort();
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audio = null;
    }
    view.replaceChildren();
  };
  dialog.addEventListener(
    "close",
    () => {
      clear();
      window.removeEventListener("popstate", leave);
      window.removeEventListener("pagehide", leave);
      dialog.remove();
      if (launch.isConnected) launch.focus({ preventScroll: true });
    },
    { once: true }
  );
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const { left, top, right, bottom } = dialog.getBoundingClientRect();
    if (
      event.clientX < left ||
      event.clientX > right ||
      event.clientY < top ||
      event.clientY > bottom
    )
      dialog.close();
  });
  function mount(data) {
    const clip = { ...span, start_s: start, end_s: end, section: span.section || "原声选段" };
    audio = node("audio", "");
    audio.preload = "none";
    const original = audio;
    window.Notation.limitPlayback(audio, () => clip.end_s);
    const panel = window.Notation.listen({
      audio,
      span: clip,
      url,
      openParts: true,
      active: () => clip,
      inDialog: true,
      regionOnly: true,
      add: add ? (selection) => add(selection, (text) => { status.textContent = text; }) : null,
      initialVoice: voice,
      readParts: data ? () => data : null,
      play(_, from) {
        if (!original.hasAttribute("src")) original.src = base + "/audio";
        window.AudioPrep.cue(original, from);
        original.play().catch((error) => {
          if (error.name !== "AbortError" && audio === original)
            status.textContent = "暂时无法播放原录音。";
        });
      },
    });
    view.replaceChildren(audio, panel);
    if (data) window.AudioPrep.soon(original, () => {
      window.AudioPrep.prime(original, base + "/audio", clip.start_s);
    }, 5);
    status.textContent = data?.groups
      ? data.parts.length === 1
        ? "这段只分离出一个可听声部，暂时无法组合。可换一段试听，或导入独立分轨。"
        : "音符根据各轨的声音估计。乐器名称表示分离类别，微弱的声部可能省略。"
      : data
        ? "分谱按这句的原录音对齐，分离时可能串音。"
        : "可导入同一版的独立 WAV 或 MIDI 分轨，文件只在浏览器中处理。";
  }
  // 上一个面板关闭时，本机可能仍在计算。只在引擎忙时短暂等待，不排长队。
  async function separate(signal, wait) {
    const body = JSON.stringify({ start_s: start, end_s: end });
    const delays = [450, 900, 1800, 3000, 4000];
    for (let i = 0; ; i++) {
      const response = await fetch(endpoint, {
        signal,
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (response.status !== 429 || i === delays.length) return response;
      await response.body?.cancel();
      if (signal.aborted || !dialog.open) return;
      wait.lastChild.textContent = "正在等待上一段分离完成…";
      await new Promise((resolve) => {
        const timer = setTimeout(done, delays[i]);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
      if (signal.aborted || !dialog.open) return;
      wait.lastChild.textContent = "正在分离人声和乐器…";
    }
  }
  async function show(from, to) {
    clear();
    for (const el of document.querySelectorAll("audio")) if (!el.paused) el.pause();
    controller = new AbortController();
    const { signal } = controller;
    start = from - span.start_s < 0.5 ? span.start_s : from;
    end = span.end_s - to < 0.5 ? span.end_s : to;
    back.disabled = next.disabled = true;
    at.textContent = clock(start) + " – " + clock(end);
    if (!savedMode && !canSplit) {
      mount(null);
      return;
    }
    status.textContent = "仅处理所选片段，不上传录音。";
    dialog.scrollTop = 0;
    const wait = node(
      "div",
      "separation-wait",
      savedMode ? "正在读取已存分谱…" : "正在分离人声和乐器…"
    );
    wait.setAttribute("role", "status");
    wait.prepend(node("span", "spinner"));
    view.append(wait);
    try {
      if (savedMode) {
        const data = await readSaved();
        if (!dialog.open || signal.aborted) return;
        if (!data) {
          status.textContent = "录音与这份分谱的记录不一致，请重新核对。";
          view.replaceChildren();
          return;
        }
        mount(data);
        return;
      }
      const response = await separate(signal, wait);
      if (!response || !dialog.open || signal.aborted) return;
      const result = await response.json();
      if (!dialog.open || signal.aborted) return;
      if (!response.ok) {
        status.textContent = typeof result.detail === "string" ? result.detail : "请重新选择片段。";
        view.replaceChildren(control("part-action", "重新分离", () => show(start, end)));
        if ([422, 429, 503].includes(response.status))
          view.append(control("part-action", "改用本地分轨", () => mount(null)));
        return;
      }
      mount({
        ...result,
        groups: true,
        stemsUrl: endpoint + "/" + encodeURIComponent(result.id) + "/",
      });
    } catch {
      if (signal.aborted) return;
      view.replaceChildren(control("part-action", "重试", () => show(start, end)));
      status.textContent = savedMode
        ? "分谱暂时无法读取，请检查本机服务。"
        : "分离暂时不可用，请检查本机服务。";
    } finally {
      if (!signal.aborted) {
        back.disabled = start <= span.start_s;
        next.disabled = end >= span.end_s;
      }
    }
  }
  window.PartMixer.pauseCurrent();
  dialog.showModal();
  close.focus();
  const first = long
    ? Math.max(span.start_s, cursor > span.end_s - 0.5 ? span.end_s - step : cursor)
    : span.start_s;
  show(first, long ? Math.min(first + step, span.end_s) : span.end_s);
};
