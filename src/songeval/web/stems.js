"use strict";

// 只读用户选择的 File。全部解析和测音在独立线程完成，不上传文件或写入浏览器存储。
const bytes = (v, i, count) => String.fromCharCode(...new Uint8Array(v.buffer, i, count));
const fileTitle = (file) => file.name.replace(/\.(wav|midi?)$/i, "").slice(0, 50);
// 只在文件显式指定音色时使用 GM 对照名。自定义音色库和未标注的轨道不默认成钢琴。
const gmSounds = [
  "三角钢琴 明亮钢琴 电声三角钢琴 酒吧钢琴 电钢琴Ⅰ 电钢琴Ⅱ 羽管键琴 击弦键琴",
  "钢片琴 钟琴 八音盒 颤音琴 马林巴 木琴 管钟 扬琴",
  "拉杆风琴 打击风琴 摇滚风琴 管风琴 簧风琴 手风琴 口琴 班多钮琴",
  "尼龙弦吉他 钢弦吉他 爵士电吉他 清音电吉他 闷音电吉他 过载吉他 失真吉他 吉他泛音",
  "原声贝斯 指弹贝斯 拨片贝斯 无品贝斯 击弦贝斯Ⅰ 击弦贝斯Ⅱ 合成贝斯Ⅰ 合成贝斯Ⅱ",
  "小提琴 中提琴 大提琴 低音提琴 弦乐震音 弦乐拨奏 竖琴 定音鼓",
  "弦乐合奏Ⅰ 弦乐合奏Ⅱ 合成弦乐Ⅰ 合成弦乐Ⅱ 合唱 人声 合成人声 乐团重击",
  "小号 长号 大号 弱音小号 圆号 铜管合奏 合成铜管Ⅰ 合成铜管Ⅱ",
  "高音萨克斯 中音萨克斯 次中音萨克斯 上低音萨克斯 双簧管 英国管 巴松 单簧管",
  "短笛 长笛 竖笛 排箫 瓶口吹奏 尺八 口哨 陶笛",
  "方波主奏 锯齿波主奏 汽笛主奏 气声主奏 弹拨主奏 人声主奏 五度主奏 贝斯主奏",
  "幻想铺底 暖铺底 复音铺底 合唱铺底 弓弦铺底 金属铺底 光环铺底 扫频铺底",
  "雨声 电影音效 水晶音效 氛围音效 明亮音效 精灵音效 回声音效 科幻音效",
  "西塔琴 班卓琴 三味线 日本筝 卡林巴 风笛 民谣提琴 唢呐类簧管",
  "铃铛 阿哥哥铃 钢鼓 木鱼 太鼓 通鼓 合成鼓 反向镲",
  "吉他换把声 呼吸声 海浪 鸟鸣 电话铃 直升机 掌声 音效",
]
  .join(" ")
  .split(" ");
function check(valid, message = "分轨数据不完整，请重新导出。") {
  if (!valid) throw new Error(message);
}
function clipped(midi, a, b, span) {
  const start_s = Math.max(span.start, a + span.offset);
  const end_s = Math.min(span.end, b + span.offset);
  return end_s > start_s ? { midi, start_s, end_s } : null;
}

// 弯音按通道生效。按 RPN 0,0 读取范围，缺省为上下两个半音。
// 累计与原速的时间差，分块合成或中途跳入也能恢复相同的相位。
function pitchCurve(controls, time, offset) {
  let msb = 127, lsb = 127, coarse = 2, fine = 0, wheel = 0;
  const curve = [];
  for (const { tick, op, m, vel } of controls.sort((a, b) => a.tick - b.tick)) {
    if (op === 14) wheel = (vel << 7) + m - 8192;
    else if (m === 101) msb = vel;
    else if (m === 100) lsb = vel;
    else if (m === 98 || m === 99) msb = lsb = 127;
    else if (m === 121) {
      msb = lsb = 127;
      wheel = 0;
    } else if (!msb && !lsb) {
      if (m === 6) coarse = vel;
      if (m === 38) fine = Math.min(99, vel);
    }
    const semitones = (coarse + fine / 100) * wheel / 8192;
    const at = time(tick) + offset;
    if (curve.at(-1)?.time === at) curve.pop();
    const last = curve.at(-1);
    if (semitones === (last?.semitones ?? 0)) continue;
    curve.push({ time: at, semitones, rate: 2 ** (semitones / 12), delta: pitchDelta(last, at) });
  }
  return curve;
}

