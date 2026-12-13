"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const span = { start_s: 60, end_s: 86 };
const reply = () => ({
  ok: true,
  headers: { get: () => "demucs" },
  arrayBuffer: async () => ({ duration: 26 }),
});

// 独立的可控音频时钟。真实 PCM 读取和合成由 stems.test.cjs 另外验证。
function session(get = reply, block = 0) {
  const calls = [],
    starts = [],
    errors = [],
    events = {},
    timers = new Map();
  let timer = 0;
  class Media {
    paused = false;
    pause() {
      this.paused = true;
    }
  }
  const media = new Media();
  const gain = () => ({
    value: 1,
    setTargetAtTime(v) {
      this.value = v;
    },
  });
  const node = () => ({
    connect(to) {
      this.to = to;
      return to;
    },
    disconnect() {
      this.to = null;
    },
  });
  const ctx = {
    currentTime: 10,
    destination: node(),
    state: "suspended",
    async resume() {
      this.state = "running";
    },
    async suspend() {
      this.state = "suspended";
    },
    createGain: () => ({ ...node(), gain: gain() }),
    createDynamicsCompressor: () => ({
      ...node(),
      threshold: {},
      knee: {},
      ratio: {},
      attack: {},
      release: {},
    }),
    createBufferSource: () => ({
      ...node(),
      start(when, offset, length) {
        Object.assign(this, { when, offset, length });
        starts.push(this);
      },
      stop() {
        this.stopped = true;
      },
    }),
    decodeAudioData: async (x) => x,
  };
  const window = {
    performance: { now: () => performance.now() },
    AudioPrep: { block, enabled: () => !!block },
    addEventListener: (name, fn) => (events[name] = fn),
    removeEventListener: (name, fn) => { if (events[name] === fn) delete events[name]; },
    AudioContext: class {
      constructor() {
        return ctx;
      }
    },
  };
  const sandbox = {
    window,
    AbortController,
    DOMException,
    ReadableStream,
    navigator: {},
    HTMLMediaElement: Media,
    document: {
      createElement: () => ({ canPlayType: () => "probably" }),
      addEventListener: window.addEventListener,
      removeEventListener: window.removeEventListener,
      querySelectorAll: () => [media],
      querySelector: () => ({ content: "/ui/mix.js" }),
    },
    fetch: async (path, options) => {
      calls.push([path, options.signal]);
      return get(path, options);
    },
    setTimeout(fn, delay) {
      timers.set(++timer, { fn, delay });
      return timer;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  for (const file of ["parts.js", "mix.js"])
    runInNewContext(readFileSync(join(__dirname, "../src/songeval/web", file), "utf8"), sandbox);
  const data = { stemsUrl: "/clips/" };
  const mixer = new window.PartMixer({
    progress() {},
    message(t, failed) {
      if (failed) errors.push(t);
    },
    release() {},
  });
  return {
    mixer,
    window,
    ctx,
    starts,
    calls,
    errors,
    events,
    timers,
    media,
    data,
    library: window.createPartLibrary,
  };
}
const phrase = { ...span, artifact_id: "song" };
const saved = {
  mode: "parts",
  state: "succeeded",
  id: "take",
  instruments: ["主唱", "吉他"],
  excerpt: phrase,
};
const full = {
  excerpts: [phrase],
  parts: saved.instruments.map((name) => ({ name })),
  audio_sha256: { song: "first" },
};

test("总览与具名复核只索引同版、在选段内且有声部的已完成乐句，保留原顺序", () => {
  const { library } = session();
  const rows = [
    saved,
    { ...saved, id: "other", excerpt: { ...phrase, artifact_id: "other" } },
    { ...saved, id: "past", excerpt: { ...phrase, start_s: 41, end_s: 52 } },
    { ...saved, id: "overlap", excerpt: { ...phrase, start_s: 70, end_s: 88 } },
    { ...saved, id: "invalid", excerpt: { ...phrase, start_s: 82, end_s: 81 } },
    { ...saved, id: "failed", state: "failed" },
    { ...saved, id: "empty", instruments: [] },
    { ...saved, id: "otherMode", mode: "ask" },
    { mode: "parts", state: "running", id: "waiting" },
  ];
  const index = library(
    "project",
    () => rows,
    () => assert.fail("查询索引时不应拉取听评")
  );
  assert.deepEqual(
    index.list(phrase).map((r) => r.id),
    ["take"]
  );
  assert.deepEqual(
    index.list({ ...phrase, start_s: 0 }).map((r) => r.id),
    ["past", "take"]
  );
  assert.equal(rows[0], saved);
  assert.equal(index.exact({ ...phrase, end_s: 85.9 }), undefined);
  assert.equal(index.exact({ ...phrase, end_s: 86.00001 }), saved);
  // 轮询成功后只有任务详情，刷新页面前也能列出乐器。
  rows[rows.length - 1] = { ...rows.at(-1), state: "succeeded", result: full };
  assert.deepEqual(index.list(phrase).at(-1).instruments, saved.instruments);
});

test("同一份分谱跨入口复用，请求失败后可重试，作曲方案回查原听评校验录音", async () => {
  const { library } = session();
  const calls = [];
  const index = library(
    "项目",
    () => [saved],
    async (path) => {
      calls.push(path);
      if (calls.length === 1) throw Error("网络断开");
      if (path.endsWith("/review")) return { result: { audio_sha256: full.audio_sha256 } };
      return { result: full };
    }
  );
  await assert.rejects(index.read(phrase), /网络断开/);
  const [a, b] = await Promise.all([
    index.read(phrase),
    index.read(phrase, { mode: "production", result: { review_id: "review" } }),
  ]);
  const base = "/projects/" + encodeURIComponent("项目") + "/astra/jobs/";
  assert.deepEqual(calls, [base + "take", base + "take", base + "review"]);
  assert.equal(a.stemsUrl, base + "take/parts/");
  assert.equal(b.midiUrl, base + "take/parts.mid");
  assert.equal(
    await index.read(phrase, { mode: "review", result: { audio_sha256: { song: "replacement" } } }),
    null
  );
  assert.equal(await index.read(phrase, { mode: "ask", result: {} }), null);
  assert.equal(calls.length, 3);
});

test("分谱详情的乐器顺序、录音、起止点须与入口完全匹配", async () => {
  const { library } = session();
  for (const result of [
    { ...full, parts: [...full.parts].reverse() },
    { ...full, parts: [] },
    { ...full, excerpts: [{ ...phrase, artifact_id: "wrong" }] },
    { ...full, excerpts: [{ ...phrase, start_s: 59 }] },
    { ...full, excerpts: [{ ...phrase, end_s: 88 }] },
  ]) {
    const index = library(
      "project",
      () => [saved],
      async () => ({ result })
    );
    assert.equal(await index.read(phrase), null);
  }
});
test("独听从当前帧起播，组合只增加新轨且不重启已经在播的声部", async () => {
  const { mixer: m, ctx, starts, calls, media, data } = session();
  assert.equal(calls.length, 0);
  await m.start(data, [0], span, 63, false);
  assert.equal(media.paused, true);
  assert.equal(data.method, "demucs");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].offset, 3);
  ctx.currentTime += 1.7;
  assert.ok(m.switchVoices([0, 2], m.time));
  await nextTick();
  assert.equal(starts.length, 2);
  assert.ok(
    Math.abs(starts[0].when - starts[0].offset - (starts[1].when - starts[1].offset)) < 1e-6
  );
  m.volume(0, 0);
  assert.equal(starts[0].to.gain.value, 0);
  assert.equal(starts[1].to.gain.value, 1);
  m.switchVoices([2], m.time);
  assert.ok(starts[0].stopped);
  assert.ok(!starts[1].stopped);
  m.switchVoices([2, 0], m.time);
  await nextTick();
  assert.equal(starts[2].to.gain.value, 0);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["/clips/0.wav", "/clips/2.wav"]
  );
  m.reset();
  assert.ok(starts.every((node) => node.stopped));
  assert.ok(calls.every(([, signal]) => signal.aborted));
});
test("对比同一原曲时保留音量和已解码音轨，离开页面再释放", async () => {
  const { mixer: m, calls, starts, media, data, events } = session();
  m.original = media;
  await m.start(data, [0, 1], span, 63, false);
  m.volume(1, 0.45);
  media.paused = false;
  events.play({ target: media });
  assert.equal(m.running, false);
  assert.ok(starts.every((node) => node.stopped));
  await m.start(data, [1], span, 65, false);
  assert.equal(starts.at(-1).offset, 5);
  assert.equal(starts.at(-1).to.gain.value, 0.45);
  assert.equal(calls.length, 2);
  events.pagehide();
  assert.equal(m.renderer, null);
  assert.ok(calls.every(([, signal]) => signal.aborted));
});

