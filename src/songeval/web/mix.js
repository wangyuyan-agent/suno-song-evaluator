"use strict";

// 按需加载。一个谱面使用一个渲染器，共用当前页面的音频时钟。
window.PartRenderer = class PartRenderer {
  constructor(context, player) {
    this.context = context;
    this.player = player;
    this.chunkSeconds = 6;
    this.buffers = new Map();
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
  async extracted(data, i) {
    const signal = this.cacheSignal.signal;
    const response = await fetch(data.stemsUrl + i + ".wav", {
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      throw Error(
        typeof details?.detail === "string"
          ? details.detail
          : "无法提取这条声部，请重新打开分谱或导入 WAV。"
      );
    }
    const buffer = await this.context.decodeAudioData(await response.arrayBuffer());
    if (!signal.aborted) data.method = response.headers.get("X-Separation");
    return buffer;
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
          : this.extracted(job.data, i)
      ).catch((error) => {
        if (cache.get(key) === pending) cache.delete(key);
        throw error;
      });
    }
    cache.set(key, pending);
    // 本地长录音只留最近两块。混音分离只允许已保存的短乐句。
    if (job.data.files) {
      while (cache.size > Math.max(4, 2 * job.indices.length))
        cache.delete(cache.keys().next().value);
    }
    return pending;
  }
  chunk(job, position) {
    const block = job.data.files
      ? Math.max(0, Math.floor((position - job.start + 1e-6) / this.chunkSeconds))
      : 0;
    const lo = job.start + block * this.chunkSeconds;
    const hi = job.data.files ? Math.min(job.end, lo + this.chunkSeconds) : job.end;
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
  async schedule(job, channel, position, elapsed, initial) {
    const { id, level, sources } = channel;
    const live = () => this.player.job === job && job.channels.get(id) === channel;
    try {
      if (!live() || position >= job.end) return;
      const { lo, hi, block } = this.chunk(job, position);
      const buffer = initial || (await this.buffer(job, id, block, lo, hi));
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
        sources.add(source);
        source.start(when, Math.max(0, offset), duration - (when - expected));
      }
      const last = hi >= job.end - 1e-6;
      if (last && !job.loop) return;
      const next = elapsed + duration;
      const remaining = job.at + next - this.context.currentTime;
      channel.timer = setTimeout(
        () => {
          if (!live()) return;
          // 后台标签恢复时跳过已经过去的块，避免成批补播。
          const due = Math.max(next, this.context.currentTime - job.at);
          const cursor = due === next ? (last ? job.start : hi) : this.player.position(job, due);
          this.schedule(job, channel, cursor, due);
        },
        Math.max(0, (remaining - 1.2) * 1000)
      );
    } catch (error) {
      if (live()) this.player.fail(job, error);
    }
  }
  reset() {
    this.closeWorker();
    this.cacheSignal.abort();
    this.buffers.clear();
  }
};