function pitchDelta(point, time) {
  return point ? point.delta + (time - point.time) * (point.rate - 1) : 0;
}

function pitchAt(points, time) {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].time <= time) lo = mid + 1;
    else hi = mid;
  }
  return points[lo - 1];
}

// 标准 MIDI 的全局速度图。格式 1 中速度标记通常在不含任何音符的第一轨。
async function readMidi(file, span) {
  check(file.size <= 8 * 1024 * 1024, "单个 MIDI 文件请控制在 8 MB 以内。");
  const v = new DataView(await file.arrayBuffer());
  check(v.byteLength >= 14 && bytes(v, 0, 4) === "MThd", "请选择标准 MIDI 文件。");
  const format = v.getUint16(8),
    count = v.getUint16(10),
    ppq = v.getUint16(12);
  check(
    v.getUint32(4) >= 6 && count && count <= 128 && format <= 1 && ppq && ppq < 0x8000,
    "仅支持按拍记时的标准 MIDI 格式 0 或 1。"
  );
  const tempos = [{ tick: 0, value: 500000 }],
    voices = [], controls = new Map();
  const decoder = new TextDecoder();
  let offset = 8 + v.getUint32(4),
    total = 0,
    skipped = 0;
  for (let i = 0; i < count; i++) {
    check(offset + 8 <= v.byteLength && bytes(v, offset, 4) === "MTrk");
    let pos = offset + 8,
      tick = 0,
      status = 0,
      title = "",
      instrument = "";
    const stop = pos + v.getUint32(offset + 4);
    check(stop <= v.byteLength);
    offset = stop;
    const tracks = new Map(),
      programs = new Map(),
      banks = new Map(),
      pressed = new Map();
    const read = () => {
      check(pos < stop);
      return v.getUint8(pos++);
    };
    const variable = () => {
      let value = 0;
      for (let j = 0; j < 4; j++) {
        const x = read();
        value = value * 128 + (x & 127);
        if (x < 128) return value;
      }
      throw Error("MIDI 时间码无效。");
    };
    while (pos < stop) {
      check(++total < 300000, "MIDI 事件过多，请单独导出所需声部。");
      tick += variable();
      let code = read();
      if (code < 128) {
        check(status);
        pos--;
        code = status;
      }
      if (code === 255 || code === 240 || code === 247) {
        status = 0;
        const type = code === 255 ? read() : -1,
          size = variable();
        check(pos + size <= stop);
        if (type === 81 && size === 3) {
          const value = v.getUint16(pos) * 256 + v.getUint8(pos + 2);
          check(value > 0);
          tempos.push({ tick, value });
        } else if (type === 3 || type === 4) {
          const s = decoder
            .decode(new Uint8Array(v.buffer, pos, Math.min(200, size)))
            .replace(/[\x00-\x1f\u202a-\u202e]/g, "")
            .trim()
            .slice(0, 50);
          if (type === 3) title = s;
          else instrument = s;
        }
        pos += size;
        if (type === 47) break;
        continue;
      }
      check(code < 240 && code >= 128);
      status = code;
      const channel = code & 15,
        op = code >> 4,
        m = read(),
        vel = op === 12 || op === 13 ? 0 : read();
      check(m < 128 && vel < 128);
      if (op === 11 && (m === 0 || m === 32)) {
        const prev = banks.get(channel) || 0;
        banks.set(channel, m === 0 ? (vel << 7) | (prev & 127) : (prev & ~127) | vel);
      }
      if (channel !== 9 && (op === 14 || (op === 11 && [6, 38, 98, 99, 100, 101, 121].includes(m)))) {
        if (!controls.has(channel)) controls.set(channel, []);
        controls.get(channel).push({ tick, op, m, vel });
      }
      if (op === 12) programs.set(channel, banks.get(channel) ? undefined : gmSounds[m]);
      if (op !== 8 && op !== 9) continue;
      const key = channel * 128 + m;
      if (pressed.has(key)) {
        if (!tracks.has(channel)) tracks.set(channel, []);
        const on = pressed.get(key);
        tracks.get(channel).push([m, on.tick, tick, on.sound, on.velocity]);
        pressed.delete(key);
      }
      if (op === 9 && vel > 0)
        pressed.set(key, { tick, sound: programs.get(channel), velocity: vel });
    }
    for (const [channel, events] of tracks) {
      const name = title || instrument || fileTitle(file) || "音轨 " + (i + 1);
      voices.push({
        name: name + (tracks.size > 1 ? " · " + (channel + 1) : ""),
        instrument,
        channel,
        percussion: channel === 9,
        events,
      });
    }
  }
  tempos.sort((a, b) => a.tick - b.tick);
  let last = tempos[0];
  last.seconds = 0;
  for (const t of tempos) {
    t.seconds = last.seconds + ((t.tick - last.tick) * last.value) / (ppq * 1e6);
    last = t;
  }
  const time = (tick) => {
    let low = 0,
      high = tempos.length;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (tempos[mid].tick <= tick) low = mid;
      else high = mid;
    }
    const t = tempos[low];
    return t.seconds + ((tick - t.tick) * t.value) / (ppq * 1e6);
  };
  const curves = new Map();
  for (const [channel, points] of controls)
    curves.set(channel, pitchCurve(points, time, span.offset));
  const parts = voices.map(({ name, events, percussion, instrument, channel }) => {
    const bends = curves.get(channel);
    const notes = [];
    const performance = [];
    const sounds = new Set();
    for (const [pitch, a, b, sound, velocity] of events) {
      if (!percussion && (pitch < 21 || pitch > 108)) {
        skipped++;
        continue;
      }
      const n = clipped(pitch, time(a), time(b), span);
      if (n) {
        notes.push(n);
        // 谱面可合并同时敲击的鼓点。试听保留每个事件及其实际力度和起点。
        performance.push([
          pitch,
          time(a) + span.offset,
          n.end_s,
          velocity,
          sound || instrument || name,
        ]);
        if (bends?.length) {
          const attack = performance.at(-1)[1];
          performance.at(-1).push(pitchDelta(pitchAt(bends, attack), attack));
        }
        if (sound) sounds.add(sound);
      }
    }
    const gm = percussion ? "鼓组" : Array.from(sounds).join("、");
    // 轨名由制作者指定。谱行优先标出乐器，多个音色交替时仍用轨名，完整列表放在谱上方。
    return {
      name,
      performance,
      ...(bends?.length ? { bends } : {}),
      notes,
      percussion,
      instrument: instrument || (gm ? "GM · " + gm : ""),
      staffName: instrument || (percussion || sounds.size === 1 ? gm : ""),
    };
  });
  return { parts, skipped };
}