test("已移除轨道即便晚返回也不能播出。其他录音接管后释放渲染器", async () => {
  let done;
  const waiting = new Promise((resolve) => (done = resolve));
  const {
    mixer: m,
    ctx,
    starts,
    media,
    events,
    timers,
    data,
  } = session((path) => (path.endsWith("1.wav") ? waiting : reply()));
  await m.start(data, [0], span, 63, false);
  ctx.currentTime += 1;
  m.switchVoices([0, 1], m.time);
  m.switchVoices([0], m.time);
  done(reply());
  await nextTick();
  assert.equal(starts.length, 1);
  media.paused = false;
  events.play({ target: media });
  assert.ok(starts[0].stopped);
  assert.equal(m.running, false);
  assert.equal(m.renderer, null);
  for (const { fn } of timers.values()) fn();
  assert.equal(ctx.state, "suspended");
});
test("取消首播后可重试。失败请求不污染声部缓存", async () => {
  let done,
    tries = 0;
  const waiting = new Promise((resolve) => (done = resolve));
  const { mixer: m, starts, errors, data } = session(() => (++tries === 1 ? waiting : reply()));
  const first = m.start(data, [1], span, 62, false);
  await nextTick();
  assert.equal(m.loading, true);
  m.pause();
  done({ ok: false, json: async () => ({ detail: "过期" }) });
  await first;
  assert.equal(starts.length, 0);
  assert.deepEqual(errors, []);
  await m.start(data, [1], span, 62, false);
  assert.equal(tries, 2);
  assert.equal(starts.length, 1);
  m.reset();
});
test("循环跨尾部时连续调度下一轮，暂停时一并撤回预排的音源", async () => {
  const { mixer: m, starts, timers, ctx, data } = session();
  await m.start(data, [0, 1], span, 85.5, true);
  for (const { fn, delay } of [...timers.values()]) if (delay === 0) fn();
  await nextTick();
  assert.equal(starts.length, 4);
  for (let i = 0; i < 2; i++) {
    assert.equal(starts[i + 2].offset, 0);
    assert.equal(starts[i + 2].when, starts[i].when + 0.5);
  }
  ctx.currentTime = starts[0].when + 1;
  assert.equal(m.time, 60.5);
  m.pause();
  assert.ok(starts.every((node) => node.stopped));
});

