// 按实音计算，第一弦在上。弦位是一种可行的读谱提示，录音本身没有手指信息。
const guitar = { name: "吉他", open: [64, 59, 55, 50, 45, 40], frets: 22 };
const bass = { name: "贝斯", open: [43, 38, 33, 28], frets: 20 };

export function instrument(part) {
  if (part.percussion || !part.notes?.length) return null;
  const name = part.staffName || part.instrument || part.name || "";
  if (/、|合成贝斯|贝斯主奏|换把声|synth.*bass|double bass|bassoon|bass drum|contrabass/i.test(name)) return null;
  if (/贝斯|贝司|低音吉他|\bbass\b/i.test(name)) return bass;
  return /吉他|guitar|\bgtr\b/i.test(name) ? guitar : null;
}

// 同时发声的音不能抢同一根弦。保留若干相近的候选，把后续延音也纳入选位；
// 手指跨度只是保守的排谱规则。超出音域或无法兼顾的音留在五线谱上。
export function arrange(part) {
  const spec = instrument(part);
  if (!spec) return null;
  const notes = [...part.notes].sort((a, b) => a.start_s - b.start_s || b.midi - a.midi);
  let paths = [{ held: Array(spec.open.length).fill(null), hand: 3, cost: 0, tail: null }];
  for (const note of notes) {
    const candidates = [];
    for (const path of paths) {
      let low = Infinity, high = 0;
      const held = path.held.map((p) => {
        if (!p || p.note.end_s <= note.start_s) return null;
        if (p.fret) {
          low = Math.min(low, p.fret);
          high = Math.max(high, p.fret);
        }
        return p;
      });
      for (let s = 0; s < spec.open.length; s++) {
        const fret = note.midi - spec.open[s];
        if (held[s] || !Number.isInteger(fret) || fret < 0 || fret > spec.frets) continue;
        const lo = fret ? Math.min(low, fret) : low;
        const width = Math.max(0, Math.max(high, fret) - lo);
        if (width > (lo >= 5 ? 5 : 4)) continue;
        const pos = { note, string: s + 1, fret };
        const next = held.slice();
        next[s] = pos;
        candidates.push({
          held: next,
          hand: fret || path.hand,
          cost: path.cost + Math.abs((fret || path.hand) - path.hand) + fret * 0.24 + width,
          tail: { pos, previous: path.tail },
        });
      }
      // 错开一个音也可能让之后一整组和音可读。
      candidates.push({ ...path, held, cost: path.cost + 100 });
    }
    candidates.sort((a, b) => a.cost - b.cost);
    const seen = new Set();
    paths = [];
    for (const path of candidates) {
      const key = path.hand + "/" + path.held.map((p) => p && p.fret + ":" + p.note.end_s).join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push(path);
      if (paths.length === 10) break;
    }
  }
  const positions = new Map(), events = [];
  for (let tail = paths[0].tail; tail; tail = tail.previous)
    positions.set(tail.pos.note, tail.pos);
  for (const note of notes) {
    if (!positions.has(note)) continue;
    if (events.at(-1)?.time !== note.start_s) events.push({ time: note.start_s, positions: [] });
    events.at(-1).positions.push(positions.get(note));
  }
  return { spec, events, positions, omitted: notes.length - positions.size };
}

