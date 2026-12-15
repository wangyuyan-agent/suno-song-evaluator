"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

// 运行与网页相同的 Worker 入口，不提供网络或用户文件系统。
const source = readFileSync(join(__dirname, "../src/songeval/web/stems.js"), "utf8");
async function parse(files, start = 0, end = 10, offset = 0) {
  let result;
  const self = { postMessage: (data) => (result = structuredClone(data)) };
  runInNewContext(source, { self, TextDecoder });
  await self.onmessage({ data: { files, start, end, offset } });
  return result;
}
const file = (name, bytes) => Object.assign(new Blob([bytes]), { name });

function midi(...tracks) {
  const chunks = [
    Buffer.from("MThd"),
    Buffer.from([0, 0, 0, 6, 0, tracks.length > 1 ? 1 : 0, 0, tracks.length, 0, 96]),
  ];
  for (const events of tracks) {
    const content = Buffer.from([...events, 0, 255, 47, 0]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(content.length);
    chunks.push(Buffer.from("MTrk"), size, content);
  }
  return file("合奏.mid", Buffer.concat(chunks));
}

test("跨轨速度图、运行状态、中文轨名与选段起点", async () => {
  const label = Buffer.from("长笛");
  // 头一拍为 500 毫秒，第二拍为 1000 毫秒。
  const tempo = [96, 255, 81, 3, 15, 66, 64];
  const flute = [
    0,
    255,
    3,
    label.length,
    ...label,
    0,
    144,
    72,
    70,
    96,
    72,
    0,
    0,
    74,
    70,
    96,
    74,
    0,
  ];
  const data = midi(tempo, flute);
  const { parts } = await parse([data], 120, 121.5, 120);
  assert.equal(parts[0].name, "长笛");
  assert.deepEqual(parts[0].notes, [
    { midi: 72, start_s: 120, end_s: 120.5 },
    { midi: 74, start_s: 120.5, end_s: 121.5 },
  ]);
  const clipped = await parse([data], 0.4, 0.6);
  assert.deepEqual(clipped.parts[0].notes, [
    { midi: 72, start_s: 0.4, end_s: 0.5 },
    { midi: 74, start_s: 0.5, end_s: 0.6 },
  ]);
  assert.match((await parse([data], 120, 121.5)).error, /没有可用音符/);
});

test("单轨 MIDI 按通道分行，和弦保留，鼓组的同时击打合并", async () => {
  const data = midi([
    0, 144, 60, 70, 0, 64, 70, 0, 15, 70, 0, 153, 36, 100, 0, 38, 90, 48, 137, 38, 0, 0, 36, 0, 48,
    128, 60, 0, 0, 64, 0, 0, 15, 0,
  ]);
  const { parts, warning } = await parse([data]);
  assert.deepEqual(
    parts.find((p) => !p.percussion).notes.map((n) => n.midi),
    [60, 64]
  );
  assert.equal(parts.find((p) => p.percussion).notes.length, 1);
  assert.equal(parts.find((p) => p.percussion).instrument, "GM · 鼓组");
  assert.match(warning, /键盘范围/);
});

test("按本段发音时的 GM 音色列出乐器，排除其他片段的换音色事件", async () => {
  const data = midi([0, 192, 40, 0, 144, 64, 70, 96, 64, 0, 0, 192, 73, 0, 144, 69, 70, 96, 69, 0]);
  assert.equal((await parse([data], 0, 0.5)).parts[0].instrument, "GM · 小提琴");
  assert.equal((await parse([data], 0.5, 1)).parts[0].instrument, "GM · 长笛");
  assert.equal((await parse([data])).parts[0].instrument, "GM · 小提琴、长笛");
});

test("MIDI 轨名和乐器名分开，乐器名优先，自定义音色库与未标注音轨不猜乐器", async () => {
  const name = Buffer.from("伴奏");
  const sound = Buffer.from("古筝");
  const note = [0, 144, 64, 70, 96, 64, 0];
  const { parts } = await parse([
    midi(
      [0, 255, 3, name.length, ...name, 0, 255, 4, sound.length, ...sound, 0, 192, 0, ...note],
      [0, 176, 32, 1, 0, 192, 40, ...note],
      note,
      [0, 192, 0, ...note]
    ),
  ]);
  assert.equal(parts[0].name, "伴奏");
  assert.deepEqual(
    parts.map((part) => part.instrument),
    ["古筝", "", "", "GM · 三角钢琴"]
  );
});

function wave(name, bits, hz) {
  const rate = 12000,
    stride = bits / 8,
    size = rate * 4 * stride;
  const out = Buffer.alloc(44 + size);
  out.write("RIFF");
  out.writeUInt32LE(size + 36, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(bits === 32 ? 3 : 1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * stride, 28);
  out.writeUInt16LE(stride, 32);
  out.writeUInt16LE(bits, 34);
  out.write("data", 36);
  out.writeUInt32LE(size, 40);
  for (let frame = 0; frame < rate * 4; frame++) {
    const t = frame / rate;
    if (t >= 1 && t < 2) continue;
    const x = 0.6 * Math.sin(2 * Math.PI * hz * t);
    if (bits === 32) out.writeFloatLE(x, 44 + frame * stride);
    else out.writeIntLE(Math.round(x * 2 ** (bits - 1)), 44 + frame * stride, stride);
  }
  return file(name + ".wav", out);
}

test("WAV 主音高、静音间隔与跨 3 秒分块的延音", async () => {
  const files = [wave("钢琴", 16, 440), wave("贝斯", 24, 110), wave("笛", 32, 587.33)];
  const { parts } = await parse(files, 18, 22, 18);
  assert.deepEqual(
    parts.map((p) => p.notes.map((n) => n.midi)),
    [
      [69, 69],
      [45, 45],
      [74, 74],
    ]
  );
  for (const { notes } of parts) {
    assert.equal(notes[0].start_s, 18);
    assert.ok(notes[0].end_s <= 19.05);
    assert.ok(notes[1].start_s >= 19.9 && notes[1].end_s >= 21.9 && notes[1].end_s <= 22);
  }
});

test("破损分轨、无声文件与轨道数上限返回可读反馈", async () => {
  for (const f of [
    file("bad.mid", "MThd"),
    file("bad.wav", "RIFF"),
    midi([0, 144, 60]),
    midi([0, 128, 128, 1]),
    file("bad.mp3", ""),
  ]) {
    const result = await parse([f]);
    assert.match(result.error, /分轨|文件|WAV/);
    assert.equal(result.parts, undefined);
  }
  assert.match((await parse([wave("静音", 16, 0)])).error, /没有可用音符/);
  const track = [0, 144, 60, 70, 96, 60, 0];
  assert.match((await parse([midi(...Array(13).fill(track))])).error, /12 条声部/);
});

async function render(data) {
  let result;
  const self = { postMessage: (data) => (result = structuredClone(data)) };
  runInNewContext(source, { self, TextDecoder });
  await self.onmessage({ data: { id: 874, type: "render", offset: 0, ...data } });
  assert.equal(result.id, 874);
  return result;
}

test("WAV 按原采样独听，保留分轨序号、休止和首尾对齐", async () => {
  const files = [wave("主唱", 16, 440), wave("吉他", 24, 330), wave("低音", 32, 110)];
  const { parts } = await parse(files, 80, 85, 80);
  assert.deepEqual(
    parts.map((p) => p.fileIndex),
    [0, 1, 2]
  );
  for (const [i, hz] of [440, 330, 110].entries()) {
    const { rate, output } = await render({
      file: files[parts[i].fileIndex],
      start: 80.5,
      end: 84.5,
      offset: 80,
    });
    assert.equal(rate, 12000);
    assert.equal(output.length, 1);
    const [x] = output;
    assert.equal(x.length, 4 * rate);
    for (let j = 0; j < x.length; j += 37) {
      const t = 0.5 + j / rate;
      const expected = (t >= 1 && t < 2) || t >= 4 ? 0 : 0.6 * Math.sin(2 * Math.PI * hz * t);
      assert.ok(Math.abs(x[j] - expected) < 0.00004, "所选音轨波形不符");
    }
  }
});

test("立体声反相分轨即使无法测出音高也能独听，保持两声道差异", async () => {
  const data = Buffer.from(await wave("环境", 16, 220).arrayBuffer());
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(4, 32);
  for (let i = 44; i < data.length; i += 4) data.writeInt16LE(-data.readInt16LE(i), i + 2);
  const stereo = file("环境.wav", data);
  const { parts } = await parse([stereo], 0, 2);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].notes.length, 0);
  const { output } = await render({ file: stereo, start: 0, end: 2 });
  assert.equal(output.length, 2);
  assert.ok(output[0].some((x) => x > 0.5));
  assert.ok(output[0].every((x, i) => x === -output[1][i]));
});