// 远端测试使用和本地播放器相同的公共时钟，传输层返回两秒一块的无损片段。
test("首块预读和点击共享请求，不提前启动 Web Audio。定位复用同一块", async () => {
  let resolve;
  const waiting = new Promise((ok) => (resolve = ok));
  const { mixer: m, ctx, calls, data, starts } = session(() => waiting, 2);
  await Promise.all([m.prime(data, 0, 2), m.prime(data, 0, 2)]);
  assert.equal(ctx.state, "suspended");
  assert.equal(m.renderer.context, null);
  assert.equal(starts.length, 0);
  const playing = m.start(data, [0], span, 64.25, false);
  await nextTick();
  assert.equal(m.loading, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/clips/0.wav?block=2");
  resolve(reply());
  await playing;
  assert.equal(starts[0].offset, 0.25);
  assert.equal(starts[0].length, 1.75);
  m.pause();
  await m.start(data, [0], span, 65.75, false);
  assert.equal(starts[1].offset, 1.75);
  assert.equal(calls.length, 1);
  m.reset();
  assert.ok(calls[0][1].aborted);
});

test("首块到达才预读下一块，重复指向复用请求，切走后不再追读", async () => {
  for (const leave of [false, true]) {
    let release;
    const loading = new Promise((resolve) => (release = resolve));
    const { mixer: m, calls, data } = session(() => loading, 2);
    const pending = [m.prime(data, 0, 0, true), m.prime(data, 0, 0, true)];
    await nextTick();
    assert.equal(calls.length, 1);
    if (leave) m.reset();
    release(reply());
    await Promise.all(pending);
    assert.equal(calls.length, leave ? 1 : 2);
    if (!leave) assert.equal(calls[1][0], "/clips/0.wav?block=1");
    m.reset();
  }
});

test("Web Audio 无法解码 FLAC 时对同一声部同一位置重试 WAV", async () => {
  const formats = [];
  const { mixer: m, ctx, calls, starts, data, errors } = session((url, options) => {
    formats.push(options.headers.Accept);
    return reply();
  }, 2);
  ctx.decodeAudioData = async (v) => {
    if (formats.at(-1) === "audio/flac") throw Error("codec");
    return v;
  };
  await m.prime(data, 1, 1);
  await m.start(data, [1], span, 62.5, false);
  assert.deepEqual(formats, ["audio/flac", "audio/wav"]);
  assert.equal(calls[0][0], calls[1][0]);
  assert.equal(starts[0].offset, 0.5);
  assert.deepEqual(errors, []);
  m.reset();
});

test("慢轨在同一边界暂停所有轨，全部到齐再按样本位置继续", async () => {
  const release = [];
  const { mixer: m, ctx, data, starts, timers } = session((path) =>
    path.endsWith("block=1")
      ? new Promise((resolve) => release.push(() => resolve(reply())))
      : reply(), 2);
  await m.start(data, [0, 1], span, 60.25, false);
  const first = starts[0].when;
  for (const channel of m.job.channels.values()) timers.get(channel.timer).fn();
  await nextTick();
  assert.equal(release.length, 2);
  ctx.currentTime = first + 1.67;
  for (const channel of m.job.channels.values()) timers.get(channel.guard).fn();
  assert.equal(ctx.state, "suspended");
  release[1]();
  await nextTick();
  assert.equal(ctx.state, "suspended");
  release[0]();
  await nextTick();
  assert.equal(ctx.state, "running");
  assert.equal(starts.length, 4);
  assert.equal(starts[2].when, first + 1.75);
  assert.equal(starts[3].when, first + 1.75);
  assert.equal(starts[2].offset, 0);
  m.reset();
});

test("缓冲期间系统计时器提前到期，仍按音频时钟的剩余时长检查", async () => {
  const { mixer: m, ctx, data, timers } = session(reply, 2);
  await m.start(data, [0, 1], span, 60, false);
  const [slow, ahead] = m.job.channels.values();
  const edge = m.job.at + 2;
  m.renderer.guard(m.job, slow, edge);
  m.renderer.guard(m.job, ahead, edge + 2);
  const early = ahead.guard;
  ctx.currentTime = edge - 0.08;
  timers.get(slow.guard).fn();
  assert.equal(ctx.state, "suspended");
  timers.get(early).fn();
  assert.notEqual(ahead.guard, early);
  assert.ok(timers.get(ahead.guard).delay > 1900);
  m.renderer.unguard(m.job, slow);
  assert.equal(ctx.state, "running");
  assert.equal(m.job.waiting.size, 0);
  m.reset();
});

test("让原曲与第一声部优先，次要预读让路，直接播放恢复常规优先级", async () => {
  const priorities = [];
  const { mixer: m, data } = session((_url, options) => {
    priorities.push(options.priority);
    return reply();
  }, 2);
  await m.prime(data, 0, 0);
  await m.prime(data, 0, 1);
  await m.prime(data, 1, 0);
  await m.start(data, [1], span, 64, false);
  assert.deepEqual(priorities, ["auto", "low", "low", "auto"]);
  m.reset();
});

test("取消尚未点击的分谱预取并忽略迟到结果，预读请求量受限", async () => {
  const { mixer: m, calls, starts, data } = session(reply, 2);
  for (let i = 0; i < 10; i++) await m.prime(data, i, 0);
  assert.equal(calls.length, 6);
  const pending = m.prime(data, 1, 1);
  m.reset();
  await pending;
  assert.equal(m.renderer, null);
  assert.ok(calls.every(([, signal]) => signal.aborted));
  assert.equal(starts.length, 0);
});

// 用带轨号和块号的可辨认样本检查拆包与拼接。真实 FLAC/WAV 的解码由浏览器验收。
const bufferSpan = { start_s: 60, end_s: 64.25 };
function mockPacket(id, k) {
  return Uint8Array.of(id, k, 0, 0, 0, 4, id, k, 7, 9);
}
function mockStream(chunks, codec = "flac", count = 3) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { headers: {
    "X-Frame-Count": "136000", "X-Sample-Rate": "32000", "X-Separation": "demucs",
    "X-Voice-Count": String(count), "X-Voice-Codec": codec, "X-Block-Seconds": "2",
  } });
}
function mockScore(get, count = 3, frames = 136000) {
  const env = session(get, 2);
  env.data.parts = Array.from({ length: count }, (_, id) => ({ name: "声部" + id }));
  env.window.OfflineAudioContext = class {
    createBuffer(numberOfChannels, length, sampleRate) {
      const arrays = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
      return { length, sampleRate, numberOfChannels, duration: length / sampleRate,
        getChannelData: (c) => arrays[c] };
    }
    async decodeAudioData(raw) {
      const [id, k, magic] = new Uint8Array(raw);
      if (magic !== 7) throw new DOMException("不支持 FLAC", "EncodingError");
      const audio = this.createBuffer(2, Math.min(64000, frames - k * 64000), 32000);
      for (let c = 0; c < 2; c++) audio.getChannelData(c).fill(100 * c + 10 * id + k);
      return audio;
    }
  };
  return env;
}
const packets = Array.from({ length: 9 }, (_, i) => mockPacket(i % 3, Math.floor(i / 3)));

