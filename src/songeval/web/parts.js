"use strict";

// 声部分轨都在同一 AudioContext 时钟调度。原录音单独播放，不用静音原曲充当计时器。
(() => {
  let context, owner, suspendTimer;
  function audioContext() {
    clearTimeout(suspendTimer);
    if (!context || context.state === "closed") {
      const Protocol = window.AudioContext || window.webkitAudioContext;
      if (!Protocol) throw Error("当前浏览器不支持 Web Audio，请用支持的浏览器试听声部。");
      // 远程音轨按 32 kHz 无损分块。用原采样率解码，避免每块独立重采样的接缝。
      const options = { latencyHint: "interactive" };
      if (window.AudioPrep?.block) options.sampleRate = 32000;
      try {
        context = new Protocol(options);
      } catch (error) {
        if (!options.sampleRate || error.name !== "NotSupportedError") throw error;
        context = new Protocol({ latencyHint: "interactive" });
      }
    }
    return context;
  }

  document.addEventListener(
    "play",
    (e) => {
      if (owner && e.target instanceof HTMLMediaElement && !e.target.paused)
        owner.interrupt(e.target === owner.original);
    },
    true
  );
  window.addEventListener("pagehide", () => owner?.interrupt());

  // 各次 import 即使复用同一模块，也可能乱序完成。让先登记的预读先接管
  // 整谱请求，避免用户立刻点播放时又单独下载第一个声部块。
  let rendererReady;
  function loadRenderer() {
    if (!rendererReady) {
      const source = window.PartRenderer || import(document.querySelector('meta[name="part-renderer"]').content);
      rendererReady = Promise.resolve(source).catch((error) => {
        rendererReady = null;
        throw error;
      });
    }
    return rendererReady;
  }

  class PartMixer {
    static get streaming() {
      return !!(window.OfflineAudioContext || window.webkitOfflineAudioContext) &&
        typeof ReadableStream !== "undefined";
    }
    static stream(url, flac, controller) {
      return fetch(url, {
        signal: controller.signal, cache: "no-store", credentials: "same-origin",
        priority: "high", headers: { Accept: flac ? "audio/flac" : "audio/wav" },
      });
    }
    static preload(stemsUrl) {
      if (!window.AudioPrep?.enabled()) return;
      if (!window.PartRenderer) loadRenderer().catch(() => {});
      if (!stemsUrl || !this.streaming) return;
      // 已存分谱的路径由项目和任务唯一确定。与谱面并行取流，只有相同起点的谱可接管。
      const controller = new AbortController();
      const url = stemsUrl + "buffer?first=0&voice=0";
      const flac = !!document.createElement("audio").canPlayType("audio/flac");
      const stream = { controller };
      stream.response = this.stream(url, flac, controller).then((response) => {
        // 谱面挂载前已收到的字节也要计入传输用时。
        stream.headersAt = window.performance.now();
        return response;
      }, () => null);
      let pending = true;
      const change = () => { if (!window.AudioPrep.enabled()) cancel(); };
      const release = () => {
        pending = false;
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", change);
        navigator.connection?.removeEventListener?.("change", change);
        window.removeEventListener("pagehide", cancel);
      };
      const cancel = () => {
        if (!pending) return;
        release();
        controller.abort();
      };
      const timer = setTimeout(cancel, 15000);
      document.addEventListener("visibilitychange", change);
      navigator.connection?.addEventListener?.("change", change);
      window.addEventListener("pagehide", cancel);
      return {
        cancel,
        claim(path, codec) {
          if (!pending) return;
          if (path !== url || flac !== codec) return cancel();
          release();
          return stream;
        },
      };
    }
    static prepare() {
      // 从已存乐句的乐器名直接进入时，用户手势早于读取乐谱的异步请求。
      const ctx = audioContext();
      ctx.resume().catch(() => {});
      suspendTimer = setTimeout(() => {
        if (!owner?.running && ctx.state === "running") ctx.suspend().catch(() => {});
      }, 3000);
    }
    static pauseCurrent() {
      owner?.pause();
    }
    constructor({ progress, message, release, original }) {
      this.original = original;
      this.progress = progress;
      this.message = message;
      this.release = release;
      this.gains = new Map();
      this.revision = 0;
    }
    get running() {
      return !!this.job;
    }
    get loading() {
      return !!this.job && this.job.at == null;
    }
    get time() {
      if (!this.job) return null;
      const { at, from } = this.job;
      if (at == null) return from;
      const delta = Math.max(0, context.currentTime - at);
      return this.position(this.job, delta);
    }
    position({ from, loop, start, end, region }, delta) {
      if (!loop) return Math.min(end, from + delta);
      const a = region?.start_s ?? start, b = region?.end_s ?? end;
      return a + ((from - a + delta) % (b - a));
    }
    volume(index, value) {
      if (value === undefined) return this.gains.get(index) ?? 1;
      this.gains.set(index, value);
      this.job?.channels.get(index)?.level.gain.setTargetAtTime(value, context.currentTime, 0.01);
    }
    async prime(data, id, block, next = false) {
      const revision = this.revision;
      try {
        await loadRenderer();
        if (revision !== this.revision || !window.AudioPrep.enabled()) return;
        this.renderer ??= new window.PartRenderer(null, this);
        const head = this.renderer.prime(data, id, block);
        // 同一声部顺序取块，防止慢网下第二块抢占起播带宽。
        if (next && head && await head && revision === this.revision && window.AudioPrep.enabled())
          this.renderer.prime(data, id, block + 1);
      } catch {
        // 预取失败不阻塞试听。用户点击时按常规路径重试并显示具体错误。
      }
    }
    async prebuffer(data, span, first, voice, report, retry = false) {
      const revision = this.revision;
      try {
        await loadRenderer();
        if (revision !== this.revision || !window.AudioPrep.enabled()) return;
        this.renderer ??= new window.PartRenderer(null, this);
        await this.renderer.preload(data, span, first, voice, report, retry);
      } catch {
        if (revision === this.revision) report("error", 0);
      }
    }
    cancelBuffer() {
      if (this.running) return;
      this.revision++;
      if (this.renderer?.score?.state === "loading") {
        this.renderer.score.close();
        this.renderer.score = null;
      }
    }
    async start(data, indices, span, from, loop, region = null) {
      this.halt();
      if (owner && owner !== this) owner.interrupt();
      owner = this;
      const start = span.start_s,
        end = span.end_s;
      // 取流、解码和缓存始终相对原乐句，选段只限制播放时钟。
      if (!loop || !(region?.start_s >= start && region.end_s <= end && region.end_s > region.start_s))
        region = null;
      if (region && (from < region.start_s || from >= region.end_s)) from = region.start_s;
      const job = { data, indices, from, start, end, loop, region, at: null, channels: new Map() };
      this.job = job;
      this.progress(from);
      this.message("");
      try {
        const ctx = audioContext();
        const ready = ctx.resume();
        for (const media of document.querySelectorAll("audio")) if (!media.paused) media.pause();
        job.bus = ctx.createGain();
        job.bus.gain.value = data.files ? 1 / Math.sqrt(indices.length) : 1;
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -1.5;
        limiter.knee.value = 1;
        limiter.ratio.value = 16;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.12;
        job.bus.connect(limiter).connect(ctx.destination);
        job.limiter = limiter;
        job.hint = setTimeout(() => {
          if (this.job === job && this.loading)
            this.message(
              data.files ? "正在准备本地声部…" :
                this.renderer?.score?.state === "loading"
                  ? "正在预缓冲，稍后自动播放…"
                  : "正在准备声部，首次分离需要几秒…"
            );
        }, 160);
        // 先在用户手势里解锁 Web Audio。渲染器下载期间仍能取消或换轨。
        await Promise.all([ready, loadRenderer()]);
        if (this.job !== job) return;
        if (this.renderer && !this.renderer.context) this.renderer.context = ctx;
        if (!this.renderer || this.renderer.context !== ctx) {
          this.renderer?.reset();
          this.renderer = new window.PartRenderer(ctx, this);
        }
        const { lo, hi, block } = this.renderer.chunk(job, from);
        const buffers = await Promise.all(
          indices.map((i) => this.renderer.buffer(job, i, block, lo, hi))
        );
        if (this.renderer?.score?.data === data) await this.renderer.score.prepare(job, from);
        if (this.job !== job) return;
        clearTimeout(job.hint);
        this.message("");
        job.at = ctx.currentTime + (this.renderer.score?.state === "ready" ? 0.012 : 0.022);
        indices.forEach((id, k) => this.renderer.attach(job, id, from, 0, buffers[k]));
        this.progress(from);
        if (!loop) this.finish(job);
      } catch (error) {
        this.fail(job, error);
      }
    }
    finish(job) {
      if (this.job !== job) return;
      const left = job.at + job.end - job.from - context.currentTime;
      if (left > 0.004) job.timer = setTimeout(() => this.finish(job), left * 1000);
      else {
        this.halt();
        this.progress(job.end);
      }
    }
    switchVoices(indices, t) {
      return this.renderer?.switchVoices(indices, t) ?? false;
    }
    fail(job, error) {
      if (this.job !== job) return;
      this.pause();
      this.message(
        error.name === "NotAllowedError"
          ? "浏览器阻止了声音，请再点一次播放。"
          : error instanceof TypeError || error.name === "EncodingError"
            ? "未能载入声部。请检查本地服务后重试。"
            : error.message,
        true
      );
    }
    halt() {
      const job = this.job;
      this.job = null;
      if (!job) return;
      clearTimeout(job.timer);
      clearTimeout(job.hint);
      if (job.bus) {
        for (const channel of job.channels.values()) this.renderer.detach(job, channel);
        setTimeout(() => {
          job.bus.disconnect();
          job.limiter?.disconnect();
        }, 36);
        clearTimeout(suspendTimer);
        suspendTimer = setTimeout(() => {
          if (!owner?.running && context?.state === "running") context.suspend().catch(() => {});
        }, 400);
      }
    }
    pause() {
      const t = this.time;
      this.halt();
      this.message("");
      if (t != null) this.progress(t);
    }
    interrupt(sameRecording = false) {
      this.pause();
      // 来回比对原声时复用已解码的选段和音量。换到另一首、另一张谱或离开时释放。
      if (sameRecording) this.renderer?.closeWorker();
      else this.reset();
      this.release();
    }
    reset() {
      this.revision++;
      this.halt();
      if (owner === this) owner = null;
      this.renderer?.reset();
      this.renderer = null;
      this.gains.clear();
      this.message("");
    }
  }
  window.PartMixer = PartMixer;
})();