// 分块读取 PCM WAV，避免把整首高采样率音频拷进内存。只估计本轨的主要基频。
async function waveInfo(file) {
  const part = async (a, b) => new DataView(await file.slice(a, b).arrayBuffer());
  const hd = await part(0, 12);
  check(
    hd.byteLength === 12 && bytes(hd, 0, 4) === "RIFF" && bytes(hd, 8, 4) === "WAVE",
    "请选择未压缩的 PCM 或浮点 WAV。"
  );
  let pos = 12,
    format,
    rate,
    bits,
    stride,
    channels;
  for (let i = 0; i < 128 && pos + 8 <= file.size; i++) {
    const data = await part(pos, pos + 48);
    const name = bytes(data, 0, 4),
      size = data.getUint32(4, true);
    pos += 8;
    check(pos + size <= file.size);
    if (name === "fmt ") {
      check(size >= 16);
      format = data.getUint16(8, true);
      if (format === 65534 && size >= 40) format = data.getUint16(32, true);
      channels = data.getUint16(10, true);
      rate = data.getUint32(12, true);
      stride = data.getUint16(20, true);
      bits = data.getUint16(22, true);
      check(
        ((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && bits === 32)) &&
          channels >= 1 &&
          channels <= 8 &&
          rate >= 8000 &&
          rate <= 192000 &&
          stride === (bits / 8) * channels,
        "请导出 8–192 kHz 的 PCM WAV 或 32 位浮点 WAV。"
      );
    } else if (name === "data") {
      check(stride);
      const sample = (v, p) => {
        if (format === 3) return v.getFloat32(p, true);
        if (bits === 8) return (v.getUint8(p) - 128) / 128;
        if (bits === 16) return v.getInt16(p, true) / 32768;
        if (bits === 24) return (v.getInt8(p + 2) * 65536 + v.getUint16(p, true)) / 8388608;
        return v.getInt32(p, true) / 2147483648;
      };
      return { pos, rate, stride, channels, sample, frames: Math.floor(size / stride) };
    }
    pos += size + (size % 2);
  }
  throw Error("WAV 没有可读取的音频。");
}

