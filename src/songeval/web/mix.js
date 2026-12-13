"use strict";

// 按需加载。一个谱面使用一个渲染器，共用当前页面的音频时钟。
window.PartRenderer = class PartRenderer {
  constructor(context, player) {
    this.context = context;
    this.player = player;
    this.chunkSeconds = 6;
    this.buffers = new Map();
    this.heads = new Map();
    this.flac = !!window.AudioPrep?.block && !!document.createElement("audio").canPlayType("audio/flac");
    this.pending = new Map();
    this.seq = 0;
    this.cacheSignal = new AbortController();
  }
  local(data, part, start, end) {
    if (!this.worker) {
      this.worker = new Worker("/ui/stems.js");
      this.worker.onmessage = ({ data: result }) => {
        const waiting = this.pending.get(result.id);
        if (!waiting) return;
        this.pending.delete(result.id);
        if (result.error) waiting.reject(Error(result.error));
        else waiting.resolve(result);
      };
      this.worker.onerror = () => this.closeWorker();
    }
    const id = ++this.seq;
    const file = data.files[part.fileIndex];
    const events = file ? null : part.performance.filter((e) => e[1] < end && e[2] + 0.4 > start);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({
        type: "render",
        id,
        file,
        events,
        start,
        end,
        offset: data.offset,
        percussion: part.percussion,
      });
    }).then(({ output, rate }) => {
      const buffer = this.context.createBuffer(output.length, output[0].length, rate);
      output.forEach((channel, i) => buffer.copyToChannel(channel, i));
      return buffer;
    });
  }
  closeWorker() {
    this.worker?.terminate();
    this.worker = null;
    for (const waiting of this.pending.values())
      waiting.reject(Error("本地分轨暂时无法读取，请重新选择文件。"));
    this.pending.clear();
  }
  blockSize(data) {
    return data.files ? this.chunkSeconds : window.AudioPrep?.block || 0;
  }
  async read(data, i, block, flac, priority = "auto") {
    const suffix = this.blockSize(data) ? "?block=" + block : "";
    const signal = this.cacheSignal.signal;
    const response = await fetch(data.stemsUrl + i + ".wav" + suffix, {
      credentials: "same-origin",
      cache: "no-store",
      priority,
      headers: { Accept: flac ? "audio/flac" : "audio/wav" },
      signal,
    });
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      throw Error(
        typeof details?.detail === "string"
          ? details.detail
          : "无法提取这条声部，请重新打开分谱或导入独立 WAV。"
      );
    }
    const bytes = await response.arrayBuffer();
    if (!signal.aborted) data.method = response.headers.get("X-Separation");
    return { bytes, flac };
  }
  // 预读只缓存编码后的字节。用户点选之前不创建 AudioContext，也不解码或播放。
  prime(data, id, block) {
    const key = id + "/" + block;
    if (this.buffers.has(key)) return;
    if (this.heads.has(key)) return this.heads.get(key);
    if (this.heads.size >= 6) return;
    const priority = id === 0 && block === 0 ? "auto" : "low";
    const head = this.read(data, id, block, this.flac, priority).catch(() => {
      this.heads.delete(key);
      return null;
    });
    this.heads.set(key, head);
    return head;
  }
  async extracted(data, i, block, key) {
    const prefetched = this.heads.get(key);
    this.heads.delete(key);
    const audio = (prefetched && await prefetched) || await this.read(data, i, block, this.flac);
    try {
      return await this.context.decodeAudioData(audio.bytes);
    } catch (error) {
      if (!audio.flac || this.cacheSignal.signal.aborted) throw error;
      // 部分浏览器媒体元素支持 FLAC，但 Web Audio 解码器不支持。用同一块 PCM 重试。
      this.flac = false;
      const wav = await this.read(data, i, block, false);
      return this.context.decodeAudioData(wav.bytes);
    }
  }
  buffer(job, i, block, lo, hi) {
    const key = i + "/" + block;
    const cache = this.buffers;
    let pending = cache.get(key);
    cache.delete(key);
    if (!pending) {
      pending = (
        job.data.files
          ? this.local(job.data, job.data.parts[i], lo, hi)
          : this.extracted(job.data, i, block, key)
      ).catch((error) => {
        if (cache.get(key) === pending) cache.delete(key);
        throw error;
      });
    }
    cache.set(key, pending);
    // 长音频与远程分轨都只保留最近的几块，避免把长曲或所有声部都解码到内存。
    if (this.blockSize(job.data)) {
      while (cache.size > Math.max(6, 3 * job.indices.length))
        cache.delete(cache.keys().next().value);
    }
    return pending;
  }
  chunk(job, position) {
    const step = this.blockSize(job.data);
    const block = step ? Math.max(0, Math.floor((position - job.start + 1e-6) / step)) : 0;
    const lo = job.start + block * step;
    const hi = step ? Math.min(job.end, lo + step) : job.end;
    return { block, lo, hi };
  }
  attach(job, id, position, elapsed, initial) {
    const level = this.context.createGain();
    level.gain.value = this.player.volume(id);
    level.connect(job.bus);
    const channel = { id, level, sources: new Set() };
    job.channels.set(id, channel);
    this.schedule(job, channel, position, elapsed, initial);
  }
  detach(job, channel) {
    clearTimeout(channel.timer);
    this.unguard(job, channel);
    job.channels.delete(channel.id);
    const now = this.context.currentTime;
    channel.level.gain.setTargetAtTime(0, now, 0.002);
    for (const source of channel.sources) source.stop(now + 0.012);
    setTimeout(() => channel.level.disconnect(), 36);
  }
  // 切换组合时不重启保留的音轨。新声部按音频时钟的绝对位置加入，包含读取所花的时间。
  switchVoices(indices, t) {
    const job = this.player.job;
    if (!job || job.at == null || Math.abs(t - this.player.time) > 0.05 || job.end - t < 0.04)
      return false;
    job.indices = indices;
    for (const channel of job.channels.values()) {
      if (!indices.includes(channel.id)) this.detach(job, channel);
    }
    const elapsed = Math.max(0, this.context.currentTime + 0.016 - job.at);
    const position = this.player.position(job, elapsed);
    job.bus.gain.setTargetAtTime(
      job.data.files ? 1 / Math.sqrt(indices.length) : 1,
      this.context.currentTime,
      0.012
    );
    for (const id of indices) {
      if (!job.channels.has(id)) this.attach(job, id, position, elapsed);
    }
    return true;
  }
  // 下一块赶不上边界时冻结公共时钟，避免只剩一条轨、丢字或恢复后跳过整小节。
  // 新加入的乐器不阻塞已在播放的声部，等它准备好后按当下的位置并入。
  guard(job, channel, boundary) {
    const left = boundary - this.context.currentTime;
    if (left <= 0) return;
    const check = () => {
      if (this.player.job !== job || job.channels.get(channel.id) !== channel) return;
      // 另一轨缓冲时，系统计时器仍在走，音频时钟却已冻结。按实际余量重新计时。
      const remaining = (boundary - this.context.currentTime) * 1000;
      if (remaining > 110) {
        channel.guard = setTimeout(check, remaining - 90);
        return;
      }
      job.waiting ??= new Set();
      job.waiting.add(channel);
      if (job.waiting.size === 1) {
        this.player.message("正在缓冲声部…");
        this.context.suspend().catch(() => {});
      }
    };
    channel.guard = setTimeout(check, Math.max(0, left * 1000 - 90));
  }
  unguard(job, channel) {
    clearTimeout(channel.guard);
    if (job.waiting?.delete(channel) && !job.waiting.size && this.player.job === job) {
      this.player.message("");
      this.context.resume().catch(() => {});
    }
  }
  async schedule(job, channel, position, elapsed, initial) {
    const { id, level, sources } = channel;
    const live = () => this.player.job === job && job.channels.get(id) === channel;
    try {
      if (!live() || position >= job.end) return;
      const { lo, hi, block } = this.chunk(job, position);
      const remote = !job.data.files && this.blockSize(job.data);
      if (remote && !initial && channel.scheduled) this.guard(job, channel, job.at + elapsed);
      const buffer = initial || (await this.buffer(job, id, block, lo, hi));
      this.unguard(job, channel);
      if (!live()) return;
      const expected = job.at + elapsed;
      const when = Math.max(expected, this.context.currentTime);
      const duration = hi - position;
      const offset = position - lo + when - expected;
      if (when < expected + duration && offset < buffer.duration) {
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(level);
        source.onended = () => {
          sources.delete(source);
          source.disconnect();
        };
        channel.scheduled = true;
        sources.add(source);
        source.start(when, Math.max(0, offset), duration - (when - expected));
      }
      const last = hi >= job.end - 1e-6;
      if (last && !job.loop) return;
      const next = elapsed + duration;
      const remaining = job.at + next - this.context.currentTime;
      // 多轨并行时多留一块余量抵消网络抖动，独听仍只提前一块。
      const lead = remote ? remote * (job.indices.length > 1 ? 2 : 1) + 0.3 : 1.2;
      channel.timer = setTimeout(
        () => {
          if (!live()) return;
          // 后台标签恢复时跳过已经过去的块，避免成批补播。
          const due = Math.max(next, this.context.currentTime - job.at);
          const cursor = due === next ? (last ? job.start : hi) : this.player.position(job, due);
          this.schedule(job, channel, cursor, due);
        },
        Math.max(0, (remaining - lead) * 1000)
      );
    } catch (error) {
      if (live()) this.player.fail(job, error);
    }
  }
  reset() {
    this.closeWorker();
    this.cacheSignal.abort();
    this.buffers.clear();
    this.heads.clear();
  }
};