// 总览、复核、参考段和听评室复用同一份索引。只对齐同一条录音、当前可见区间内的乐句。
window.createPartLibrary = (projectId, records, api) => {
  const base = "/projects/" + encodeURIComponent(projectId) + "/astra/jobs/";
  const cache = new Map();
  const path = (id) => base + encodeURIComponent(id);
  const same = (a, b) =>
    !!a &&
    !!b &&
    a.artifact_id === b.artifact_id &&
    Math.abs(a.start_s - b.start_s) < 0.0001 &&
    Math.abs(a.end_s - b.end_s) < 0.0001;
  const list = (span) =>
    records()
      .filter((row) => row.mode === "parts" && row.state === "succeeded")
      // 列表是摘要。刚完成的任务只有完整结果，返回听评时也应马上能用。
      .map((row) =>
        row.result
          ? {
              ...row,
              excerpt: row.result.excerpts?.[0] || row.spec?.excerpts?.[0],
              instruments: row.result.parts?.map((part) => part.name),
            }
          : row
      )
      .filter((row) => {
        const clip = row.excerpt;
        return (
          row.instruments?.length &&
          clip?.end_s > clip?.start_s &&
          clip.artifact_id === span.artifact_id &&
          clip.start_s >= span.start_s - 0.0001 &&
          clip.end_s <= span.end_s + 0.0001
        );
      })
      .sort((a, b) => a.excerpt.start_s - b.excerpt.start_s);
  const exact = (span) => list(span).find((row) => same(row.excerpt, span));
  const result = async (id) => {
    const known = records().find((row) => row.id === id)?.result;
    if (known) return known;
    if (!cache.has(id)) {
      cache.set(
        id,
        api(path(id))
          .then((row) => row.result)
          .catch((error) => {
            cache.delete(id);
            throw error;
          })
      );
    }
    return cache.get(id);
  };
  async function read(span, parent, stored = exact(span)) {
    if (!stored || !same(stored.excerpt, span)) return null;
    const data = await result(stored.id);
    if (
      !same(data?.excerpts?.[0], span) ||
      !data.parts?.length ||
      data.parts.length !== stored.instruments?.length ||
      data.parts.some((part, index) => part.name !== stored.instruments[index])
    )
      return null;
    if (parent) {
      const review =
        parent.mode === "production" ? await result(parent.result.review_id) : parent.result;
      const digest = review?.audio_sha256?.[span.artifact_id];
      if (!digest || digest !== data.audio_sha256?.[span.artifact_id]) return null;
    }
    return {
      ...data,
      stemsUrl: path(stored.id) + "/parts/",
      midiUrl: path(stored.id) + "/parts.mid",
    };
  }
  return { list, exact, read };
};