const rate = 6000,
  step = 180;
function detect(samples, start) {
  // 累积均值归一化差分（YIN）。最早的可信周期抑制八度误判。
  let energy = 0,
    total = 0;
  for (let i = 0; i < 300; i++) energy += samples[start + i] ** 2;
  if (!(energy > 0.0003)) return 0;
  const d = new Float64Array(156);
  for (let lag = 1; lag < d.length; lag++) {
    let diff = 0;
    for (let i = start; i < start + 300; i++) diff += (samples[i] - samples[i + lag]) ** 2;
    total += diff;
    d[lag] = total > 0 ? (diff * lag) / total : 1;
    if (lag >= 5 && d[lag - 1] < 0.19 && d[lag - 1] <= d[lag] && d[lag - 1] < d[lag - 2]) {
      const middle = d[lag - 1];
      const shift = (0.5 * (d[lag - 2] - d[lag])) / (d[lag - 2] + d[lag] - 2 * middle);
      const pitch = Math.round(69 + 12 * Math.log2(rate / (lag - 1 + shift) / 440));
      return pitch >= 28 && pitch <= 88 ? pitch : 0;
    }
  }
  return 0;
}
async function readWave(file, span) {
  const { pos, rate: sr, stride, channels, sample, frames } = await waveInfo(file);
  const begin = Math.max(0, span.start - span.offset);
  const end = Math.min(frames / sr, span.end - span.offset);
  const name = fileTitle(file);
  const percussion = /(?:drums?|percussion|鼓|打击乐)/i.test(name);
  const notes = [];
  const pitches = [];
  let previousEnergy = 0,
    audible = false;
  for (let base = 0; base < end - begin; base += 3) {
    const from = Math.round((begin + base) * sr),
      to = Math.min(frames, Math.ceil(Math.min(begin + base + 3.08, end) * sr));
    const v = new DataView(await file.slice(pos + stride * from, pos + stride * to).arrayBuffer());
    const samples = new Float32Array(3 * rate + 480);
    for (let i = 0; i < samples.length; i++) {
      const lo = Math.floor((i * sr) / rate),
        hi = Math.min(to - from, Math.floor(((i + 1) * sr) / rate));
      if (hi <= lo) break;
      let sum = 0;
      for (let frame = lo; frame < hi; frame++) {
        for (let c = 0; c < channels; c++) {
          const value = sample(v, frame * stride + (c * stride) / channels);
          if (!Number.isFinite(value)) throw Error("WAV 包含无效音频采样。");
          if (Math.abs(value) > 0.0001) audible = true;
          sum += value;
        }
      }
      samples[i] = sum / ((hi - lo) * channels);
    }
    for (let i = 0; i < 3 * rate && base + i / rate < end - begin; i += step) {
      if (percussion) {
        let energy = 0;
        for (let j = i; j < i + step; j++) energy += samples[j] ** 2;
        const t = begin + base + i / rate;
        if (energy > 0.006 && energy > 3.5 * previousEnergy) {
          const n = clipped(36, t, Math.min(end, t + 0.08), span);
          if (n) notes.push(n);
        }
        previousEnergy = energy;
      } else pitches.push(detect(samples, i));
    }
  }
  const smooth = pitches.map((m, i) =>
    pitches[i - 1] === pitches[i + 1] ? pitches[i - 1] || m : m
  );
  for (let i = 0; i < smooth.length; ) {
    let j = i + 1;
    while (j < smooth.length && smooth[j] === smooth[i]) j++;
    if (smooth[i] && j - i >= 3) {
      const n = clipped(
        smooth[i],
        begin + (i * step) / rate,
        Math.min(end, begin + (j * step) / rate),
        span
      );
      if (n) notes.push(n);
    }
    i = j;
  }
  return { name, percussion, notes, audible };
}