test("MIDI 合成保留力度、休止和跨块相位，打击乐并发逐个保留", async () => {
  const score = midi([
    48, 144, 69, 80, 48, 128, 69, 0, 0, 153, 36, 76, 0, 38, 98, 48, 137, 36, 0, 0, 38, 0,
  ]);
  const { parts } = await parse([score], 50, 51, 50);
  const events = parts.find((p) => !p.percussion).performance;
  assert.deepEqual(events[0].slice(0, 4), [69, 50.25, 50.5, 80]);
  const drums = parts.find((p) => p.percussion);
  assert.equal(drums.notes.length, 1);
  assert.equal(drums.performance.length, 2);
  const full = await render({ events, start: 50, end: 51 });
  const a = await render({ events, start: 50, end: 50.4 });
  const b = await render({ events, start: 50.4, end: 51 });
  const joined = new Float32Array([...a.output[0], ...b.output[0]]);
  assert.equal(joined.length, 32000);
  assert.ok(joined.every((x, i) => Math.abs(x - full.output[0][i]) < 1e-6));
  assert.ok(joined.slice(0, 8000).every((x) => x === 0));
  assert.ok(joined.slice(8000, 16000).some((x) => x > 0.05));
  assert.ok(joined.slice(24000).every((x) => x === 0));
  const played = await render({ events: drums.performance, percussion: true, start: 50, end: 51 });
  assert.ok(played.output[0].some((x) => Math.abs(x) > 0.025));
});