// 多面板共享脚本和样式。等样式可用后再放入画布，避免弱网下每一轨先占 150px。
const partViews = new Map();
function loadPartView(name, url) {
  if (partViews.has(url)) return partViews.get(url);
  const style = document.createElement("link");
  style.rel = "stylesheet";
  style.href = document.querySelector('meta[name="part-' + name + '-style"]').content;
  const styled = new Promise((resolve, reject) => {
    style.onload = resolve;
    style.onerror = reject;
    document.head.append(style);
  });
  const ready = Promise.all([import(url), styled]).then(([module]) => module)
    .catch((error) => {
      style.remove();
      partViews.delete(url);
      throw error;
    });
  partViews.set(url, ready);
  return ready;
}

// 选中声部时，谱面和试听使用同一组轨道。返回原曲后沿用乐句时间。
window.createPartControls = ({
  host,
  settings,
  getSpan,
  getCursor,
  getLoop,
  getRegion,
  setRegion,
  clearRegion,
  placeTake,
  locate,
  seek,
  toggle,
  progress,
  changed,
  node,
  control,
  clock,
  pitchName,
}) => {
  const rail = node("div", "part-controls");
  const tabs = node("div", "part-tabs");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "谱面视图");
  const overview = control("part-tab", "总谱", () => choose(false));
  const separated = control("part-tab", "乐器分谱", () => choose(true));
  separated.setAttribute("aria-label", "乐器分谱");
  tabs.append(overview, separated);
  const choices = node("div", "part-choices");
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "乐器与人声");
  const feedback = node("div", "part-feedback");
  feedback.setAttribute("role", "status");
  const levels = node("details", "part-levels");
  const levelBody = node("div", "part-faders");
  levels.append(node("summary", "", "声部音量"), levelBody);
  const source = node("span", "part-source");
  const buffering = node("span", "part-buffer");
  const bufferLabel = node("span", "part-buffer-label");
  const retryBuffer = control("part-action", "重试缓冲", () => ensureBuffer(true));
  buffering.append(bufferLabel, retryBuffer);
  buffering.hidden = true;
  const tools = node("div", "part-tools");
  const reasons = node("details", "part-reasons");
  const summary = node("summary", "", "听辨依据");
  const detail = node("div", "part-info");
  reasons.append(summary, detail);
  const area = node("div", "part-area");
  const notice = node("div", "part-notice");
  notice.setAttribute("role", "status");
  const settingsPanel = node("details", "part-load");
  settingsPanel.append(node("summary", "", "导入分轨"));
  const importBlock = node("div", "part-import");
  const offset = node("select", "part-offset");
  offset.setAttribute("aria-label", "分轨起点");
  for (const [value, label] of [
    ["song", "与原曲从零秒对齐"],
    ["phrase", "从本句开头对齐"],
  ]) {
    const o = node("option", "", label);
    o.value = value;
    offset.append(o);
  }
  const input = node("input", "part-input");
  input.type = "file";
  input.multiple = true;
  input.accept = ".mid,.midi,.wav";
  input.setAttribute("aria-label", "选择本地 MIDI 或 WAV 分轨");
  const selectFiles = control("part-file-button", "选择分轨文件", () => input.click());
  const clear = control("part-action", "移除本地分轨", () => {
    stopImport();
    resetAudio();
    local = null;
    settingsPanel.open = false;
    render();
    changed();
  });
  importBlock.append(
    node(
      "span",
      "",
      "选择同一版的独立 WAV，可听到每轨原声，包括人声。MIDI 按音符合成试听。文件只在浏览器里读取，不上传。"
    ),
    offset,
    input,
    selectFiles,
    clear
  );
  settingsPanel.append(importBlock);
  const save = node("a", "part-save", "下载 MIDI");
  save.title = "保存当前所选声部，从本句开头计时，音色由播放软件决定";
  const engine = document.querySelector('meta[name="local-parts"]')?.content;
  function open(launch, clip, row, voice) {
    window.Notation.openParts({
      launch,
      span: row ? { ...clip, section: getSpan().section } : clip,
      url: settings.url,
      voice,
      cursor: row ? clip.start_s : getCursor(),
      add: settings.add,
      readSaved: row ? () => settings.library.read(clip, settings.parent, row) : null,
      error: (text) => message(text, true),
    });
  }
  const regroup = control("part-action regroup", "本机分轨", () => open(regroup, getSpan()));
  regroup.title = "用本机模型重新分组，试听未记入这份分谱的声部。保留已存分谱。";
  regroup.setAttribute("aria-haspopup", "dialog");
  tools.append(source, reasons, regroup, save, settingsPanel);
  rail.append(tabs, buffering, tools, choices);
  const mapHost = node("div", "part-map-host");
  const fretHost = node("section", "fret-guide");
  fretHost.hidden = true;
  fretHost.setAttribute("aria-label", "跟奏指板");
  const fretUrl = document.querySelector('meta[name="part-frets"]')?.content;
  let fretModule, fretGuide, fretPending, fretOpen = false;
  const fretButton = control("part-mode part-fret-toggle", "指板跟奏", () => {
    fretOpen = !fretOpen;
    syncFrets();
    changed();
  });
  fretButton.hidden = true;
  const mapUrl = document.querySelector('meta[name="part-timeline"]')?.content;
  let timeline, mapOpen, loadingMap, lineStart, lineEnd;
  const mapButton = control("part-mode part-map-toggle", "声部时间轴", () => {
    mapOpen = !mapOpen;
    syncMap();
  });
  area.append(rail, feedback, notice, mapHost);
  let split = false,
    combine = false,
    mixer,
    model = null,
    local = null,
    worker,
    loading = false,
    loadingError = "",
    revision = 0;
  const selected = new Set();
  const active = () => local || model;
  const displayed = () =>
    split
      ? (active()?.parts || [])
          .map((p, index) => ({ ...p, index }))
          .filter((p) => !selected.size || selected.has(p.index))
      : [];
  function choose(value) {
    if (value === split) return;
    split = value;
    if (!value) {
      clearRegion();
      reasons.open = false;
      settingsPanel.open = false;
      if (selected.size) return original(mixer?.running);
    }
    render();
    changed();
  }
  function downloadLink() {
    save.hidden = !split || !!local || !model?.parts?.length || !model.midiUrl;
    if (save.hidden) {
      save.removeAttribute("href");
      return;
    }
    const query = Array.from(selected, (i) => "part=" + i).join("&");
    save.href = model.midiUrl + (query ? "?" + query : "");
    save.download = "";
  }
  function message(text, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("error", error);
  }
  function resetAudio() {
    fretHost.replaceChildren();
    fretHost.hidden = true;
    fretGuide = null;
    fretOpen = false;
    clearRegion();
    timeline?.dispose();
    timeline = null;
    selected.clear();
    combine = false;
    levels.open = false;
    levelBody.replaceChildren();
    mixer?.reset();
    message("");
  }
  function player() {
    if (!mixer) {
      mixer = new window.PartMixer({
        original: settings.audio,
        progress(t) {
          updateSource();
          progress(t);
        },
        message,
        release() {
          if (!mixer.renderer?.score) buffering.hidden = true;
          if (!selected.size) return;
          selected.clear();
          levels.open = false;
          mark();
          changed();
        },
      });
    }
    return mixer;
  }
  const cursor = () => mixer?.time ?? getCursor();
  const prep = window.AudioPrep;
  const canStream = window.PartMixer.streaming;
  function syncFrets() {
    const tracks = displayed();
    const candidates = fretModule ? tracks.filter(fretModule.instrument) : [];
    fretButton.hidden = !candidates.length;
    fretButton.textContent = !candidates.length || candidates.length > 1 ? "指板跟奏"
      : fretModule.instrument(candidates[0]).name + "跟奏";
    fretButton.setAttribute("aria-pressed", String(fretOpen && !!candidates.length));
    fretHost.hidden = !fretOpen || !candidates.length;
    if (!fretModule && !fretPending && fretUrl && tracks.some((part) =>
      /吉他|贝斯|贝司|guitar|bass|\bgtr\b/i.test([part.name, part.staffName, part.instrument].join(" "))
    )) {
      fretPending = true;
      loadPartView("frets", fretUrl).then((module) => {
        fretModule = module;
        if (host.isConnected) syncFrets();
      }, () => { fretPending = false; });
    }
    if (fretHost.hidden) return;
    fretGuide ??= fretModule.createGuide({
      host: fretHost, node, control, pitchName, changed, cursor, getRegion, locate,
    });
    fretGuide.bind(candidates);
  }
  // 仅在有实际声部时载入。时间轴读取同一份谱和已解码的音频，不单独取流。
  function syncMap() {
    const data = active();
    mapButton.hidden = !mapUrl || !split || !data?.parts.length;
    if (!mapButton.hidden && mapOpen == null)
      mapOpen = data.parts.length <= 4 && host.clientWidth >= 760 && window.innerHeight >= 800;
    mapHost.hidden = mapButton.hidden || !mapOpen;
    mapButton.setAttribute("aria-expanded", String(!mapHost.hidden));
    placeTake(mapHost.hidden ? null : timeline?.actions);
    if (mapButton.hidden) return;
    if (!timeline && !loadingMap) {
      loadingMap = true;
      loadPartView("timeline", mapUrl).then(({ createTimeline }) => {
        loadingMap = false;
        if (!host.isConnected || !split || !active()?.parts.length) return;
        if (mapOpen) {
          timeline = createTimeline({
            host: mapHost, span: getSpan(), parts: active().parts, clock, node, control,
            getRegion, setRegion, locate, cursor, seek, toggle, select: (i) => select(i, null),
          });
          syncMap();
        }
      }, () => {
        loadingMap = false;
        if (host.isConnected && !mapHost.hidden)
          mapHost.textContent = "时间轴暂时不可用，仍可点谱面试听。";
      });
    }
    if (mapHost.hidden || !timeline) return;
    timeline.mark(selected);
    timeline.region();
    timeline.paint(cursor(), lineStart, lineEnd);
    const score = mixer?.renderer?.score;
    if (score?.state === "ready") timeline.envelope(score.tracks);
  }
  function showBuffer(state, percent) {
    const count = active().parts.length;
    if (state === "ready" && !mapHost.hidden) timeline?.envelope(mixer.renderer.score.tracks);
    if (settings.prepareOriginal && (state === "ready" || state === "error") &&
        state !== buffering.dataset.state) prep.soon(host, settings.prepareOriginal);
    buffering.hidden = !split;
    buffering.dataset.state = state;
    buffering.style.setProperty("--loaded", percent + "%");
    retryBuffer.hidden = state !== "error";
    // 只播报最终结果，避免辅助阅读器逐块打断音乐。
    bufferLabel.setAttribute("aria-live", state === "loading" ? "off" : "polite");
    bufferLabel.textContent = state === "ready"
      ? count + " 轨已就绪"
      : state === "loading" ? "缓冲 " + percent + "%" : "按需播放";
    buffering.title = state === "ready"
      ? "本段所有声部均已缓冲，可直接切换、合听或循环"
      : state === "loading" ? "正在准备本段的全部声部，可先点选试听"
      : state === "error" ? "整段缓冲中断，仍可点选试听"
      : "当前网络或浏览器下，点选时载入声部";
  }
  function ensureBuffer(retry = false) {
    const data = active();
    if (!split || !prep?.block || !data?.stemsUrl || !data.parts.length) {
      buffering.hidden = true;
      if (!split) mixer?.cancelBuffer();
      return;
    }
    const score = mixer?.renderer?.score;
    if (score?.state === "ready") return showBuffer("ready", 100);
    if (!canStream || !prep.enabled()) {
      if (!mixer?.running) mixer?.cancelBuffer();
      showBuffer("idle", 0);
      return;
    }
    if (score?.state === "loading")
      return showBuffer("loading", Math.floor(100 * score.received / (score.total * score.count)));
    if (score?.state === "error" && !retry) return showBuffer("error", 0);
    const span = getSpan();
    const voice = selected.values().next().value ?? settings.initialVoice ?? 0;
    const part = data.parts[voice] || data.parts[0];
    const entry = part.entry_s ?? part.notes?.[0]?.start_s ?? span.start_s;
    let t = cursor();
    if (t >= span.end_s - 0.035 || t < span.start_s) t = span.start_s;
    if ((selected.size || settings.initialVoice != null) &&
        !combine && !mixer?.running && entry > t + 0.5) t = Math.max(span.start_s, entry - 0.18);
    const first = Math.floor((t - span.start_s + 1e-6) / prep.block);
    showBuffer("loading", 0);
    player().prebuffer(data, span, first, data.parts.indexOf(part), (state, percent) => {
      if (data === active() && host.isConnected) showBuffer(state, percent);
    }, retry);
  }
  function connectionChanged() {
    if (split && host.isConnected) ensureBuffer();
  }
  function releaseBuffer() {
    if (mixer?.renderer?.score) {
      mixer.reset();
      buffering.hidden = true;
    }
  }
  if (prep?.block) {
    document.addEventListener("visibilitychange", connectionChanged);
    navigator.connection?.addEventListener?.("change", connectionChanged);
    window.addEventListener("pagehide", releaseBuffer);
    window.addEventListener("pageshow", connectionChanged);
  }
  function play(t = getCursor(), loop = getLoop()) {
    if (!selected.size) return;
    const span = getSpan();
    // 原来由听评室底栏或总览控制的播放必须停止，不能只把原声隐藏。
    settings.audio.pause();
    if (settings.audio.hasAttribute("src")) settings.stopOriginal?.();
    player().start(active(), Array.from(selected), span, t, loop, getRegion());
  }
  function original(resume = true) {
    const t = cursor(),
      span = getSpan();
    mixer?.pause();
    selected.clear();
    levels.open = false;
    render();
    changed();
    if (resume) {
      const range = getRegion() ?? span;
      settings.play(span, t < range.start_s || t >= range.end_s - 0.035 ? range.start_s : t);
    }
  }
  function focusAfter(key) {
    if (key) choices.querySelector('[data-key="' + key + '"]')?.focus({ preventScroll: true });
  }
  function mode(multi) {
    if (combine === multi) return;
    combine = multi;
    if (!multi && selected.size > 1) {
      const last = Array.from(selected).at(-1);
      return listen([last], "solo", !!mixer?.running);
    }
    mark();
  }
  function select(i, focus = String(i)) {
    if (combine) {
      const next = new Set(selected);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      listen([...next], focus);
    } else if (selected.has(i) && mixer?.running) {
      mixer.pause();
    } else listen([i], focus);
  }
  function listen(indices, focus, resume = true) {
    const before = split;
    const running = mixer?.running || !settings.audio.paused;
    const span = getSpan();
    let t = cursor();
    split = true;
    selected.clear();
    indices.forEach((i) => selected.add(i));
    if (!indices.length) {
      mixer?.pause();
      levels.open = false;
    } else {
      const range = getRegion() ?? span;
      if (t >= range.end_s || t < range.start_s || (!getLoop() && t >= span.end_s - 0.035))
        t = range.start_s;
      const tracks = indices.map((i) => active().parts[i]);
      // 播放中换轨要保持同一时间点。只在首次独听或暂停后定位到乐器入口。
      if (!running && !getRegion() && tracks.every((p) => p.entry_s != null || (p.fileIndex == null && p.notes.length))) {
        const first = Math.min(...tracks.map((p) => p.entry_s ?? p.notes[0].start_s));
        const solo = !combine && tracks.length === 1;
        const passed =
          solo &&
          (tracks[0].release_s != null
            ? tracks[0].release_s <= t
            : tracks[0].notes.every((n) => n.end_s <= t));
        if (passed || (solo && first > t + 0.5) || t === span.start_s)
          t = Math.max(span.start_s, first - 0.18);
      }
      if (resume) {
        if (!mixer?.renderer?.score) ensureBuffer();
        if (!mixer?.switchVoices(indices, t)) play(t);
      } else progress(t);
    }
    if (before) mark();
    else render();
    focusAfter(focus);
    changed();
  }
  function faders() {
    levelBody.replaceChildren();
    if (!levels.open || !selected.size) return;
    for (const i of Array.from(selected).sort((a, b) => a - b)) {
      const name = active().parts[i].name;
      const row = node("label", "part-fader");
      row.dataset.voice = i % 6;
      const input = node("input", "");
      input.type = "range";
      input.min = 0;
      input.max = 100;
      input.step = 1;
      input.value = String(Math.round(player().volume(i) * 100));
      input.style.setProperty("--fader-fill", input.value + "%");
      input.setAttribute("aria-label", name + "音量");
      const value = node("output", "", input.value + "%");
      input.addEventListener("input", () => {
        value.value = input.value + "%";
        input.style.setProperty("--fader-fill", input.value + "%");
        player().volume(i, Number(input.value) / 100);
      });
      row.append(node("span", "", name), input, value);
      levelBody.append(row);
    }
  }
  levels.addEventListener("toggle", faders);
  function audioSource() {
    return model?.method === "demucs"
      ? "Demucs 本机分离"
      : model?.method === "score"
        ? "乐谱引导分离"
        : "混音分离估计";
  }
  function updateSource() {
    if (!local && model)
      source.textContent =
        selected.size || model.groups ? audioSource() + " · 可能串音" : "混音听辨";
  }
  function mark() {
    downloadLink();
    timeline?.mark(selected);
    syncFrets();
    choices.dataset.mode = combine ? "multi" : "solo";
    for (const b of choices.querySelectorAll("button[data-key]")) {
      const key = b.dataset.key;
      const pressed =
        key === "solo"
          ? !combine
          : key === "multi"
            ? combine
            : key === "original"
              ? !selected.size
              : key === "backing"
                ? null
                : selected.has(Number(key));
      if (pressed !== null) b.setAttribute("aria-pressed", String(pressed));
    }
    const a = choices.querySelector(".part-caption");
    if (a) a.textContent = combine ? "点选要合听的声部" : "点名称独听";
    levels.hidden = !selected.size;
    updateSource();
    if (!selected.size) levels.open = false;
    faders();
  }
  function instrumentList(data) {
    const all = data.parts;
    const option = (key, text, action, cls = "part-choice") => {
      const item = control(cls, text, action);
      item.dataset.key = key;
      return item;
    };
    const modes = node("div", "part-modes");
    modes.setAttribute("role", "group");
    modes.setAttribute("aria-label", "声部试听方式");
    if (all.length > 1) {
      modes.append(
        option("solo", "独听", () => mode(false), "part-mode"),
        option("multi", "组合", () => mode(true), "part-mode")
      );
      choices.append(modes);
    }
    const full = option("original", "原曲", () => {
      if (!selected.size && !settings.audio.paused) settings.audio.pause();
      else {
        original();
        focusAfter("original");
      }
    });
    full.title = "回到原曲，合看全部声部";
    if (settings.prepareOriginal) prep.intent(full, settings.prepareOriginal);
    choices.append(full);
    const backing = [];
    all.forEach((part, index) => {
      const item = option(String(index), part.name, () => select(index));
      item.dataset.index = index;
      if (!canStream && prep?.block && data.stemsUrl && split) {
        const warm = (next = false) => {
          if (active() !== data || !split) return;
          const { start_s, end_s } = getSpan();
          const entry = part.entry_s ?? part.notes?.[0]?.start_s ?? start_s;
          let t = cursor();
          if (t >= end_s - 0.035 || t < start_s) t = start_s;
          if (!combine && entry > t + 0.5) t = Math.max(start_s, entry - 0.18);
          const block = Math.floor((t - start_s + 1e-6) / prep.block);
          const more = next && start_s + (block + 1) * prep.block < end_s - 1e-6;
          player().prime(data, index, block, more);
        };
        // 旧浏览器保留指向时预读，不创建额外播放上下文。
        prep.intent(item, () => warm(true));
      }
      item.dataset.voice = index % 6;
      const category =
        !local &&
        /^(?:低音|中音|高音)?(?:拨弦|弹拨|拉弦|弦乐|管乐|木管|铜管|键盘|打击)(?:声部|乐器|组)?$/.test(
          part.name
        );
      const note = local
        ? part.instrument
        : category
          ? "具体乐器待确认"
          : part.confidence === "medium"
            ? "待确认"
            : "";
      if (note && note !== part.name && note !== "GM · " + part.name) {
        item.append(node("small", "part-qualification", note));
        item.setAttribute("aria-label", part.name);
        item.setAttribute("aria-description", note);
      }
      if (
        !/唱|[人男女童]声|和声|和音|哼鸣|vocal|choir|voice|合声|\bvox\b/i.test(
          part.name + " " + (part.instrument || "")
        )
      )
        backing.push(index);
      item.title = ["试听" + part.name, note, part.timbre].filter(Boolean).join(" · ");
      choices.append(item);
    });
    if (backing.length && backing.length < all.length) {
      const button = option(
        "backing",
        "只听伴奏",
        () => {
          combine = true;
          listen(backing, "backing");
        },
        "part-backing"
      );
      button.title = "选中已列出的器乐声部，略去人声";
      choices.append(button);
    }
    choices.append(node("span", "part-caption"), fretButton, mapButton, levels);
    mark();
  }
  function render() {
    overview.setAttribute("aria-pressed", String(!split));
    separated.setAttribute("aria-pressed", String(split));
    const data = active();
    const count = data?.parts.length || 0;
    const saved = !count && !settings.inDialog ? settings.library?.list(getSpan()) || [] : [];
    separated.dataset.count = count || (saved.length ? saved.length + " 段" : "");
    choices.hidden = !count;
    choices.replaceChildren();
    if (count) instrumentList(data);
    ensureBuffer();
    syncMap();
    source.textContent = data ? (local ? "本地分轨" : "混音听辨") : "";
    updateSource();
    source.hidden = !data;
    reasons.hidden = !model || !!local || !!model.groups;
    regroup.hidden = !engine || settings.inDialog || !count || !!local || !model || !!model.groups;
    clear.hidden = !local;
    downloadLink();
    if (model && !model.groups) {
      detail.replaceChildren(
        ...model.parts.map((p) => {
          const line = node("p", "");
          line.append(
            node(
              "strong",
              "",
              p.name + " · " + (p.confidence === "high" ? "把握较高" : "把握中等")
            ),
            document.createTextNode(p.timbre)
          );
          return line;
        }),
        node("p", "", model.uncertainty),
        node(
          "p",
          "",
          "试听从这段混音里估计各声部，重叠的音高、混响和呼吸可能串入别的轨。导入独立 WAV 可直接听每条原轨。"
        ),
        model.parts.length
          ? node("p", "", "MIDI 保存当前显示的声部，从本句开头计时。回放音色由播放软件决定。")
          : node("span", "")
      );
    }
    notice.replaceChildren();
    if (split && !count && settings.inDialog && !loading && !model && !local) {
      notice.append("未加载独立声部，当前仍显示混音总谱。");
    } else if (split && !count && !settings.inDialog) {
      const span = getSpan();
      const long = span.end_s - span.start_s > 30;
      if (!loading && saved.length) {
        const rows = node("div", "saved-parts");
        rows.append(
          node("strong", "", "已存乐句"),
          node("span", "", "点乐器或人声独听，点时间看分谱")
        );
        for (const row of saved) {
          const { excerpt, instruments } = row;
          const span = node("div", "saved-part");
          const time = control(
            "saved-time",
            clock(excerpt.start_s) + " – " + clock(excerpt.end_s),
            () => open(time, excerpt, row)
          );
          time.title = "打开这句的乐器分谱";
          time.setAttribute("aria-haspopup", "dialog");
          span.append(time);
          instruments.forEach((name, i) => {
            const part = control("part-choice", name, () => open(part, excerpt, row, i));
            part.dataset.voice = i % 6;
            part.title = "独听" + name + " · " + time.textContent;
            part.setAttribute("aria-label", part.title);
            part.setAttribute("aria-haspopup", "dialog");
            span.append(part);
          });
          const link = node("a", "saved-link", "听评室 ↗");
          link.href = "?view=astra&job=" + encodeURIComponent(row.id);
          link.target = "_blank";
          link.rel = "noopener";
          link.title = "在新标签页看这份分谱";
          span.append(link);
          rows.append(span);
        }
        notice.append(rows);
      }
      if (
        engine &&
        !loading &&
        span.end_s - span.start_s >= 0.5 &&
        settings.url?.endsWith("/note-trace")
      ) {
        const launch = control(
          "button primary",
          long ? "本机分离 · 从游标起 20 秒" : "本机分离这段",
          () => open(launch, span)
        );
        launch.setAttribute("aria-haspopup", "dialog");
        notice.append(launch, node("span", "", "仅在本机处理，不消耗额度。"));
      }
      if (loading) notice.append("正在读取分谱…");
      else if (loadingError)
        notice.append(
          loadingError,
          control("part-action", "重试读取", () => refresh(true))
        );
      else if (model) notice.append("这个乐句没有能可靠归属的音符，保留总谱。", model.uncertainty);
      else if (settings.requestParts && span.end_s - span.start_s >= 0.5) {
        const ask = control("part-action", "预览分谱用量", async () => {
          settings.audio.pause();
          const start = long
            ? Math.min(Math.max(span.start_s, getCursor()), span.end_s - 0.5)
            : span.start_s;
          const clip = {
            artifact_id: span.artifact_id,
            start_s: start,
            end_s: long ? Math.min(span.end_s, start + 20) : span.end_s,
          };
          if (document.fullscreenElement === host) await document.exitFullscreen();
          settings.requestParts(clip, ask);
        });
        notice.append(
          node(
            "span",
            "",
            long
              ? "从游标起听辨最多 20 秒。先核对选段，再确认是否发送给 Astra。"
              : "Astra 可听辨这段 " +
                  (span.end_s - span.start_s).toFixed(1) +
                  " 秒的混音。确认前不会外发。"
          ),
          ask
        );
      } else if (!engine && !saved.length)
        notice.append("可导入同一版的独立分轨。当前仍显示混音总谱。");
    }
  }
  async function refresh(keepSplit = false) {
    const ticket = ++revision;
    stopImport();
    resetAudio();
    const span = getSpan();
    model = null;
    local = null;
    loadingError = "";
    split = keepSplit;
    reasons.open = false;
    settingsPanel.open = false;
    offset.value = "song";
    loading = !!settings.readParts;
    render();
    if (!settings.readParts) return;
    try {
      const record = await settings.readParts(span);
      if (ticket !== revision || !host.isConnected) return;
      model = record;
    } catch {
      if (ticket !== revision || !host.isConnected) return;
      loadingError = "未能读取已保存的分谱。";
    }
    if (ticket !== revision || !host.isConnected) return;
    loading = false;
    render();
    if (split) changed();
    if (model?.parts?.[settings.initialVoice]) select(settings.initialVoice);
  }
  function stopImport() {
    worker?.terminate();
    worker = null;
    offset.disabled = false;
    selectFiles.disabled = false;
    selectFiles.textContent = "选择分轨文件";
    input.value = "";
  }
  input.addEventListener("change", () => {
    const files = Array.from(input.files);
    if (!files.length) return;
    stopImport();
    const span = getSpan();
    const start = span.start_s,
      end = span.end_s,
      fileStart = offset.value === "phrase" ? start : 0;
    const fail = (msg) => {
      stopImport();
      notice.textContent = msg;
    };
    if (files.length > 12) return fail("一次最多选择 12 个分轨文件。");
    try {
      worker = new Worker("/ui/stems.js");
      offset.disabled = true;
      selectFiles.disabled = true;
      selectFiles.textContent = "正在读谱…";
      worker.onmessage = ({ data }) => {
        if (data.error) return fail(data.error);
        stopImport();
        resetAudio();
        local = { ...data, files, offset: fileStart };
        settingsPanel.open = false;
        split = true;
        render();
        changed();
        if (data.warning) notice.textContent = data.warning;
      };
      worker.onerror = () => fail("浏览器未能读取分轨，请检查文件或重新选择。");
      worker.postMessage({ files, start, end, offset: fileStart });
    } catch {
      fail("当前浏览器无法在本地处理这些分轨。");
    }
  });
  reasons.addEventListener("toggle", () => {
    if (reasons.open) settingsPanel.open = false;
  });
  settingsPanel.addEventListener("toggle", () => {
    if (settingsPanel.open) reasons.open = false;
  });
  function legend() {
    if (!active()?.parts.length) return "混音音高估计 · 按秒排布，点音符听原声";
    if (!selected.size) return (split ? "合看分谱" : "总谱") + " · 播放原曲，点乐器或人声独听";
    const parts = Array.from(selected, (i) => active().parts[i]);
    const kinds = local
      ? Array.from(
          new Set(parts.map((p) => (p.fileIndex != null ? "WAV 原轨" : "MIDI 合成")))
        ).join(" + ")
      : audioSource() + " · 可能串音";
    return (
      (parts.length === 1 ? "独听 " + parts[0].name : parts.length + " 个声部合听") + " · " + kinds
    );
  }
  return {
    area,
    fretHost,
    get frets() {
      return fretHost.hidden ? null : fretGuide;
    },
    refresh,
    displayed,
    paint(t, from, to, running) {
      if (!fretHost.hidden && fretGuide) {
        const audible = !selected.size || (!mixer?.loading && mixer?.volume(fretGuide.index) > 0);
        fretGuide.motion(t, running && audible);
      }
      lineStart = from;
      lineEnd = to;
      if (timeline && !mapHost.hidden) timeline.paint(t, from, to);
    },
    updateRegion() {
      timeline?.region();
      placeTake(mapHost.hidden ? null : timeline?.actions);
    },
    select,
    legend,
    get selected() {
      return selected.size > 0;
    },
    get running() {
      return !!mixer?.running;
    },
    get loading() {
      return !!mixer?.loading;
    },
    get time() {
      return mixer?.time;
    },
    play,
    pause: () => mixer?.pause(),
    dispose() {
      ++revision;
      if (prep?.block) {
        document.removeEventListener("visibilitychange", connectionChanged);
        navigator.connection?.removeEventListener?.("change", connectionChanged);
        window.removeEventListener("pagehide", releaseBuffer);
        window.removeEventListener("pageshow", connectionChanged);
      }
      stopImport();
      resetAudio();
    },
  };
};