self.onmessage = async ({ data }) => {
  if (data.type === "render") return renderChunk(data);
  try {
    const parts = [],
      kinds = new Set();
    let omitted = 0,
      skipped = 0;
    for (const [fileIndex, f] of data.files.entries()) {
      const isMidi = /\.midi?$/i.test(f.name);
      check(isMidi || /\.wav$/i.test(f.name), "只支持标准 MIDI 与独立 WAV 分轨。");
      kinds.add(isMidi ? "MIDI 事件" : "WAV 估计");
      const result = isMidi
        ? await readMidi(f, data)
        : { parts: [await readWave(f, data)], skipped: 0 };
      skipped += result.skipped;
      for (const part of result.parts) {
        if (!part.notes.length && !part.audible) {
          omitted++;
          continue;
        }
        if (!isMidi) part.fileIndex = fileIndex;
        part.notes.sort((a, b) => a.start_s - b.start_s || a.midi - b.midi);
        if (part.percussion)
          part.notes = part.notes.filter((n, i, a) => !i || n.start_s !== a[i - 1].start_s);
        for (let i = 0; i < part.notes.length - 180; i++) {
          check(
            part.notes[i + 180].start_s - part.notes[i].start_s > 1,
            "音符过密，请简化 MIDI 后再试。"
          );
        }
        if (parts.some((p) => p.name === part.name)) part.name += " · " + (parts.length + 1);
        parts.push(part);
      }
    }
    check(parts.length > 0, "这段时间没有可用音符。请核对曲目和分轨起点。");
    check(parts.length <= 12, "超过 12 条声部。请只导出要对照的分轨。");
    const warnings = [];
    if (omitted) warnings.push(omitted + " 条轨道在此处没有可辨音符。");
    if (skipped) warnings.push("钢琴键盘范围外的 MIDI 音已省略。");
    self.postMessage({
      parts,
      legend: "本地分轨 · " + Array.from(kinds).join(" / "),
      warning: warnings.join(" "),
    });
  } catch (e) {
    self.postMessage({
      error: e instanceof RangeError ? "分轨数据不完整，请重新导出。" : e.message,
    });
  }
};

// 播放和读谱分开。WAV 直接按原采样解码，读谱时的降采样、基频和休止符不影响回放。
async function waveChunk(file, start, end, offset) {
  const { pos, rate, frames, stride, channels, sample } = await waveInfo(file);
  const begin = Math.round((start - offset) * rate);
  const count = Math.round((end - offset) * rate) - begin;
  const left = Math.max(0, begin),
    right = Math.min(frames, begin + count);
  const output = Array.from({ length: Math.min(channels, 2) }, () => new Float32Array(count));
  if (right > left) {
    const v = new DataView(
      await file.slice(pos + left * stride, pos + right * stride).arrayBuffer()
    );
    for (let n = left; n < right; n++) {
      for (let c = 0; c < channels; c++) {
        const x = sample(v, (n - left) * stride + (c * stride) / channels);
        check(Number.isFinite(x), "WAV 包含无效音频采样。");
        output[c % 2][n - begin] += x / Math.ceil((channels - (c % 2)) / 2);
      }
    }
  }
  return { rate, output };
}