test("选段循环保留整句时基，跨过循环点增减声部仍对齐，不重新取流", async () => {
  const { mixer: m, data, starts, ctx, calls, errors } = mockScore(() => mockStream(packets));
  await m.prebuffer(data, bufferSpan, 0, 0, () => {});
  const region = { start_s: 61.25, end_s: 63.5 };
  await m.start(data, [0, 1], bufferSpan, 60, true, region);
  const first = starts[0];
  for (const item of starts) {
    assert.equal(item.offset, 1.25);
    assert.equal(item.loopStart, 1.25);
    assert.equal(item.loopEnd, 3.5);
    assert.ok(item.loop);
  }
  ctx.currentTime = first.when + 2.247;
  assert.ok(m.switchVoices([1, 2], m.time));
  assert.ok(first.stopped && !starts[1].stopped);
  assert.equal(starts.length, 3);
  assert.ok(Math.abs(starts[2].offset - 1.255) < 1e-6);
  assert.equal(starts[2].loopStart, first.loopStart);
  assert.equal(starts[2].loopEnd, first.loopEnd);
  ctx.currentTime = first.when + 2.25 * 100 + 0.375;
  assert.ok(Math.abs(m.time - 61.625) < 1e-6);
  await m.start(data, [1, 2], bufferSpan, m.time, false);
  assert.equal(starts.at(-1).length, 2.625);
  assert.ok(!starts.at(-1).loop);
  assert.equal(calls.length, 1);
  assert.deepEqual(errors, []);
  m.reset();
});