test("WAV 解码失败和过大分块只返回可重试的读取错误", async () => {
  const broken = file("短.wav", "RIFF");
  for (const item of [
    { file: broken, start: 0, end: 1 },
    { events: [], start: 0, end: 60 },
  ]) {
    const result = await render(item);
    assert.match(result.error, /读取失败/);
    assert.equal(result.output, undefined);
  }
});

test("跨轨弯音轮与 RPN 范围按通道生效，试听跨块保持相位", async () => {
  const controls = [
    0, 176, 101, 0, 0, 100, 0, 0, 6, 12,
    48, 224, 0, 96, 48, 0, 64, 48, 0, 0, 24, 176, 121, 0,
  ];
  const notes = [
    0, 192, 25, 0, 144, 69, 84, 0, 145, 60, 72,
    96, 144, 67, 84, 96, 128, 69, 0, 0, 67, 0, 0, 129, 60, 0,
  ];
  const { parts } = await parse([midi(controls, notes)], 100, 101, 100);
  const { performance: events, bends } = parts[0];
  assert.deepEqual(bends.map((b) => [b.time, b.semitones]), [
    [100.25, 6], [100.5, 0], [100.75, -12], [100.875, 0],
  ]);
  assert.equal(parts[1].bends, undefined);
  const pcm = async (start, end, points) =>
    (await render({ events, bends: points, start, end })).output[0];
  const full = await pcm(100, 101, bends);
  const plain = await pcm(100, 101);
  assert.ok(full.slice(0, 8000).every((s, i) => s === plain[i]));
  assert.ok(full.slice(8100, 15800).some((s, i) => Math.abs(s - plain[i + 8100]) > 0.01));
  const suffix = await pcm(100.625, 101, bends.slice(1));
  assert.ok(suffix.every((s, i) => Math.abs(s - full[i + 20000]) < 1e-6));
});

test("默认弯音范围、起始弯音与同刻回中不改变原谱品位", async () => {
  const score = midi([0, 224, 0, 96, 0, 144, 65, 80, 48, 224, 0, 0, 0, 0, 64, 48, 128, 65, 0]);
  const { parts: [guitar] } = await parse([score]);
  assert.deepEqual(guitar.bends.map((b) => b.semitones), [1, 0]);
  assert.equal(guitar.notes[0].midi, 65);
  assert.equal(guitar.notes[0].end_s, 0.5);
});