// 本地 MIDI 用包络和泛音合成，弯音与指板共用同一条曲线。
function midiChunk(events, percussion, start, end, bends) {
  const rate = 32000;
  const samples = new Float32Array(Math.round(end * rate) - Math.round(start * rate));
  const tau = 2 * Math.PI;
  const harmonics = [1, 0.32, 0.16, 0.07];
  for (const [midi, attack, off, velocity, name, initial = 0] of events) {
    const pitched = !percussion;
    const pluck = /吉他|弹拨|拨弦|筝|琴弦|贝斯|guitar|bass|pluck/i.test(name);
    const sustained =
      /唱|人声|弦乐|提琴|哼|笛|管|萨克斯|风琴|vocal|voice|choir|violin|flute|sax/i.test(name);
    const f = 440 * 2 ** ((midi - 69) / 12);
    const amp = 0.18 * (velocity / 100) ** 1.4;
    const duration = off - attack;
    const release = percussion ? 0.38 : sustained ? 0.08 : 0.23;
    const lo = Math.max(0, Math.round(attack * rate) - Math.round(start * rate));
    const hi = Math.min(
      samples.length,
      Math.round((off + release) * rate) - Math.round(start * rate)
    );
    const t0 = Math.round(start * rate) / rate - attack;
    if (lo >= hi) continue;
    let k = -1;
    for (let i = lo; i < hi; i++) {
      const t = Math.max(0, t0 + i / rate);
      if (!pitched) {
        const kick = midi <= 36,
          hat = midi >= 42 && midi !== 45 && midi !== 47;
        let seed = Math.imul(1664525, Math.floor(t * rate) + midi * 177);
        seed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
        const noise = (seed ^ (seed >>> 16)) / 2147483648;
        const hit = kick ? Math.sin(tau * (51 * t + 3 * (1 - Math.exp(-30 * t)))) : noise;
        samples[i] += amp * hit * Math.exp(-(kick ? 16 : hat ? 38 : 21) * t);
        continue;
      }
      let elapsed = t, frequency = f;
      if (bends?.length) {
        const at = t + attack;
        while (k + 1 < bends.length && bends[k + 1].time <= at) k++;
        elapsed += pitchDelta(bends[k], at) - initial;
        if (k >= 0) frequency *= bends[k].rate;
      }
      if (frequency >= rate * 0.46) continue;
      const phase = tau * f * elapsed + (sustained ? 0.09 * Math.sin(32 * t) : 0);
      const envelope =
        Math.min(1, t / (sustained ? 0.024 : 0.003)) *
        Math.exp((-Math.max(0, t - duration) * 6) / release);
      const decay = sustained ? 0.08 : pluck ? 3.8 : 1.1;
      let value = Math.sin(phase);
      for (let h = 2; h <= 4 && frequency * h < rate * 0.46; h++) {
        value += harmonics[h - 1] * Math.sin(phase * h) * Math.exp(-t * decay * (h - 1) * 0.8);
      }
      samples[i] += value * amp * envelope * Math.exp(-decay * t);
    }
  }
  return { rate, output: [samples] };
}

async function renderChunk({ id, file, start, end, offset, events, percussion, bends }) {
  try {
    check(end > start && end - start <= 8.001, "分轨片段时间无效。");
    const result = file
      ? await waveChunk(file, start, end, offset)
      : midiChunk(events, percussion, start, end, bends);
    self.postMessage(
      { id, ...result },
      result.output.map((v) => v.buffer)
    );
  } catch {
    self.postMessage({ id, error: "分轨读取失败，请检查原文件并重新选择。" });
  }
}