test("按需读取时在块内循环，取消后沿用完整音频块", async () => {
  const { mixer: m, ctx, starts, calls, data } = session(reply, 2);
  const region = { start_s: 64.5, end_s: 65.75 };
  await m.start(data, [0], span, 65.1, true, region);
  assert.equal(calls[0][0], "/clips/0.wav?block=2");
  const first = starts[0];
  assert.equal(first.loopStart, 0.5);
  assert.equal(first.loopEnd, 1.75);
  assert.ok(Math.abs(first.offset - 1.1) < 1e-6);
  ctx.currentTime = first.when + 1;
  assert.ok(Math.abs(m.time - 64.85) < 1e-6);
  await m.start(data, [0], span, 64.25, false);
  assert.equal(starts.at(-1).offset, 0.25);
  assert.equal(starts.at(-1).length, 1.75);
  assert.equal(calls.length, 1);
  m.reset();
});

test("跨块循环在选段尾部精确回到选段首部，不回到原句开头", async () => {
  const { mixer: m, ctx, data, starts, calls, timers } = session(reply, 2);
  await m.start(data, [0], span, 61.75, true, { start_s: 61.75, end_s: 62.5 });
  const channel = m.job.channels.get(0);
  for (let i = 0; i < 2; i++) {
    timers.get(channel.timer).fn();
    await nextTick();
  }
  assert.deepEqual(starts.map((s) => [s.offset, s.length]), [[1.75, 0.25], [0, 0.5], [1.75, 0.25]]);
  assert.equal(starts[2].when, starts[0].when + 0.75);
  assert.equal(calls.length, 2);
  ctx.currentTime = starts[0].when + 0.875;
  assert.equal(m.time, 61.875);
  m.reset();
});

