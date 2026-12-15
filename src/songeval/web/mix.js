"use strict";

// 仅向合成线程发送本块内的弯音，保留块首已生效的最后一条。
function bendBlock(points, start, end) {
  if (!points?.length) return;
  const after = (t) => {
    let lo = 0, hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (points[mid].time <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return points.slice(Math.max(0, after(start) - 1), after(end));
}

// 当前乐句最多 30 秒、6 个声部。音频只在本页面解码，用户手势之前不连接扬声器。
// 同一时间块的所有声部相邻传输，网络无需为每个乐器、每两秒重新往返。
class ScoreBuffer {
  constructor(renderer, data, span, first, voice, report) {
    this.renderer = renderer;
    this.data = data;
    this.seconds = span.end_s - span.start_s;
    this.first = first;
    this.voice = voice;
    this.report = report;
    this.controller = new AbortController();
    this.count = data.parts.length;
    this.step = window.AudioPrep.block;
    this.total = Math.ceil(this.seconds / this.step);
    this.tracks = [];
    this.chunks = Array.from({ length: this.count }, () => []);
    this.waiting = new Map();
    this.checks = new Set();
    this.received = 0;
    this.state = "loading";
  }
  // 顺序播放共享在途的数据。直接跳到尚远的位置时，仍可单独按需读取目标块。
  get(id, block) {
    const known = this.tracks[id] || this.chunks[id]?.[block];
    if (known) return known;
    const order = (block - this.first + this.total) % this.total;
    if (this.state !== "loading" || order > Math.floor(this.received / this.count) + 2)
      return null;
    const key = id + "/" + block;
    if (!this.waiting.has(key)) {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      this.waiting.set(key, { promise, resolve });
    }
    return this.waiting.get(key).promise;
  }
  // 以一轮（同一时段的全部声部）为单位估算余量。只计算收到响应之后的耗时，
  // 以免把首次分离的推理时间当成网速。最后一个声部到达时才算这一轮收齐。
  async prepare(job, position, recovering = false) {
    // 连续出现意外断流时只再等一次，网络恢复后不再反复停顿。
    if (recovering && job.underruns > 1) return this.loaded;
    const { player } = this.renderer;
    const step = this.step, offset = position - job.start;
    const block = Math.floor((offset + 1e-6) / step);
    const order = (block - this.first + this.total) % this.total;
    const limit = !job.loop && block >= this.first ? this.total - this.first : this.total;
    // 从游标预缓冲时，最后一轮可能不足两秒。跨尾循环须按实际长度算。
    const boundary = (i) => {
      const k = this.first + i;
      return k % this.total * step + (k >= this.total ? this.seconds : 0);
    };
    const cursor = offset + (block < this.first ? this.seconds : 0);
    const fast = step * 1000 * 0.3;
    const margin = recovering ? 1000 : 320;
    while (this.state === "loading" && player.job === job && this.received) {
      // 短循环需要的所有块已经到齐，无需等句尾。跨块首播仍沿用原有保护。
      if (job.region) {
        const a = Math.floor((job.region.start_s - job.start + 1e-6) / step);
        const b = Math.ceil((job.region.end_s - job.start - 1e-6) / step);
        if (job.indices.every((id) => {
          if (this.tracks[id]) return true;
          for (let k = a; k < b; k++) if (!this.chunks[id][k]) return false;
          return true;
        })) return;
      }
      const groups = Math.floor(this.received / this.count);
      if (groups >= limit || order > groups) return;
      const now = window.performance.now();
      // 首包可能是很短的休止。按最重的一轮估算，快网才直接起播。
      if (!recovering && !groups && order === 0 && offset - block * step < step * 0.65) {
        const scale = this.peakBytes ? this.peakBytes / this.bytes : this.count / this.received;
        if ((now - this.times[0]) * scale < fast) return;
      }
      if (groups > order && this.times.length > groups) {
        const start = Math.max(0, groups - 3);
        const units = this.weights.slice(start, groups).reduce((a, b) => a + b, 0);
        const elapsed = this.times[groups] - this.times[start];
        const pace = elapsed / units;
        const recent = (this.times[groups] - this.times[groups - 1]) / this.weights[groups - 1];
        // 连接刚建立时可能有突发流量。中等网速先看第二轮，明显降速再观察一轮。
        const bytes = this.ends[groups] - this.ends[start];
        // 突然降速常从最后一条乐器开始。一整轮的平均值可能还看不出变化。
        if (this.packetMs > 250 && this.packetMs / this.packetBytes > 1.5 * elapsed / bytes)
          this.slowGroup = groups;
        const stable = this.slowGroup !== groups && (groups === 1
          ? pace * Math.max(...this.weights) < fast
          : recent <= pace * 1.1);
        // 只扣除已经收到的部分，网络中断时不能把空等的时间当作进度。
        const age = now - this.times[groups];
        const partial = this.bytes - this.ends[groups];
        const credit = partial * elapsed / bytes;
        let due = margin - Math.min(age, credit);
        // 逐轮检查能否赶上播放点，防止安静的尾声掩盖下一小节的带宽需求。
        let safe = (stable || groups >= limit - 1) && (boundary(groups) - cursor) * 1000 > margin + age;
        for (let i = groups; safe && i < limit; i++) {
          due += this.weights[i] * pace * 1.06;
          safe = due < (boundary(i) - cursor) * 1000;
        }
        if (safe) return;
      }
      await new Promise((resolve) => this.checks.add(resolve));
    }
  }
  recheck() {
    for (const done of this.checks) done();
    this.checks.clear();
    this.checkedBytes = this.bytes;
  }
  finish(state) {
    clearTimeout(this.timeout);
    this.state = state;
    if (state !== "ready") this.controller.abort();
    for (const item of this.waiting.values()) item.resolve(null);
    this.waiting.clear();
    this.recheck();
    if (state !== "closed") this.report(state, state === "ready" ? 100 : 0);
  }
  close() {
    this.finish("closed");
    this.tracks.length = 0;
    this.chunks.length = 0;
  }
  async load() {
    this.report("loading", 0);
    try {
      const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      // 固定采样率以保留原始采样边界。离线解码不占用正在播放的音频时钟。
      const decoder = new Offline(1, 1, 32000);
      const flac = this.renderer.flac;
      try {
        await this.stream(decoder, flac);
      } catch (error) {
        if (!flac || error.name !== "EncodingError" || this.state !== "loading") throw error;
        this.renderer.flac = false;
        await this.stream(decoder, false);
      }
      if (this.controller.signal.aborted || this.received !== this.count * this.total ||
          this.tracks.filter(Boolean).length !== this.count) throw Error("声部未收齐");
      if (this.state === "loading") this.finish("ready");
    } catch {
      // 只放弃自动缓冲。原有的分块播放仍可用，错误不会卡住已经发起的试听。
      if (this.state === "loading") this.finish("error");
    }
  }
  async stream(decoder, flac) {
    const url = this.data.stemsUrl + "buffer?first=" + this.first + "&voice=" + this.voice;
    const pending = this.data.queuedScore?.claim(url, flac);
    if (pending) this.controller = pending.controller;
    const { signal } = this.controller;
    const codec = flac ? "flac" : "wav";
    // 首次分离可能比实际传输久得多。收到响应后按每个网络片段续期。
    this.timeout = setTimeout(() => this.controller.abort(), 90000);
    const response = await (pending?.response || window.PartMixer.stream(url, flac, this.controller));
    const get = (field) => response.headers.get("X-" + field);
    const frames = Number(get("Frame-Count"));
    const rate = Number(get("Sample-Rate"));
    const method = get("Separation");
    if (!response?.ok || !response.body?.getReader || get("Voice-Codec") !== codec ||
        Number(get("Voice-Count")) !== this.count || Number(get("Block-Seconds")) !== this.step ||
        !["demucs", "score"].includes(method) || rate !== 32000 ||
        !Number.isSafeInteger(frames) || frames < 1 || frames > rate * 30 ||
        Math.abs(frames / rate - this.seconds) > 0.051)
      throw Error("分谱与音频不匹配");
    if (signal.aborted) return;
    this.data.method = method;
    this.total = Math.ceil(frames / (this.step * rate));
    const reader = response.body.getReader();
    const weights = (get("Block-Weights") || "").split(",").map(Number);
    const valid = weights.length === this.total && weights.every((n) => Number.isSafeInteger(n) && n > 0);
    this.weights = valid ? weights : Array(this.total).fill(1);
    this.peakBytes = valid ? Math.max(...weights) : 0;
    this.bytes = this.checkedBytes = 0;
    this.ends = [0];
    this.times = [pending?.headersAt ?? window.performance.now()];
    this.slowGroup = null;
    let packetStart = this.times[0];
    let unread = new Uint8Array();
    // fetch 交付的字节边界与音频帧无关，既可拆开头部，也可跨越多个声部。
    const read = async (size) => {
      const out = new Uint8Array(size);
      let cursor = 0;
      while (cursor < size) {
        if (!unread.length) {
          clearTimeout(this.timeout);
          this.timeout = setTimeout(() => this.controller.abort(), 15000);
          const { done, value } = await reader.read();
          if (done || signal.aborted) throw Error("声部传输中断");
          unread = value;
        }
        const n = Math.min(unread.length, size - cursor);
        out.set(unread.subarray(0, n), cursor);
        unread = unread.subarray(n);
        cursor += n;
        this.bytes += n;
        // 慢网下一个大声部包可能需要数秒。每多到 16 KiB 就可重估，
        // 无需定时轮询，也不必等到下个声部完全解码才恢复已有的音频。
        if (this.checks.size && this.bytes - this.checkedBytes >= 16384) this.recheck();
      }
      return out.buffer;
    };
    const size = this.count * this.total;
    let complete = false;
    try {
      for (let order = 0; order < size; order++) {
        const header = new DataView(await read(6));
        const id = header.getUint8(0), block = header.getUint8(1), length = header.getUint32(2);
        if (id !== (this.voice + order) % this.count ||
            block !== (this.first + Math.floor(order / this.count)) % this.total ||
            length < 4 || length > 512 * 1024)
          throw Error("声部传输顺序异常");
        const raw = await read(length);
        const now = window.performance.now();
        this.packetMs = now - packetStart;
        this.packetBytes = length + 6;
        packetStart = now;
        if ((order + 1) % this.count === 0) this.ends.push(this.bytes);
        if (order < this.received) {
          // 切换到 WAV 时复用已解码的块，但重新测量传输速度。
          if ((order + 1) % this.count === 0) this.times.push(window.performance.now());
          continue;
        }
        const clip = await decoder.decodeAudioData(raw);
        if (signal.aborted) return;
        if (clip.sampleRate !== rate || ![1, 2].includes(clip.numberOfChannels) ||
            clip.length !== Math.min(rate * this.step, frames - block * rate * this.step) ||
            (this.chunks[id][this.first] &&
              clip.numberOfChannels !== this.chunks[id][this.first].numberOfChannels))
          throw Error("声部长度异常");
        this.chunks[id][block] = clip;
        const key = id + "/" + block;
        this.waiting.get(key)?.resolve(clip);
        this.waiting.delete(key);
        this.received++;
        if (this.received % this.count === 0) this.times.push(window.performance.now());
        this.recheck();
        if (order >= size - this.count) this.join(decoder, id, rate, frames);
        if (this.received < size) this.report("loading", Math.floor(100 * this.received / size));
      }
      if (unread.length || !(await reader.read()).done) throw Error("声部传输长度异常");
      complete = true;
    } finally {
      clearTimeout(this.timeout);
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  join(decoder, id, rate, frames) {
    // 合并后整条轨只需调度一次。循环及定位均由 Web Audio 驱动，不再依赖后台定时器。
    const chunks = this.chunks[id];
    const full = this.total === 1 ? chunks[0] : decoder.createBuffer(chunks[0].numberOfChannels, frames, rate);
    if (this.total > 1) {
      for (let c = 0; c < full.numberOfChannels; c++) {
        const output = full.getChannelData(c);
        chunks.forEach((chunk, k) => output.set(chunk.getChannelData(c), k * rate * this.step));
      }
    }
    this.tracks[id] = full;
    this.chunks[id] = [];
  }
}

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
        bends: bendBlock(part.bends, start, end),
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
  preload(data, span, first, voice, report, retry) {
    const old = this.score;
    if (old?.data === data && !(retry && old.state === "error")) return old.loaded;
    old?.close();
    const score = this.score = new ScoreBuffer(this, data, span, first, voice, report);
    score.loaded = score.load().then(() => {
      if (score.state === "ready") this.buffers.clear();
    });
    return score.loaded;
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
    const prepared = this.score?.data === job.data && this.score.get(i, block);
    if (prepared) return Promise.resolve(prepared).then((audio) => {
      if (audio) return audio;
      // 页面切换时，取消已在等待的播放；流失败才转回按块读取。
      if (this.player.job !== job || this.cacheSignal.signal.aborted)
        throw new DOMException("已取消试听", "AbortError");
      return this.fetchBlock(job, i, block, lo, hi);
    });
    return this.fetchBlock(job, i, block, lo, hi);
  }
  fetchBlock(job, i, block, lo, hi) {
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
    // 用户导入的长音频及按需读取的远程声部只保留最近几块。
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
  attach(job, id, position, elapsed, initial, fadeIn = false) {
    const level = this.context.createGain();
    const volume = this.player.volume(id);
    level.gain.value = fadeIn ? 0 : volume;
    if (fadeIn) level.gain.setTargetAtTime(volume, job.at + elapsed, 0.002);
    level.connect(job.bus);
    const channel = { id, level, sources: new Set() };
    job.channels.set(id, channel);
    this.schedule(job, channel, position, elapsed, initial);
  }
  detach(job, channel, when = this.context.currentTime) {
    clearTimeout(channel.timer);
    this.unguard(job, channel);
    job.channels.delete(channel.id);
    channel.level.gain.setTargetAtTime(0, when, 0.002);
    for (const source of channel.sources) source.stop(when + 0.012);
    setTimeout(() => channel.level.disconnect(), 36 + (when - this.context.currentTime) * 1000);
  }
  // 切换组合时不重启保留的音轨。新声部按音频时钟的绝对位置加入，包含读取所花的时间。
  switchVoices(indices, t) {
    const job = this.player.job;
    if (!job || job.at == null || Math.abs(t - this.player.time) > 0.05 ||
        (!job.loop && job.end - t < 0.04))
      return false;
    job.indices = indices;
    // 已缓冲的独听切换共用同一交叉淡化时刻，避免先静音再等新轨启动。
    const ready = this.score?.state === "ready";
    const now = this.context.currentTime;
    const elapsed = Math.max(0, now + (ready ? 0.008 : 0.016) - job.at);
    for (const channel of job.channels.values()) {
      if (!indices.includes(channel.id)) this.detach(job, channel, ready ? job.at + elapsed : now);
    }
    const position = this.player.position(job, elapsed);
    job.bus.gain.setTargetAtTime(
      job.data.files ? 1 / Math.sqrt(indices.length) : 1,
      this.context.currentTime,
      0.012
    );
    for (const id of indices) {
      if (!job.channels.has(id)) this.attach(job, id, position, elapsed, null, ready);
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
        job.underruns = (job.underruns || 0) + 1;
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
      const begin = job.region?.start_s ?? job.start;
      const end = job.region?.end_s ?? job.end;
      if (!live() || position >= end) return;
      const chunk = this.chunk(job, position);
      const remote = !job.data.files && this.blockSize(job.data);
      let full = this.score?.tracks[id];
      if (remote && !full && !initial && channel.scheduled)
        this.guard(job, channel, job.at + elapsed);
      const piece = full || initial || (await this.buffer(job, id, chunk.block, chunk.lo, chunk.hi));
      if (job.waiting?.has(channel) && this.score?.data === job.data)
        await this.score.prepare(job, position, true);
      this.unguard(job, channel);
      if (!live()) return;
      full ||= this.score?.tracks[id];
      const buffer = full || piece;
      const lo = full ? job.start : chunk.lo;
      const hi = full ? end : Math.min(end, chunk.hi);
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
        // 整轨已就绪或选段落在同一块时，直接使用音频时钟循环。
        if (job.loop && (full || (job.region && lo <= begin && chunk.hi >= end))) {
          source.loop = true;
          source.loopStart = begin - lo;
          source.loopEnd = Math.min(buffer.duration, end - lo);
          source.start(when, Math.max(0, offset));
          return;
        } else source.start(when, Math.max(0, offset), duration - (when - expected));
        if (full) return;
      }
      const last = hi >= end - 1e-6;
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
          const cursor = due === next ? (last ? begin : hi) : this.player.position(job, due);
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
    this.score?.close();
    this.score = null;
    this.cacheSignal.abort();
    this.buffers.clear();
    this.heads.clear();
  }
};