function lowerBound(events, time) {
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 振动放慢到可读的速度。品位左侧连到按弦点，右侧用基振和更快衰减的
// 泛音示意回弹。只取播放时间，跳转与循环不依赖上一个画面。
const straight = "M0 0H1000";
export function stringMotion(p, t, first, count, bend = 0) {
  const age = t - p.note.start_s, left = p.note.end_s - t;
  if (age < 0 || left <= 0 || (p.fret && (p.fret < first || p.fret >= first + count))) return null;
  const x = p.fret ? (p.fret - first + 0.5) * 1000 / count : 0;
  const tail = Math.min(1, left / 0.045);
  const phase = age * 2 * Math.PI * (4.7 + p.note.midi * 0.038);
  const envelope = tail * Math.exp(-age * 4.4);
  const wave = 6.6 * envelope * Math.cos(phase);
  const harmonic = 2.3 * envelope * envelope * Math.sin(2 * phase);
  const shift = x ? -tail * 6.5 * Math.tanh(bend / 1.5) -
    3.4 * envelope * (0.76 + 0.24 * Math.cos(phase)) : 0;
  const y = Math.max(-7, Math.min(7, shift));
  const dx = (1000 - x) / 3;
  const start = x ? "L" + x.toFixed(1) + " " + y.toFixed(2) : "";
  const a = Math.min(10, Math.max(-10, 0.67 * y + wave + harmonic));
  const b = Math.min(10, Math.max(-10, 0.33 * y + wave - harmonic));
  const path = "M0 0" + start + "C" + (x + dx).toFixed(1) + " " + a.toFixed(2) +
    " " + (x + 2 * dx).toFixed(1) + " " + b.toFixed(2) + " 1000 0";
  return { path, y: y.toFixed(2), ripple: (0.65 * wave + y * 0.55).toFixed(2) };
}

// 六线谱只在品号旁轻微起伏。保持品号、读谱游标和点击坐标固定。
function rippleAt(row, ripple) {
  if (!ripple) return row.rest;
  const x = row.x;
  const from = row.right - x >= 36 ? x + 7 : Math.max(row.left, x - 86);
  const to = from > x ? Math.min(row.right, from + 80) : x - 7;
  const mid = (from + to) / 2;
  return "M" + row.left + " 0H" + from + "C" + mid + " " + ripple +
    " " + mid + " " + ripple + " " + to + " 0H" + row.right;
}

const plans = new WeakMap();
function planFor(track) {
  let plan = plans.get(track.notes);
  if (!plan || plan.spec !== instrument(track)) {
    plan = arrange(track);
    plans.set(track.notes, plan);
  }
  return plan;
}

export function createGuide({ host, node, control, pitchName, changed, cursor, getRegion, locate }) {
  const head = node("div", "fret-head");
  const title = node("strong", "fret-title");
  const choice = node("select", "fret-choice");
  choice.setAttribute("aria-label", "选择跟奏声部");
  const caption = node("span", "fret-caption");
  const now = node("strong", "fret-playing");
  const next = node("span", "fret-coming");
  const back = control("fret-step", "上一音", () => move(-1));
  const forward = control("fret-step", "下一音", () => move(1));
  const board = node("div", "fret-board");
  board.setAttribute("aria-hidden", "true");
  const legend = node("div", "fret-legend");
  head.append(title, choice, now, next, back, forward);
  legend.append(caption, node("span", "", "实心为当前音，空圈为下一音"));
  host.append(head, board, legend);

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let options = [], track, plan, tabMarks = [], startFret, count, previous, wires, rows;
  function motion(t, playing) {
    if (!wires) return;
    const animate = playing && !reduced.matches && !document.hidden;
    const bends = track.bends;
    const bend = bends?.length ? bends[lowerBound(bends, t + 1e-8) - 1]?.semitones ?? 0 : 0;
    for (let i = 0; i < wires.length; i++) {
      const wire = wires[i], row = rows[i];
      const shape = animate && wire.pos ? stringMotion(wire.pos, t, startFret, count, bend) : null;
      const tabPath = rippleAt(row, shape?.ripple);
      if (tabPath !== row.path) {
        row.path = tabPath;
        row.line.setAttribute("d", tabPath);
      }
      const path = shape?.path ?? straight;
      if (path === wire.path) continue;
      wire.path = path;
      wire.line.setAttribute("d", path);
      wire.line.classList.toggle("sounding", !!shape);
      if (wire.dot) wire.dot.style.transform = shape ? "translateY(" + shape.y + "px)" : "";
    }
  }
  const posName = (p) => pitchName(p.note.midi) + " · " + p.string + " 弦 " +
    (p.fret ? p.fret + " 品" : "空弦");
  function selectTrack(part) {
    track = part;
    plan = planFor(part);
    host.dataset.voice = part.index % 6;
    title.textContent = part.name;
    choice.value = String(part.index);
    caption.textContent = "标准调弦 · 建议弦位，0 为空弦" +
      (part.bends?.length ? " · 跟随 MIDI 弯音" : " · 弦振按起音示意") +
      (plan.omitted ? " · " + plan.omitted + " 个音未映射，见五线谱" : "");
    startFret = 1;
  }
  choice.addEventListener("change", () => {
    selectTrack(options.find((t) => t.index === Number(choice.value)));
    changed();
  });

  function destination(direction, t) {
    const { events } = plan;
    const region = getRegion();
    const lo = region ? lowerBound(events, region.start_s) : 0;
    const hi = region ? lowerBound(events, region.end_s) : events.length;
    if (hi <= lo) return null;
    const index = direction < 0
      ? lowerBound(events, t - 0.00001) - 1
      : lowerBound(events, t + 0.00001);
    if (index >= lo && index < hi) return events[index];
    return region ? events[direction < 0 ? hi - 1 : lo] : null;
  }
  function move(direction) {
    const event = destination(direction, cursor());
    if (event) locate(event.time);
  }

  // 在窄屏只移动品位窗口，空弦栏始终固定在左侧。
  function drawBoard(positions, upcoming) {
    const { open, frets } = plan.spec;
    const targets = positions.filter((p) => p.fret);
    const focus = targets.length ? targets : upcoming.filter((p) => p.fret);
    if (focus.length) {
      const low = Math.min(...focus.map((p) => p.fret));
      const high = Math.max(...focus.map((p) => p.fret));
      if (low < startFret || high >= startFret + count)
        startFret = Math.max(1, Math.min(low - 1, frets - count + 1));
    }
    if (previous && previous.fret === startFret && previous.count === count && previous.plan === plan) return;
    previous = { fret: startFret, count, plan };
    const grid = document.createDocumentFragment();
    const cell = (tag, cls, text, column, row) => {
      const part = node(tag, cls, text);
      part.style.gridColumn = String(column);
      part.style.gridRow = String(row);
      grid.append(part);
      return part;
    };
    cell("span", "fret-number", "0", 1, 1);
    for (let i = 0; i < count; i++) {
      const fret = startFret + i;
      cell("span", "fret-number", String(fret), i + 2, 1);
      const bar = cell("i", "fret-bar", "", i + 2, "2 / -1");
      if ([3, 5, 7, 9, 12, 15, 17, 19, 21].includes(fret)) bar.classList.add("inlay");
      if (fret === 12) bar.classList.add("octave");
    }
    wires = open.map((midi, index) => {
      cell("span", "fret-tuning", pitchName(midi), 1, index + 2);
      const wire = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      wire.classList.add("fret-wire");
      wire.style.gridColumn = "2 / -1";
      wire.style.gridRow = String(index + 2);
      wire.setAttribute("viewBox", "0 -10 1000 20");
      wire.setAttribute("preserveAspectRatio", "none");
      const line = document.createElementNS(wire.namespaceURI, "path");
      line.setAttribute("vector-effect", "non-scaling-stroke");
      line.setAttribute("stroke-width", 0.8 + index * 0.23);
      line.setAttribute("d", straight);
      wire.append(line);
      grid.append(wire);
      return { line, path: straight };
    });
    board.style.gridTemplateColumns = "35px repeat(" + count + ", minmax(0, 1fr))";
    // 上推时为第一弦品号留白，避免相邻弦同品的圆点碰撞。
    board.style.gridTemplateRows = "24px repeat(" + open.length + ", 25px)";
    board.replaceChildren(grid);
  }
  function paint(time, active) {
    const positions = active.map((n) => n.fingering).filter(Boolean);
    const upcoming = destination(1, time)?.positions || [];
    const describe = (all) => all.map(posName).join("，");
    now.textContent = positions.length ? describe(positions) : "—";
    next.textContent = upcoming.length ? "下一音  " + describe(upcoming) : "本段末尾";
    back.disabled = !destination(-1, time);
    forward.disabled = !upcoming.length;
    for (const [pos, el, x] of tabMarks) {
      const active = positions.includes(pos);
      el.classList.toggle("playing", active);
      if (active) rows[pos.string - 1].x = x;
    }
    drawBoard(positions, upcoming);
    // 同弦同品的连续拨奏显示相同，但新起音要重置振动时间。
    wires.forEach((wire, i) => {
      wire.pos = positions.find((p) => p.string === i + 1);
      rows[i].line.classList.toggle("sounding", !!wire.pos);
    });
    if (previous.current === now.textContent && previous.next === next.textContent) return;
    previous.current = now.textContent;
    previous.next = next.textContent;
    for (const el of board.querySelectorAll(".fret-dot")) el.remove();
    for (const wire of wires) {
      wire.dot = null;
      wire.path = null;
    }
    for (const [items, kind] of [[upcoming, "upcoming"], [positions, "current"]]) {
      for (const p of items) {
        if (kind === "upcoming" && positions.some((q) => q.string === p.string && q.fret === p.fret)) continue;
        if (p.fret && (p.fret < startFret || p.fret >= startFret + count)) continue;
        const dot = node("span", "fret-dot " + kind, String(p.fret));
        dot.style.gridColumn = String(p.fret ? p.fret - startFret + 2 : 1);
        dot.style.gridRow = String(p.string + 1);
        dot.dataset.string = p.string;
        dot.dataset.fret = p.fret;
        dot.dataset.midi = p.note.midi;
        if (kind === "current") wires[p.string - 1].dot = dot;
        board.append(dot);
      }
    }
  }

  return {
    bind(tracks) {
      if (tracks.length === options.length && tracks.every((t, i) =>
        options[i].notes === t.notes && options[i].index === t.index)) return;
      options = tracks;
      choice.hidden = tracks.length <= 1;
      title.hidden = !choice.hidden;
      choice.replaceChildren(...tracks.map((t) => {
        const option = node("option", "", t.name);
        option.value = String(t.index);
        return option;
      }));
      selectTrack(tracks.find((t) => t.notes === track?.notes) || tracks[0]);
    },
    get height() { return 28 + 14 * plan.spec.open.length; },
    position(index, note) { return index === track.index ? plan.positions.get(note) : undefined; },
    tab({ root, svg, text, stroke, notes, width, left, top }) {
      count = width < 500 ? 7 : width < 820 ? 12 : 15;
      startFret = Math.min(startFret, plan.spec.frets - count + 1);
      const y = top + 18;
      const g = svg("g", { class: "fret-tab", "data-voice": track.index % 6 }, root);
      const open = plan.spec.open;
      rows = [];
      text(g, left - 55, y + (open.length - 1) * 7 + 4, "TAB", {
        "font-size": 12, "font-weight": 650, "text-anchor": "middle",
      });
      for (let k = 0; k < open.length; k++) {
        text(g, left - 22, y + k * 14 + 3, pitchName(open[k])[0], { "font-size": 10 });
        const rest = "M" + (left - 12) + " 0H" + (width - 6);
        const line = stroke(g, rest, 0.65, { transform: "translate(0 " + (y + k * 14) + ")" });
        rows.push({ left: left - 12, right: width - 6, line, rest, path: rest });
      }
      tabMarks = [];
      for (const n of notes) {
        const p = n.fingering;
        if (!p) continue;
        const key = svg("g", {
          class: "fret-note", "data-time": n.start_s, "data-string": p.string, "data-fret": p.fret,
          transform: "translate(" + n.x + " " + (y + (p.string - 1) * 14) + ")",
        }, g);
        svg("rect", { x: -8, y: -7, width: 16, height: 14, rx: 4 }, key);
        text(key, 0, 4, String(p.fret), { "text-anchor": "middle", "font-size": 11 });
        svg("title", {}, key).textContent = posName(p);
        tabMarks.push([p, key, n.x]);
      }
    },
    get index() { return track.index; },
    motion,
    paint,
  };
}
