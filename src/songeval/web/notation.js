"use strict";

// 绘制实测音高、用户导入的乐谱与首页小序。谱线、符干、符尾与谱号均为矢量。
window.Notation = (() => {
  const svg = (tag, attrs = {}, parent = null) => {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, String(v)));
    parent?.append(n);
    return n;
  };
  const shape = (group, d, opts = {}) => svg("path", { d, fill: "currentColor", ...opts }, group);
  const stroke = (group, d, width = 1, opts = {}) =>
    shape(group, d, { stroke: "currentColor", "stroke-width": width, fill: "none", ...opts });
  const text = (group, x, y, value, attrs = {}) => {
    const node = svg("text", { x, y, fill: "currentColor", ...attrs }, group);
    node.textContent = value;
    return node;
  };
  const names = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
  const steps = [0, 0, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6];
  const pitchName = (m) => names[m % 12] + (Math.floor(m / 12) - 1);
  const step = (m) => Math.floor(m / 12) * 7 + steps[m % 12];
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const top = 38,
    bottom = 134,
    height = 211;
  const lineY = (m, bass) => (bass ? bottom : top) + 5 * (step(bass ? 57 : 77) - step(m));
  const pos = (x, y) => "translate(" + x + " " + y + ")";
  function clefs(g, w, signature) {
    const staff = svg("g", { class: "staves" }, g);
    for (const y of [top, bottom]) {
      for (let i = 0; i < 5; i++) stroke(staff, "M17 " + (y + i * 10) + " H" + (w - 5), 0.86);
    }
    stroke(staff, `M17 ${top} V${bottom + 40} M${w - 5} ${top} V${bottom + 40}`, 1.1);
    shape(
      g,
      `M13 ${top} C-5 60 25 93 1 106 C25 119 -5 152 13 ${bottom + 40} C-11 154 17 122 -1 106 C17 90 -11 58 13 ${top}Z`
    );
    clef(g, 25, top, false);
    clef(g, 25, bottom, true);
    if (signature) {
      for (const y of [top, bottom]) {
        for (const offset of [18.5, 38.5])
          text(g, 64, y + offset, "4", { "font-size": 26, "font-weight": 700 });
      }
    }
  }

  function clef(g, x, y, low) {
    if (!low) {
      const treble = svg("g", { transform: pos(x, y) }, g);
      shape(
        treble,
        "M15 37C3 31 9 17 21 19C36 21 35 44 17 45C5 46 -1 37 0 28C1 14 25 5 22 -14C13 -8 16 4 18 15L23 47C25 61 11 65 7 56C4 50 10 46 14 49C18 53 12 59 9 55C12 62 23 60 21.6 48L16 13C14 3 8 -12 21 -23C30 -10 24 3 16 12C9 19 1 25 3 34C6 47 27 47 28 34C29 22 9 20 15.6 36.6Z"
      );
      return;
    }
    const bass = svg("g", { transform: pos(x, y) }, g);
    shape(
      bass,
      "M-1 35C14 28 22 17 19 7C17 -2 5 -1 3 8C7 4 12 9 9 14C5 19 -2 14 1 7C5 -5 25 -3 25 11C25 23 11 32 -1 36Z"
    );
    for (const cy of [5, 15]) svg("circle", { cx: 30, cy, r: 1.95, fill: "currentColor" }, bass);
  }

  function accidental(parent, type, gap, up) {
    if (!type) return;
    // 不挪动起音位置。间隔很短时将临时记号标在音头外侧，避开前一个音的符干。
    const transform =
      gap >= 31
        ? ""
        : gap >= 25
          ? "translate(-2 0) scale(.73 .88)"
          : pos(11.5, up ? 15 : -13) + " scale(.71)";
    const g = svg("g", transform ? { transform } : {}, parent);
    if (type === "♯") {
      stroke(g, "M-19 -10V11 M-14 -12V9", 1.2);
      shape(g, "M-21 -4l9 -3v3l-9 3ZM-21 3l9 -3v3l-9 3Z");
    } else if (type === "♭") {
      shape(g, "M-19 -15h1.25v13C-11 -8 -8 -1 -19 6ZM-17.75 .5V4C-12 -1 -15 -5 -17.75 .5Z", {
        "fill-rule": "evenodd",
      });
    }
  }

  function engrave(root, notes, bass, demo, percussion = false) {
    const origin = bass ? bottom : top;
    const layer = svg("g", { class: bass ? "bass" : "treble" }, root);
    for (const n of notes) {
      n.y = percussion ? origin + 20 : lineY(n.midi, bass);
      n.fast = n.units <= 0.6;
    }
    // 连续短音按接近程度成组，跨停顿断梁。实录不推测拍号与小节线。
    for (let i = 0; i < notes.length; ) {
      const first = notes[i];
      const group = [first];
      // 同时发音的和弦共享符干，避免把纵向音程画成零长度的连梁。
      let chord = false;
      for (let j = i + 1; j < notes.length && notes[j].x - first.x < 4; j++) {
        chord = true;
        group.push(notes[j]);
      }
      if (first.fast && !chord) {
        for (const next of notes.slice(i + 1, i + 4)) {
          const prev = group.at(-1);
          if (
            !next.fast ||
            next.x - prev.x > 86 ||
            next.x - prev.x < 12 ||
            notes[i + group.length + 1]?.x - next.x < 4 ||
            next.start_s - prev.end_s > 0.09 ||
            (demo && Math.floor(next.start_s / 2) !== Math.floor(first.start_s / 2)) ||
            Math.abs(next.y - first.y) > 27
          )
            break;
          group.push(next);
        }
      }
      const up = group.reduce((s, n) => s + n.y - origin - 20, 0) >= 0;
      const sign = up ? -1 : 1;
      const last = group.at(-1);
      const tip = (n) => n.x - 5.5 * sign;
      const slope = chord
        ? 0
        : clamp(((last.y - first.y) / (last.x - first.x || 1)) * 0.42, -0.17, 0.17);
      const base =
        Math.max(...group.map((n) => sign * (n.y - slope * (n.x - first.x)))) * sign + sign * 33;
      const beam = (n) => base + slope * (n.x - first.x);
      // 和弦中的二度音程交替分列在同一符干两侧，保留原来的起音和点按目标。
      if (chord && !percussion) {
        let lastY = Infinity;
        for (const note of up ? group : [...group].reverse()) {
          if (Math.abs(note.y - lastY) <= 5) {
            note.displace = -11 * sign;
            lastY = Infinity;
          } else lastY = note.y;
        }
      }
      if (group.length > 1 && !chord) {
        stroke(layer, `M${tip(first) - 0.6} ${beam(first)} L${tip(last) + 0.6} ${beam(last)}`, 5);
        if (group.every((n) => n.units <= 0.3)) {
          stroke(
            layer,
            `M${tip(first) - 0.6} ${beam(first) - sign * 7} L${tip(last) + 0.6} ${beam(last) - sign * 7}`,
            4
          );
        }
      }
      for (const [offset, n] of group.entries()) {
        const head = (chord ? first.x : n.x) + (n.displace || 0);
        const outer = svg(
          "g",
          { class: "tone", transform: pos(head, n.y), "data-midi": n.midi, "data-time": n.start_s },
          layer
        );
        n.element = outer;
        svg("rect", { x: -10, y: -12, width: 20, height: 24, fill: "transparent" }, outer);
        const y = n.y - origin;
        for (let j = 50; j <= y; j += 10) stroke(outer, `M-10 ${j - y} h20`, 1.35);
        for (let j = -10; j >= y; j -= 10) stroke(outer, `M-10 ${j - y} h20`, 1.35);
        const previous = notes[i + offset - 1];
        if (!percussion && names[n.midi % 12].length === 2)
          accidental(
            n.displace > 0 ? svg("g", { transform: pos(-n.displace, 0) }, outer) : outer,
            names[n.midi % 12][1],
            previous && !chord ? n.x - previous.x : Infinity,
            up
          );
        const stemTo = beam(n) - n.y;
        if (n.units < 4) {
          const stem = -5.5 * sign - (n.displace || 0);
          stroke(outer, `M${stem} 0V${stemTo}`, 1.35);
          if (n.fast && (group.length === 1 || (chord && offset === 0))) {
            for (let flag = 0; flag < (n.units <= 0.3 ? 2 : 1); flag++) {
              shape(outer, "M0 0C1 9 16 10 7 26C11 11 2 12 0 8Z", {
                transform: pos(stem, stemTo - flag * sign * 7) + " scale(1 " + -sign + ")",
              });
            }
          }
        }
        if (percussion) {
          stroke(outer, "M-5 -5L5 5M-5 5L5 -5", 2.1);
        } else if (n.units >= 2) {
          shape(
            outer,
            "M-7 0a7 4.65 0 1 0 14 0a7 4.65 0 1 0 -14 0M-5 0a5 2.65 0 1 0 10 0a5 2.65 0 1 0 -10 0",
            { "fill-rule": "evenodd", transform: "rotate(-22)" }
          );
        } else
          svg(
            "ellipse",
            { rx: 6.6, ry: 4.5, transform: "rotate(-22)", fill: "currentColor" },
            outer
          );
        if (demo && n.units === 1.5)
          svg("circle", { cx: 11, cy: y % 10 ? 0 : -5, r: 1.5, fill: "currentColor" }, outer);
        svg("title", {}, outer).textContent =
          (n.instrument ? n.instrument + " · " : "") +
          (percussion ? "击打" : pitchName(n.midi)) +
          (demo ? "" : " · " + clock(n.start_s));
      }
      i += group.length;
    }
  }

  const clock = (t) => {
    const ticks = Math.floor(t * 10 + 0.00001);
    return (
      [Math.floor(ticks / 600), Math.floor(ticks / 10) % 60]
        .map((n) => String(n).padStart(2, "0"))
        .join(":") +
      "." +
      (ticks % 10)
    );
  };

  // 分轨导入后音符不再原地修改。曲谱被替换或关闭时，索引由浏览器一并释放。
  const trackIndices = new WeakMap();
  function indexTrack(notes) {
    const saved = trackIndices.get(notes);
    if (saved) return saved;
    const sorted = notes.every((n, i) => !i || n.start_s >= notes[i - 1].start_s)
      ? notes
      : [...notes].sort((a, b) => a.start_s - b.start_s);
    let low = 0,
      min = Infinity,
      max = -Infinity,
      until = -Infinity;
    const ends = new Float64Array(notes.length);
    for (let i = 0; i < sorted.length; i++) {
      const note = sorted[i];
      if (note.midi < 60) low++;
      min = Math.min(min, note.midi);
      max = Math.max(max, note.midi);
      ends[i] = until = Math.max(until, note.end_s);
    }
    const index = {
      min: notes.length ? min : 60,
      max: notes.length ? max : 60,
      bass: low > notes.length / 2,
      between(start, end) {
        // 对累计最迟的结束时间二分，保留从前一行延续过来的长音。
        let first = 0,
          stop = sorted.length;
        while (first < stop) {
          const mid = (first + stop) >>> 1;
          if (ends[mid] <= start) first = mid + 1;
          else stop = mid;
        }
        const visible = [];
        for (let i = first; i < sorted.length && sorted[i].start_s < end; i++) {
          if (sorted[i].end_s > start) visible.push(sorted[i]);
        }
        return visible;
      },
    };
    trackIndices.set(notes, index);
    return index;
  }

  // 每条分谱按本声部常用音区选择谱号，所有谱行共享同一时间轴。
  function partLayout(tracks) {
    let y = 5;
    const rows = tracks.map((part, i) => {
      const range = indexTrack(part.notes);
      const bass = !part.percussion && range.bass;
      const base = bass ? bottom : top;
      const highest = part.percussion ? 20 : lineY(range.max, bass) - base;
      const lowest = part.percussion ? 20 : lineY(range.min, bass) - base;
      y += Math.max(32, 18 - highest);
      const named =
        part.staffName &&
        !tracks.some(
          (other) => other !== part && (other.staffName || other.name) === part.staffName
        );
      const row = { ...part, label: named ? part.staffName : part.name, y, bass, base, i };
      y += Math.max(72, 18 + lowest);
      return row;
    });
    return { rows, height: y + 5 };
  }

  function partStaves(root, width, rows, notes, labelWidth) {
    const origin = labelWidth + 8,
      end = width - 5;
    const lines = svg("g", { class: "staves" }, root);
    stroke(
      lines,
      `M${origin} ${rows[0].y}V${rows.at(-1).y + 40}M${end} ${rows[0].y}V${rows.at(-1).y + 40}`,
      1.1
    );
    for (const row of rows) {
      const group = svg(
        "g",
        { class: "part-row", "data-voice": row.index % 6, "data-name": row.name },
        root
      );
      // 手机保留谱面宽度。四字乐器名按两行均分，较长的轨名仍能在上方列表读全。
      const compact = labelWidth < 50;
      const limit = compact ? 3 : 5;
      const label = Array.from(row.label);
      const splitAt = Math.min(limit, Math.ceil(label.length / 2));
      const linesOfName =
        label.length <= limit
          ? [row.label]
          : [
              label.slice(0, splitAt).join(""),
              label.length > 2 * limit
                ? label.slice(splitAt, 2 * limit - 1).join("") + "…"
                : label.slice(splitAt).join(""),
            ];
      const selector = svg("g", { class: "part-name", "data-part": row.index }, group);
      svg(
        "rect",
        { x: 0, y: row.y - 8, width: origin - 3, height: 56, rx: 6, fill: "transparent" },
        selector
      );
      const title = svg(
        "text",
        {
          "text-anchor": "end",
          class: "instrument-name",
          "font-size": compact ? 12 : 14,
          "aria-label": row.label,
        },
        selector
      );
      linesOfName.forEach((line, index) => {
        svg(
          "tspan",
          {
            x: origin - 10,
            y: row.y + 25 + (index - (linesOfName.length - 1) / 2) * (compact ? 16 : 18),
          },
          title
        ).textContent = line;
      });
      svg("title", {}, selector).textContent =
        "试听 " + (row.label === row.name ? row.name : row.name + " · " + row.label);
      for (let j = 0; j < 5; j++) stroke(lines, `M${origin} ${row.y + 10 * j} H${end}`, 0.82);
      if (row.percussion) {
        stroke(group, `M${origin + 17} ${row.y + 10}v20m10 -20v20`, 5);
      } else clef(group, origin + 7, row.y, row.bass);
      const layer = svg("g", { transform: pos(0, row.y - row.base) }, group);
      engrave(
        layer,
        notes.filter((n) => n.staff === row.i),
        row.bass,
        false,
        row.percussion
      );
    }
  }

  // 保留演奏时间。局部为符头、符尾让出间隔，各声部及点按寻址共享双向映射。
  function timeAxis(notes, start, end, left, right) {
    const onsets = new Set([start, end]);
    for (const note of notes) onsets.add(Math.max(note.start_s, start));
    const seconds = [...onsets].sort((a, b) => a - b);
    const scale = (right - left) / (end - start);
    const xs = seconds.map((t) => left + (t - start) * scale);
    const last = xs.length - 1;
    const gap = Math.min(21, (right - left) / last);
    // 不拉开接近同时发声的和弦，也不把行首、行末少许空白放大成停顿。
    function space(i) {
      const original = (seconds[i] - seconds[i - 1]) * scale;
      return i === 1 || i === last || original < 4 ? Math.min(original, gap) : gap;
    }
    for (let i = 1; i < last; i++) xs[i] = Math.max(xs[i], xs[i - 1] + space(i));
    for (let i = last - 1; i > 0; i--) xs[i] = Math.min(xs[i], xs[i + 1] - space(i + 1));
    function convert(value, from, to) {
      let a = 0,
        b = last;
      while (a + 1 < b) {
        const mid = (a + b) >>> 1;
        if (from[mid] <= value) a = mid;
        else b = mid;
      }
      const ratio = clamp((value - from[a]) / (from[b] - from[a]), 0, 1);
      return to[a] + ratio * (to[b] - to[a]);
    }
    return { x: (t) => convert(t, seconds, xs), time: (x) => convert(x, xs, seconds) };
  }

  function draw(parent, events, start, end, width, demo = false, tracks = null, frets = null) {
    const layout = tracks?.length ? partLayout(tracks) : null;
    const paperHeight = (layout?.height ?? height) + (frets?.height ?? 0);
    const labelWidth = width < 550 ? 42 : 76;
    const left = layout ? labelWidth + 72 : demo ? 105 : 78,
      right = width - 23;
    const root = svg("svg", {
      viewBox: `0 0 ${width} ${paperHeight}`,
      class: "music-staff",
      "aria-hidden": "true",
    });
    if (layout) {
      events = layout.rows
        .flatMap((row) =>
          indexTrack(row.notes)
            .between(start, end)
            .map((n) => ({
              ...n,
              staff: row.i,
              bass: row.bass,
              instrument: row.label,
              fingering: frets?.position(row.index, n),
              voice: row.index % 6,
              percussion: row.percussion,
            }))
        )
        .sort((a, b) => a.start_s - b.start_s || a.midi - b.midi);
    }
    const visible = layout ? events : events.filter((n) => n.end_s > start && n.start_s < end);
    const axis = timeAxis(demo ? [] : visible, start, end, left, right);
    const project = axis.x;
    const notes = visible.map((n) => ({
      ...n,
      x: project(Math.max(start, n.start_s)),
      bass: n.bass ?? n.midi < 55,
      units: n.units ?? Math.min(2, (n.end_s - n.start_s) * 2),
    }));
    const aura = svg("g", { class: "play-light" }, root);
    svg(
      "rect",
      {
        x: -12,
        y: 6,
        width: 24,
        height: paperHeight - 12,
        rx: 10,
        fill: "currentColor",
        opacity: 0.095,
      },
      aura
    );
    if (layout) partStaves(root, width, layout.rows, notes, labelWidth);
    else clefs(root, width, demo);
    if (demo) {
      for (let i = 4; i < 12; i += 4) stroke(root, `M${project(i) - 19} ${top} v136`, 1.1);
      stroke(root, `M${width - 10} ${top} v136`, 3.3);
      text(root, 16, 14, "Andante", {
        "font-size": 16,
        "font-style": "italic",
        "font-weight": 600,
      });
      text(root, left + 2, 112, "mp", {
        "font-size": 20,
        "font-style": "italic",
        "font-weight": 600,
      });
      for (const [a, b] of [
        [0, 3.5],
        [4, 7.5],
        [8, 10],
      ]) {
        const x = project(a),
          z = project(b);
        const y = a === 0 ? 19 : 88;
        const rise = a === 0 ? -1 : 1;
        shape(
          root,
          `M${x} ${y} Q${(x + z) / 2} ${y + rise * 17} ${z} ${y} Q${(x + z) / 2} ${y + rise * 12} ${x} ${y}`
        );
      }
      stroke(
        root,
        `M${project(4)} 114L${project(3)} 109L${project(4)} 104M${project(8)} 114L${project(10)} 109L${project(8)} 104`,
        1.3
      );
    }
    if (!layout)
      for (const bass of [false, true])
        engrave(
          root,
          notes.filter((n) => n.bass === bass),
          bass,
          demo
        );
    const needle = svg("g", { class: "play-needle" }, root);
    stroke(needle, `M0 14 V${paperHeight - 14}`, 1.3);
    shape(needle, `M-5 9h10L0 16Z M-5 ${paperHeight - 10}h10L0 ${paperHeight - 17}Z`);
    // 品号始终在游标上方，窄屏也能看清两位数。
    if (frets) frets.tab({ root, svg, text, stroke, notes, width, left, top: layout.height });
    if (!demo) parent.style.aspectRatio = width + " / " + paperHeight;
    parent.replaceChildren(root);
    let previous = NaN,
      nextChange = -Infinity,
      selected = [];
    return {
      notes,
      at(clientX) {
        const rect = root.getBoundingClientRect();
        const x = ((clientX - rect.left) / rect.width) * width;
        return Math.min(axis.time(x), end - (end - start) * 0.001);
      },
      paint(t, keys) {
        if (t === previous) return;
        const x = project(clamp(t, start, end));
        for (const e of [aura, needle]) e.setAttribute("transform", pos(x, 0));
        const same = t >= previous && t < nextChange;
        previous = t;
        if (same) return;
        nextChange = Infinity;
        const active = [];
        for (const n of notes) {
          if (n.start_s > t) nextChange = Math.min(nextChange, n.start_s);
          else if (n.end_s > t) {
            active.push(n);
            nextChange = Math.min(nextChange, n.end_s);
          }
        }
        // 仅在起音、收音或倒回时改动音符与键盘。不同声部同音同刻仍能分别高亮。
        for (const n of selected) if (!active.includes(n)) n.element.classList.remove("sounding");
        for (const n of active) n.element.classList.add("sounding");
        selected = active;
        keys?.(active);
        frets?.paint(t, active);
      },
    };
  }

  function node(tag, cls, value) {
    const n = document.createElement(tag);
    n.className = cls;
    if (value) n.textContent = value;
    return n;
  }

  function control(cls, label, action) {
    const b = node("button", cls, label);
    b.type = "button";
    b.addEventListener("click", action);
    return b;
  }

  function cover({ voices, bpm }) {
    const events = voices.flatMap((sequence, i) => {
      let beat = 0;
      return sequence.map(([midi, units]) => {
        const note = { midi, units, start_s: beat, end_s: beat + units, bass: !!i };
        beat += units;
        return note;
      });
    });
    const block = node("div", "overture");
    const staff = node("div", "overture-music");
    staff.tabIndex = 0;
    staff.setAttribute("role", "button");
    staff.setAttribute("aria-label", "试听原创钢琴小序，点击音符从该音开始，按回车从头播放或停止");
    const caption = node("div", "overture-credit");
    const name = node("span", "", "点音符试听 · 原创钢琴小序");
    const player = node("audio", "overture-audio");
    player.preload = "none";
    player.src = "/ui/overture.wav";
    player.setAttribute("aria-label", "小序 · 原创钢琴片段");
    const link = node("a", "", "单独打开小序");
    link.href = player.src;
    link.target = "_blank";
    link.rel = "noopener";
    link.hidden = true;
    const score = draw(staff, events, 0, 12, 770, true);
    score.paint(4.5);
    let frame,
      generation = 0;
    const finish = () => {
      ++generation;
      cancelAnimationFrame(frame);
      player.pause();
      toggle.textContent = "试听小序";
      toggle.classList.remove("playing");
      score.paint(4.5);
    };
    const failed = () => {
      finish();
      player.controls = true;
      link.hidden = false;
      name.hidden = true;
      toggle.textContent = "重试小序";
    };
    const animate = () => {
      if (!block.isConnected || player.paused) return finish();
      score.paint((player.currentTime * bpm) / 60);
      frame = requestAnimationFrame(animate);
    };
    const start = async (beat) => {
      const current = ++generation;
      try {
        if (player.error) player.load();
        player.currentTime = (beat * 60) / bpm;
        await player.play();
      } catch {
        if (current === generation) failed();
      }
    };
    const toggle = control("play-score", "试听小序", () => {
      if (player.paused) start(0);
      else finish();
    });
    staff.addEventListener("click", (event) => {
      const tone = event.target.closest(".tone");
      start(tone ? Number(tone.dataset.time) : score.at(event.clientX));
    });
    staff.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggle.click();
    });
    player.addEventListener("playing", () => {
      player.controls = false;
      link.hidden = true;
      name.hidden = false;
      toggle.textContent = "停止试听";
      toggle.classList.add("playing");
      cancelAnimationFrame(frame);
      animate();
    });
    player.addEventListener("ended", finish);
    player.addEventListener("pause", () => {
      if (player.paused && !player.error) finish();
    });
    player.addEventListener("error", failed);
    window.addEventListener("pagehide", finish);
    document.addEventListener(
      "play",
      (event) => {
        if (event.target !== player && !player.paused) finish();
      },
      { capture: true }
    );
    caption.append(toggle, name, link);
    block.append(staff, caption, player);
    window.AudioPrep?.intent(block, () => window.AudioPrep.prime(player));
    return block;
  }

  function keyboard() {
    const board = node("div", "phrase-keys");
    board.setAttribute("aria-hidden", "true");
    const keys = new Map();
    const lit = new Set();
    let bounds = "";
    board.range = (min = 36, max = 84) => {
      if (bounds === min + "-" + max) return;
      bounds = min + "-" + max;
      keys.clear();
      lit.clear();
      board.replaceChildren();
      const count = step(max) - step(min) + 1;
      let i = 0;
      for (let m = min; m <= max; m++) {
        const black = names[m % 12].length === 2;
        const key = node("i", (m < 55 ? "low " : "high ") + (black ? "black" : "white"));
        key.dataset.pitch = pitchName(m);
        key.style.left = ((i - (black ? 0.31 : 0)) * 100) / count + "%";
        key.style.width = (black ? 62 : 100) / count + "%";
        if (m % 12 === 0) key.append(node("span", "", pitchName(m)));
        if (!black) i++;
        board.append(key);
        keys.set(m, key);
      }
    };
    board.range();
    board.highlight = (notes) => {
      for (const key of lit) {
        key.classList.remove("lit");
        delete key.dataset.voice;
      }
      lit.clear();
      for (const n of notes) {
        const key = keys.get(n.midi);
        if (n.percussion || !key) continue;
        key.classList.add("lit");
        lit.add(key);
        if (n.voice != null) key.dataset.voice = n.voice;
      }
    };
    return board;
  }

  // 仅在可见的谱面取相邻时间窗。缓存跨页签复用，不将音符写入浏览器存储。
  const windows = new Map();
  function read(url, index) {
    const key = url + "?page=" + index;
    if (!windows.has(key)) {
      if (windows.size >= 30) windows.delete(windows.keys().next().value);
      const request = fetch(key, { credentials: "same-origin" })
        .then((r) => {
          if (!r.ok) throw Error("音高读取失败");
          return r.json();
        })
        .catch((e) => {
          windows.delete(key);
          throw e;
        });
      windows.set(key, request);
    }
    return windows.get(key);
  }

  class PhraseScore extends HTMLElement {
    connectedCallback() {
      const { audio, span, url, play, active, follow, add, regionOnly } = this.settings;
      let cursor = span.start_s,
        current = span,
        page = -1,
        version = 0;
      let visible = false,
        frame,
        score,
        width,
        seconds,
        looping = false,
        region = null;
      const events = new AbortController();
      const heading = node("header", "phrase-head");
      const title = node("strong", "", span.section || "听这一句");
      const stamp = node("span", "phrase-stamp", clock(cursor));
      const finger = node("span", "phrase-pitches");
      const outside = (t) => region && (t < region.start_s || t >= region.end_s);
      const playAt = (t) => {
        if (outside(t)) setRepeat(false);
        if (parts.selected) parts.play(t, looping);
        else play(current, t);
      };
      const toggle = control("play-score", "播放乐句", () => {
        if (playing()) {
          if (parts.selected) parts.pause();
          else audio.pause();
          return;
        }
        if (outside(cursor) || cursor >= current.end_s - 0.035)
          cursor = region?.start_s ?? current.start_s;
        playAt(cursor);
      });
      const repeat = control("repeat-score", "循环", () => {
        setRepeat(!looping);
        if (parts.selected && parts.running) playAt(parts.time ?? cursor);
        else if (!playing() && looping) playAt(current.start_s);
      });
      repeat.setAttribute("aria-pressed", "false");
      const prev = control("turn-page", "‹", () => seek(current.start_s + (page - 1) * seconds));
      const next = control("turn-page", "›", () => seek(current.start_s + (page + 1) * seconds));
      prev.setAttribute("aria-label", "上一行谱");
      next.setAttribute("aria-label", "下一行谱");
      const slot = node("div", "phrase-staff");
      const message = node("span", "phrase-empty");
      const keys = keyboard();
      const hints = node("div", "phrase-help");
      const legend = node("span", "phrase-legend", "混音音高估计 · 按秒排布，点音符听原声");
      legend.title =
        "上下两行分别表示高、低音区的显著音高。符值示意相对长短，未分离声部或标定节拍。";
      const tools = node("div", "phrase-tools");
      const take = control("take-line", "本行加入复听", () => {
        if (page < 0 || !add) return;
        const start = region?.start_s ?? current.start_s + page * seconds;
        add({
          ...current,
          start_s: start,
          end_s: region?.end_s ?? Math.min(current.end_s, start + seconds),
          section: (current.section || "录音") + (region ? " · 自选片段" : " · 随听谱第 " + (page + 1) + " 行"),
        });
      });
      take.title = "只选取本行的原录音区间，之后可预览追问";
      take.hidden = !!regionOnly;
      if (add) tools.append(take);
      const expand = control("expand-score", "全屏看谱", async () => {
        try {
          if (document.fullscreenElement === this) await document.exitFullscreen();
          else await this.requestFullscreen();
        } catch {
          expand.textContent = "全屏不可用";
          expand.disabled = true;
        }
      });
      if (document.fullscreenEnabled && this.requestFullscreen) {
        this.addEventListener(
          "fullscreenchange",
          () => {
            expand.textContent = document.fullscreenElement === this ? "退出全屏" : "全屏看谱";
          },
          { signal: events.signal }
        );
        tools.append(expand);
      }
      const counter = node("span", "phrase-page");
      const pages = node("div", "turn-pages");
      pages.append(prev, counter, next);
      heading.append(toggle, title, finger, stamp, repeat);
      hints.append(legend, tools, pages);
      const parts = window.createPartControls({
        host: this,
        settings: this.settings,
        getSpan: () => current,
        getCursor: () => cursor,
        getLoop: () => looping,
        getRegion: () => region,
        setRegion(next) {
          const at = parts.time ?? cursor;
          setRepeat(!!next, next);
          if (next) locate(next.start_s);
          else if (parts.running) playAt(at);
        },
        clearRegion() {
          if (region) setRepeat(false);
        },
        placeTake(actions) {
          if (!add) return;
          const target = actions && region ? actions : tools;
          if (take.parentNode !== target) target.prepend(take);
        },
        locate,
        seek,
        toggle: () => toggle.click(),
        progress: (t) => {
          cursor = clamp(t, current.start_s, current.end_s);
          legend.textContent = parts.legend();
          sync();
        },
        changed: () => {
          page = -1;
          update();
        },
        node,
        control,
        clock,
        pitchName,
      });
      this.replaceChildren(heading, parts.area, slot, message, keys, parts.fretHost, hints);
      slot.setAttribute("role", "slider");
      slot.setAttribute("aria-label", "按左右方向键移动到相邻音，按回车回听");
      slot.tabIndex = 0;
      const playing = () =>
        parts.selected
          ? parts.running
          : !audio.paused &&
            active() &&
            audio.currentTime >= current.start_s - 0.06 &&
            audio.currentTime < current.end_s;
      function setRepeat(on, selection = null) {
        looping = on;
        region = selection;
        repeat.setAttribute("aria-pressed", String(on));
        repeat.textContent = region ? "选段循环中" : on ? "循环中" : "循环";
        repeat.title = region ? "结束 " + clock(region.start_s) + " – " + clock(region.end_s) + " 的循环" : "";
        take.hidden = !!regionOnly && !region;
        take.textContent = region ? "原曲选段加入复听" : "本行加入复听";
        if (page >= 0) updateTake();
        parts.updateRegion();
      }
      function updateTake() {
        const start = region?.start_s ?? current.start_s + page * seconds;
        const end = region?.end_s ?? Math.min(current.end_s, start + seconds);
        take.title = "选取 " + clock(start) + " – " + clock(end) + " 的原录音区间";
      }
      const highlight = (notes) => {
        keys.highlight(notes);
        const ordered = notes.filter((n) => !n.percussion).sort((a, b) => b.midi - a.midi);
        const max = width < 550 ? 2 : 5;
        finger.title = ordered
          .map((n) => (n.instrument ? n.instrument + " " : "") + pitchName(n.midi))
          .join(" · ");
        finger.replaceChildren(
          ...ordered.slice(0, max).map((n) => {
            const tone = node("i", n.bass ? "bass" : "treble", pitchName(n.midi));
            if (n.voice != null) tone.dataset.voice = n.voice;
            return tone;
          })
        );
        if (ordered.length > max) finger.append(node("small", "", "+" + (ordered.length - max)));
      };
      const paint = () => {
        score?.paint(cursor, highlight);
        const from = current.start_s + page * seconds;
        parts.paint(cursor, from, Math.min(from + seconds, current.end_s), playing());
        const time = clock(cursor);
        if (stamp.textContent !== time || !slot.hasAttribute("aria-valuenow")) {
          stamp.textContent = time;
          slot.setAttribute("aria-valuenow", cursor.toFixed(2));
          slot.setAttribute("aria-valuetext", time + " " + finger.textContent);
        }
      };
      const show = async (index) => {
        const ticket = ++version;
        page = index;
        const start = current.start_s + page * seconds;
        const end = Math.min(current.end_s, start + seconds);
        const count = Math.ceil((current.end_s - current.start_s) / seconds);
        const from = Math.floor(start / 24);
        const to = Math.floor((end - 0.000001) / 24);
        updateTake();
        message.textContent = "";
        highlight([]);
        counter.textContent = page + 1 + " / " + count;
        prev.disabled = page === 0;
        next.disabled = page >= count - 1;
        slot.setAttribute("aria-valuemin", current.start_s);
        slot.setAttribute("aria-valuemax", current.end_s);
        score = null;
        slot.replaceChildren();
        const tracks = parts.displayed();
        keys.hidden = !!parts.frets;
        legend.textContent = parts.legend();
        legend.title = tracks.length
          ? "各声部按原录音秒数对齐，符值仅表示相对时长。"
          : "上、下两行表示混音中的高低音区，符值示意相对时长。";
        if (tracks.length) {
          const ranges = tracks.filter((t) => !t.percussion).map((t) => indexTrack(t.notes));
          keys.range(
            ranges.some((r) => r.min < 36) ? 21 : 36,
            ranges.some((r) => r.max > 84) ? 108 : 84
          );
          score = draw(slot, [], start, start + seconds, width, false, tracks, parts.frets);
          if (!score.notes.length) message.textContent = "这行没有该声部的可辨音符";
          paint();
          return;
        }
        keys.range();
        try {
          const chunks = await Promise.all([
            read(url, from),
            ...(to > from ? [read(url, to)] : []),
          ]);
          if (ticket !== version || !this.isConnected) return;
          // 相邻分析窗都带边缘音，跨窗长音只保留一次。
          const notes = chunks[0].notes.slice();
          for (const n of chunks[1]?.notes || []) {
            const prior = notes.find(
              (p) => p.midi === n.midi && p.start_s < n.end_s && p.end_s > n.start_s
            );
            if (prior)
              notes[notes.indexOf(prior)] = { ...prior, end_s: Math.max(prior.end_s, n.end_s) };
            else notes.push(n);
          }
          score = draw(
            slot,
            notes
              .filter((n) => n.start_s < end)
              .map((n) => ({
                ...n,
                start_s: Math.max(n.start_s, current.start_s),
                end_s: Math.min(n.end_s, current.end_s),
              })),
            start,
            start + seconds,
            width
          );
          if (!score.notes.length) message.textContent = "这几秒没有足够清晰的音高";
          paint();
          if (end < current.end_s && to === from && end + seconds > (to + 1) * 24)
            read(url, to + 1).catch(() => {});
        } catch {
          if (ticket !== version) return;
          message.textContent = "暂时无法估计音高，仍可听原声";
        }
      };
      const update = () => {
        if (!visible || !seconds) return;
        const index = Math.max(
          0,
          Math.floor((Math.min(cursor, current.end_s - 0.00001) - current.start_s) / seconds)
        );
        if (index !== page) show(index);
        paint();
        const running = playing();
        const label = running
          ? parts.loading
            ? "取消"
            : "暂停"
          : cursor >= current.end_s - 0.035
            ? "重听"
            : parts.selected
              ? "播放声部"
              : this.settings.playLabel || "播放乐句";
        if (toggle.textContent !== label) toggle.textContent = label;
        toggle.classList.toggle("playing", running);
      };
      function seek(t) {
        cursor = clamp(t, current.start_s, current.end_s - 0.01);
        if (outside(cursor)) setRepeat(false);
        if (playing()) playAt(cursor);
        update();
      }
      function locate(t) {
        cursor = clamp(t, current.start_s, current.end_s - 0.01);
        playAt(cursor);
        update();
      }
      slot.addEventListener("click", (e) => {
        if (!score) return;
        const label = e.target.closest(".part-name");
        if (label) return parts.select(Number(label.dataset.part));
        const note = e.target.closest(".tone, .fret-note");
        locate(note ? Number(note.dataset.time) : score.at(e.clientX));
      });
      slot.addEventListener("keydown", (e) => {
        if (!score) return;
        const times = score.notes.map((n) => n.start_s);
        if (e.key === "ArrowRight")
          seek(times.find((t) => t > cursor + 0.005) ?? current.start_s + (page + 1) * seconds);
        else if (e.key === "ArrowLeft")
          seek(
            times.reverse().find((t) => t < cursor - 0.005) ??
              current.start_s + page * seconds - 0.03
          );
        else if (e.key === "Home") seek(current.start_s);
        else if (e.key === "End") seek(current.end_s - 0.01);
        else if (["Enter", " "].includes(e.key)) toggle.click();
        else return;
        e.preventDefault();
      });
      const sync = () => {
        cancelAnimationFrame(frame);
        if (parts.selected) {
          const t = parts.time;
          if (t != null) cursor = clamp(t, current.start_s, current.end_s);
          update();
          if (visible && parts.running && !parts.loading) frame = requestAnimationFrame(sync);
          return;
        }
        const source = active();
        const segment = follow && source ? source : span;
        if (segment.start_s !== current.start_s || segment.end_s !== current.end_s) {
          current = segment;
          parts.refresh();
          cursor = current.start_s;
          page = -1;
          title.textContent = current.section || "整曲";
          setRepeat(false);
        }
        if (
          looping &&
          source &&
          (source.start_s !== current.start_s || source.end_s !== current.end_s)
        ) {
          setRepeat(false);
        }
        const t = audio.currentTime;
        if (source && t >= current.start_s - 0.05 && t <= current.end_s + 0.4)
          cursor = clamp(t, current.start_s, current.end_s);
        if (looping && source && (audio.ended || (!audio.paused && t >= (region?.end_s ?? current.end_s)))) {
          if (audio.ended) audio.play().catch(() => {});
          cursor = region?.start_s ?? current.start_s;
          audio.currentTime = cursor;
        }
        if (!source && looping) setRepeat(false);
        update();
        if (visible && source && !audio.paused) frame = requestAnimationFrame(sync);
      };
      audio.addEventListener(
        "scoreseek",
        () => {
          if (parts.selected) {
            parts.pause();
            cursor = clamp(audio.currentTime, current.start_s, current.end_s);
          }
          sync();
        },
        { signal: events.signal }
      );
      for (const name of [
        "play",
        "pause",
        "seeking",
        "seeked",
        "timeupdate",
        "phraseboundary",
        "ended",
        "emptied",
      ])
        audio.addEventListener(name, sync, { signal: events.signal, capture: true });
      parts.refresh(!!this.settings.openParts);
      const resize = new ResizeObserver(() => {
        const w = Math.max(
          320,
          Math.round(slot.clientWidth * (document.fullscreenElement === this ? 0.65 : 0.92))
        );
        if (width !== w) {
          width = w;
          slot.style.aspectRatio = width + " / " + height;
          const sampler = !!this.closest(".audition");
          const stepWidth = sampler ? 51 : 75;
          seconds = Math.min(
            24,
            Math.max(sampler ? 3.5 : 1.5, Math.floor((width - 102) / stepWidth) / 2)
          );
          page = -1;
          update();
        }
      });
      resize.observe(slot);
      const observer = new IntersectionObserver(
        (entries) => {
          visible = entries[0].isIntersecting;
          sync();
        },
        { rootMargin: "180px" }
      );
      observer.observe(this);
      this.disconnect = () => {
        events.abort();
        parts.dispose();
        observer.disconnect();
        resize.disconnect();
        cancelAnimationFrame(frame);
        version++;
      };
    }
    disconnectedCallback() {
      this.disconnect?.();
    }
  }
  customElements.define("phrase-score", PhraseScore);
  function listen(settings) {
    const panel = document.createElement("phrase-score");
    panel.settings = settings;
    return panel;
  }

  // 页面内打开选段，关闭后保留所在版本、复核草稿和滚动位置。
  async function openParts(options) {
    const { launch, voice, error } = options;
    const engine = document.querySelector('meta[name="local-parts"]')?.content;
    if (launch.disabled || document.querySelector("dialog.separation[open]")) return;
    launch.disabled = true;
    try {
      if (voice != null) window.PartMixer.prepare();
      if (document.fullscreenElement) await document.exitFullscreen();
      await import(engine || "/ui/separation.js");
      if (launch.isConnected && !document.querySelector("dialog.separation[open]"))
        window.openSeparation({ ...options, engine, node, control, clock });
    } catch {
      error("暂时无法打开分谱，请刷新后重试。");
    } finally {
      launch.disabled = false;
    }
  }

  // timeupdate 可能相隔数百毫秒。临近句尾时按媒体时钟补一次检查，变速或拖动后重算。
  function limitPlayback(audio, getEnd) {
    let timer;
    function check() {
      clearTimeout(timer);
      if (audio.paused || audio.seeking || audio.playbackRate <= 0) return;
      const end = getEnd();
      if (!Number.isFinite(end) || end >= audio.duration) return;
      const left = (end - audio.currentTime) / audio.playbackRate;
      if (left > 0) {
        timer = setTimeout(check, Math.max(5, left * 1000));
        return;
      }
      // 先让当前谱面的循环把播放头移回句首。
      audio.dispatchEvent(new Event("phraseboundary"));
      if (audio.currentTime >= end) audio.pause();
    }
    for (const name of [
      "playing",
      "pause",
      "seeking",
      "seeked",
      "timeupdate",
      "ratechange",
      "emptied",
    ])
      audio.addEventListener(name, check);
  }
  return { cover, listen, limitPlayback, openParts };
})();
