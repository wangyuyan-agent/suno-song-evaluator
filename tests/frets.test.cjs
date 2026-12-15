"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const js = readFileSync(join(__dirname, "../src/songeval/web/frets.js"));
const guide = import("data:text/javascript;base64," + js.toString("base64"));
const event = (midi, start_s = 0, end_s = 1) => ({ midi, start_s, end_s });

test("仅对明确命名的吉他、贝斯显示跟奏，尊重 MIDI 音色和打击乐标记", async () => {
  const { instrument } = await guide;
  const notes = [event(55)];
  for (const name of ["低音拨弦", "木管", "主唱", "合成贝斯Ⅰ", "吉他换把声", "Bass drum", "Double Bass"])
    assert.equal(instrument({ name, notes }), null);
  assert.equal(instrument({ name: "木吉他", notes, percussion: true }), null);
  assert.equal(instrument({ name: "Guitar", notes: [] }), null);
  assert.equal(instrument({ name: "Guitar", notes, staffName: "弦乐合奏" }), null);
  assert.equal(instrument({ name: "Track", notes, staffName: "钢弦吉他" }).open.length, 6);
  assert.equal(instrument({ name: "Bass Guitar", notes }).open.length, 4);
});

test("标准调弦按实音定位，和弦用不同的弦，保留未映射音", async () => {
  const { arrange } = await guide;
  for (const [name, midi] of [["木吉他", [64,59,55,50,45,40]], ["贝斯", [43,38,33,28]]]) {
    const notes = [...midi.map((m) => event(m)), event(0, 1, 2), event(108, 1, 2)];
    const saved = JSON.stringify(notes);
    const result = arrange({ name, notes });
    assert.equal(result.omitted, 2);
    assert.equal(result.events.length, 1);
    assert.deepEqual(result.events[0].positions.map((p) => p.fret), midi.map(() => 0));
    assert.deepEqual(result.events[0].positions.map((p) => p.string), midi.map((_, i) => i + 1));
    assert.equal(JSON.stringify(notes), saved);
  }
});

test("为后续延音留弦，全曲规划保持弦品和音高一一对应", async () => {
  const { arrange } = await guide;
  const notes = [event(65,0,0.9), event(67,0.3,0.85), event(69,0.7,1.7), event(53,0.8,1.25)];
  const result = arrange({ name: "Acoustic Guitar", notes });
  assert.equal(result.omitted, 0);
  const strings = new Set();
  for (const n of notes) {
    const p = result.positions.get(n);
    assert.equal(n.midi, result.spec.open[p.string - 1] + p.fret);
    assert.ok(p.fret >= 0 && p.fret <= 22);
    strings.add(p.string);
  }
  assert.equal(strings.size, notes.length);
  assert.deepEqual(arrange({ name: "GTR", notes: notes.slice().reverse() }).events, result.events);
});

test("超过弦数时不会挤占正在发声的弦，休止后可以重用", async () => {
  const { arrange } = await guide;
  const chord = [64,59,55,50,45,40].map((m) => event(m));
  const part = { name: "电吉他", notes: [...chord, event(42, 0.1, 0.6), event(40, 1, 1.6)] };
  const result = arrange(part);
  assert.equal(result.omitted, 1);
  for (const {note, string, fret} of result.positions.values()) {
    assert.equal(note.midi, result.spec.open[string - 1] + fret);
    for (const p of result.positions.values())
      if (p !== result.positions.get(note) && p.string === string)
        assert.ok(p.note.start_s >= note.end_s || p.note.end_s <= note.start_s);
  }
});