test("分谱在用户点击前整段准备完毕，顺序从游标和首选轨开始，循环、换轨与跳播不取网", async () => {
  const order = [4, 5, 3, 7, 8, 6, 1, 2, 0];
  const all = Uint8Array.from(order.flatMap((i) => [...packets[i]]));
  // 覆盖被分割的包头、负载、单次读取跨越多个包。
  const chunks = [all.slice(0, 1), all.slice(1, 7), all.slice(7, 64), all.slice(64)];
  const { mixer: m, data, calls, starts, ctx, errors, timers } = mockScore(() => mockStream(chunks));
  const changes = [];
  const prepare = () => m.prebuffer(data, bufferSpan, 1, 1, (s, p) => changes.push([s, p]));
  await Promise.all([prepare(), prepare()]);
  assert.equal(ctx.state, "suspended");
  assert.equal(m.renderer.context, null);
  assert.equal(starts.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/clips/buffer?first=1&voice=1");
  assert.equal(timers.size, 0);
  assert.deepEqual(changes.at(-1), ["ready", 100]);
  assert.ok(changes.every((a, i) => !i || a[1] > changes[i - 1][1]));
  const score = m.renderer.score;
  assert.ok(score.chunks.every((v) => v.length === 0));
  for (let id = 0; id < 3; id++) {
    const audio = score.tracks[id];
    assert.equal(audio.length, 136000);
    for (let c = 0; c < 2; c++) {
      const a = audio.getChannelData(c);
      const base = c * 100 + id * 10;
      assert.deepEqual([a[0], a[63999], a[64000], a.at(-1)], [base, base, base + 1, base + 2]);
    }
  }
  await m.start(data, [1], bufferSpan, 63.25, true);
  const first = starts[0];
  assert.equal(first.offset, 3.25);
  assert.equal(first.loopEnd, 4.25);
  assert.ok(first.loop);
  ctx.currentTime = first.when + 0.7;
  assert.ok(m.switchVoices([1, 0, 2], m.time));
  assert.equal(starts.length, 3);
  assert.ok(starts.every((s) => Math.abs((s.when - s.offset) - (first.when - first.offset)) < 1e-6));
  assert.equal(timers.size, 0);
  ctx.currentTime = first.when + 1.5;
  assert.equal(m.time, 60.5);
  m.switchVoices([2], m.time);
  assert.ok(starts[0].stopped && starts[1].stopped && !starts[2].stopped);
  await m.start(data, [2, 1], bufferSpan, 62.125, false);
  assert.equal(starts.at(-1).offset, 2.125);
  assert.equal(starts.at(-1).length, 2.125);
  assert.equal(starts.at(-1).buffer, score.tracks[1]);
  assert.equal(calls.length, 1);
  assert.deepEqual(errors, []);
  m.reset();
  assert.equal(score.tracks.length, 0);
  assert.ok(calls[0][1].aborted);
});

test("脚本即将载完时抢先点播放，先接管同一条流，不再单独下载首块", async () => {
  const { mixer: m, window, data, starts, calls, errors } = mockScore((path) =>
    path.includes("/buffer?") ? mockStream(packets) : reply()
  );
  data.queuedScore = window.PartMixer.preload(data.stemsUrl);
  // 模拟第一次加载还没通知预读方，点击方却已能看到渲染器的时序。
  const Renderer = window.PartRenderer;
  let finish;
  window.PartRenderer = new Promise((resolve) => { finish = resolve; });
  const loading = m.prebuffer(data, bufferSpan, 0, 0, () => {});
  window.PartRenderer = Renderer;
  const playing = m.start(data, [0], bufferSpan, 60, false);
  await nextTick();
  finish(Renderer);
  await Promise.all([loading, playing]);
  assert.deepEqual(calls.map(([url]) => url), ["/clips/buffer?first=0&voice=0"]);
  assert.equal(m.renderer.score.state, "ready");
  assert.equal(starts.length, 1);
  assert.deepEqual(errors, []);
  m.reset();
});

test("缓冲中第一块到达即可起播，切走时不再发按需请求", async () => {
  for (const cancel of [true, false]) {
    let controller;
    const { mixer: m, data, starts, calls, errors } = mockScore(() => {
      const headers = mockStream([]).headers;
      return new Response(new ReadableStream({ start(c) { controller = c; } }), { headers });
    });
    const loading = m.prebuffer(data, bufferSpan, 0, 0, () => {});
    await nextTick();
    const playing = m.start(data, [0], bufferSpan, 60.25, false);
    await nextTick();
    assert.equal(calls.length, 1);
    assert.equal(starts.length, 0);
    if (cancel) m.reset();
    controller.enqueue(packets[0]);
    await playing;
    assert.equal(starts.length, cancel ? 0 : 1);
    if (!cancel) {
      assert.equal(starts[0].offset, 0.25);
      assert.equal(starts[0].length, 1.75);
      assert.equal(m.renderer.score.state, "loading");
      for (const p of packets.slice(1)) controller.enqueue(p);
      controller.close();
    }
    await loading;
    assert.equal(calls.length, 1);
    assert.deepEqual(errors, []);
    m.reset();
  }
});

function timedScore(weights, first = 0, groups = 3) {
  let controller, now = 0;
  const frames = (groups - 1) * 64000 + 8000;
  const range = { start_s: 60, end_s: 60 + frames / 32000 };
  const env = mockScore(() => {
    const headers = mockStream([]).headers;
    headers.set("X-Frame-Count", String(frames));
    if (weights) headers.set("X-Block-Weights", weights);
    return new Response(new ReadableStream({ start(c) { controller = c; } }), { headers });
  }, 3, frames);
  env.window.performance.now = () => now;
  const loading = env.mixer.prebuffer(env.data, range, first, 0, () => {});
  let n = first * 3;
  async function receive(ms, count = 3, last = false) {
    now = ms;
    for (let i = 0; i < count; i++, n++)
      controller.enqueue(mockPacket(n % 3, Math.floor(n / 3) % groups));
    if (last) controller.close();
    await nextTick();
  }
  return { ...env, range, loading, receive };
}

test("最后一轨先降速时即使两轮均值还很快也要继续观察", async () => {
  const { mixer: m, data, range, loading, receive, starts } = timedScore("30,30,30,30,3", 0, 5);
  const playing = m.start(data, [0], range, 60, false);
  await nextTick();
  for (const ms of [300, 600, 900, 1050, 1200, 1900]) await receive(ms, 1);
  assert.equal(starts.length, 0);
  await receive(4100);
  assert.equal(starts.length, 0);
  await receive(6300);
  await receive(6500, 3, true);
  await Promise.all([loading, playing]);
  assert.equal(starts.length, 1);
  m.reset();
});

test("慢网按各轮大小等待，无有效权重时保守估算，不额外请求音频", async () => {
  for (const weights of ["100,100,12", null, "100,100,-1", "100,0", "bad"]) {
    const { mixer: m, data, loading, receive, starts, calls, errors } = timedScore(weights);
    const playing = m.start(data, [0], bufferSpan, 60, false);
    await nextTick();
    await receive(700, 1);
    assert.equal(starts.length, 0);
    await receive(3900, 2);
    assert.equal(starts.length, 0);
    await receive(7800);
    assert.equal(starts.length, weights === "100,100,12" ? 1 : 0);
    await receive(8300, 3, true);
    await Promise.all([loading, playing]);
    assert.equal(starts.length, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(errors, []);
    m.reset();
  }
});

test("跨尾循环仅计算实际尾长，缓冲中更换选择或暂停后不误播", async () => {
  for (const action of ["change", "pause", "reset"]) {
    const { mixer: m, data, loading, receive, starts, calls, errors } = timedScore(null, 2);
    await nextTick();
    const playing = m.start(data, [0], bufferSpan, 64, true);
    await nextTick();
    await receive(1900);
    await receive(3800);
    assert.equal(starts.length, 0);
    if (action === "reset") m.reset();
    else if (action === "pause") m.pause();
    const replacement = action === "change" ? m.start(data, [1, 2], bufferSpan, 64, true) : null;
    // 模拟取消后已经在途的字节仍然抵达。
    await receive(5700, 3, true);
    await Promise.all([loading, playing, replacement]);
    assert.equal(starts.length, action === "change" ? 2 : 0);
    if (replacement) assert.deepEqual([...m.job.channels.keys()], [1, 2]);
    assert.equal(calls.length, 1);
    assert.deepEqual(errors, []);
    m.reset();
  }
});

test("在途字节可以补足起播余量，未收到数据时不能仅凭时间流逝起播", async () => {
  let controller, now = 0;
  const { mixer: m, window, data, starts, calls } = mockScore(() => {
    const headers = mockStream([], "flac", 1).headers;
    headers.set("X-Block-Weights", "100000,100000,100000");
    return new Response(new ReadableStream({ start(c) { controller = c; } }), { headers });
  }, 1);
  window.performance.now = () => now;
  const loading = m.prebuffer(data, bufferSpan, 0, 0, () => {});
  const playing = m.start(data, [0], bufferSpan, 60, false);
  await nextTick();
  const packet = new Uint8Array(100006);
  packet.set(mockPacket(0, 0));
  new DataView(packet.buffer).setUint32(2, 100000);
  for (let i = 0; i < 2; i++) {
    now += 3650;
    packet[1] = packet[7] = i;
    controller.enqueue(packet.slice());
    await nextTick();
  }
  now += 700;
  await nextTick();
  assert.equal(starts.length, 0);
  packet[1] = packet[7] = 2;
  controller.enqueue(packet.slice(0, 20000));
  await nextTick();
  assert.equal(starts.length, 1);
  assert.equal(m.renderer.score.state, "loading");
  controller.enqueue(packet.slice(20000));
  controller.close();
  await Promise.all([loading, playing]);
  assert.equal(m.renderer.score.state, "ready");
  assert.equal(calls.length, 1);
  m.reset();
});

test("断流、错误轨号、超长或多余数据不报就绪，手动试听与重试可恢复", async () => {
  for (const broken of [
    [packets[0].slice(0, 8)], [packets[1]], [Uint8Array.of(0, 0, 255, 0, 0, 0)],
    [...packets, new Uint8Array(3)],
  ]) {
    let tries = 0;
    const { mixer: m, data, calls, starts, errors } = mockScore((url) =>
      url.includes("buffer") ? mockStream(tries++ ? packets : broken) : reply());
    const states = [];
    const prepare = (retry) => m.prebuffer(data, bufferSpan, 0, 0, (s) => states.push(s), retry);
    await prepare(false);
    assert.equal(states.at(-1), "error");
    assert.ok(!states.includes("ready"));
    await m.start(data, [2], bufferSpan, 62.1, false);
    assert.equal(starts.length, 1);
    await prepare(true);
    assert.equal(states.at(-1), "ready");
    assert.equal(calls.filter(([u]) => u.includes("buffer")).length, 2);
    assert.deepEqual(errors, []);
    m.reset();
  }
});

test("整谱 FLAC 解码失败时只重试一次 WAV，共享已解码块和正在等待的播放", async () => {
  const bad = packets.map((p) => p.slice());
  bad[1][8] = 0;
  const formats = [];
  const { mixer: m, data, calls, starts, errors } = mockScore((_, options) => {
    formats.push(options.headers.Accept);
    return formats.length === 1 ? mockStream(bad) : mockStream(packets, "wav");
  });
  await Promise.all([
    m.prebuffer(data, bufferSpan, 0, 0, () => {}),
    m.start(data, [0, 1], bufferSpan, 60.5, false),
  ]);
  assert.equal(m.renderer.score.state, "ready");
  assert.deepEqual(formats, ["audio/flac", "audio/wav"]);
  assert.equal(calls[0][0], calls[1][0]);
  assert.equal(starts.length, 2);
  assert.deepEqual(errors, []);
  m.reset();
});

test("禁用预读或在脚本载入时切换视图，不开整谱请求", async () => {
  const { mixer: m, data, window, calls } = mockScore(() => mockStream(packets));
  const lazy = () => m.prebuffer(data, bufferSpan, 0, 0, () => {});
  window.AudioPrep.enabled = () => false;
  await lazy();
  window.AudioPrep.enabled = () => true;
  const started = lazy();
  m.cancelBuffer();
  await started;
  assert.equal(calls.length, 0);
});

test("详情与预取并行，只有同一份谱的同一起点可以接管请求，离开后不再取流", async () => {
  for (const action of ["accept", "different", "hidden", "navigate"]) {
    const { window, mixer: m, data, calls, events, timers } = mockScore(() => mockStream(packets));
    const queued = window.PartMixer.preload(data.stemsUrl);
    assert.equal(calls.length, 1);
    data.queuedScore = queued;
    if (action === "navigate") queued.cancel();
    else if (action === "hidden") {
      window.AudioPrep.enabled = () => false;
      events.visibilitychange();
    } else {
      if (action === "different") data.stemsUrl = "/different/";
      await m.prebuffer(data, bufferSpan, 0, 0, () => {});
      queued.cancel();
      assert.equal(m.renderer.score.state, "ready");
    }
    assert.equal(calls.length, action === "different" ? 2 : 1);
    assert.equal(calls[0][1].aborted, action !== "accept");
    assert.equal(timers.size, 0);
    m.reset();
  }
});
