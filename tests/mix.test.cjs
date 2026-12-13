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
function session(get = reply) {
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
    addEventListener: (name, fn) => (events[name] = fn),
    AudioContext: class {
      constructor() {
        return ctx;
      }
    },
  };
  const sandbox = {
    window,
    AbortController,
    HTMLMediaElement: Media,
    document: {
      addEventListener: window.addEventListener,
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
