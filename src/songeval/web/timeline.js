// 仅在分谱中载入。符条来自谱面，淡色包络来自已缓冲的声部，两者不可相互替代。
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// 所有声部采用相同刻度。逐声道累加能量，避免反相的左右声道互相抵消。
// 每轨只保留 512 个点，后续缩放和换轨都不再访问 PCM。
function envelope(buffer) {
  const bins = new Float32Array(512);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const samples = buffer.getChannelData(c);
    for (let i = 0, left = 0; i < bins.length; i++) {
      const right = Math.floor((i + 1) * samples.length / bins.length);
      let power = 0;
      for (let k = left; k < right; k++) power += samples[k] * samples[k];
      bins[i] += power / Math.max(1, right - left);
      left = right;
    }
  }
  return bins.map((power) =>
    Math.min(1, Math.log1p(80 * Math.sqrt(power / buffer.numberOfChannels)) / Math.log(41))
  );
}

function draw(row, span, width) {
  const { canvas, part, levels } = row;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const h = canvas.clientHeight;
  if (!width || !h) return;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  ctx.fillStyle = getComputedStyle(canvas).getPropertyValue("--lit");
  if (levels) {
    ctx.globalAlpha = 0.23;
    const dx = width / levels.length;
    levels.forEach((value, i) => {
      const size = value * (h - 2);
      ctx.fillRect(i * dx, (h - size) / 2, dx, size);
    });
  }
  ctx.globalAlpha = 1;
  const { notes, percussion } = part;
  let low = 128, high = 0;
  for (const n of notes) {
    low = Math.min(low, n.midi);
    high = Math.max(high, n.midi);
  }
  const unit = (h - 9) / Math.max(high - low, 9);
  const px = width / (span.end_s - span.start_s);
  for (const n of notes) {
    const x = (n.start_s - span.start_s) * px;
    const y = h / 2 - (percussion ? 0 : unit * (n.midi - (high + low) / 2));
    const length = Math.max(1.5, (n.end_s - n.start_s) * px - 1);
    ctx.fillRect(x, y - (percussion ? 4 : 1.4), length, percussion ? 8 : 2.8);
  }
}

export function createTimeline({
  host, span, parts, node, clock, control, getRegion, setRegion, cursor, locate, seek, toggle, select,
}) {
  const { start_s: start, end_s: end } = span;
  const length = end - start;
  const fraction = (time) => clamp((time - start) / length, 0, 1);
  const percent = (time) => (fraction(time) * 100).toFixed(4) + "%";
  const root = node("div", "stem-map");
  const info = node("div", "stem-info");
  const legend = node("span", "stem-legend", "音符");
  legend.title = "短线表示每轨的音符与相对音高，空白处也可能有声音。";
  const hint = node("span", "stem-hint", "点按定位 · 横拖循环");
  const action = control("stem-action", "", () => {
    if (getRegion()) return setRegion(null);
    const a = clamp(cursor(), start, Math.max(start, end - 3));
    setRegion({ start_s: a, end_s: Math.min(a + 3, end) });
  });
  const readout = node("span", "stem-range");
  const pageKey = node("span", "stem-page-key", "当前谱行");
  const actions = node("div", "stem-actions");
  actions.append(action);
  info.append(legend, pageKey, hint, readout, actions);
  const labels = node("div", "stem-names");
  const chart = node("div", "stem-plot");
  const lanes = node("div", "stem-lanes");
  const ruler = node("div", "stem-ruler");
  ruler.setAttribute("aria-hidden", "true");
  for (let i = 0; i <= 4; i++)
    ruler.append(node("span", "", clock(start + length * i / 4)));
  chart.append(ruler, lanes);
  const rows = parts.map((part, i) => {
    const label = control("stem-name", part.name, () => select(i));
    label.title = part.name;
    label.setAttribute("aria-label", "时间轴 · " + part.name);
    const canvas = node("canvas", "stem-lane");
    label.dataset.voice = canvas.dataset.voice = i % 6;
    canvas.setAttribute("aria-hidden", "true");
    labels.append(label);
    lanes.append(canvas);
    return { label, canvas, part };
  });
  const page = node("div", "stem-page");
  const pointer = node("div", "stem-needle");
  const field = node("div", "stem-field");
  const band = node("div", "stem-band");
  const hover = node("span", "stem-hover");
  hover.hidden = true;
  const slider = (el, label) => {
    el.tabIndex = 0;
    el.setAttribute("role", "slider");
    el.setAttribute("aria-label", label);
    el.setAttribute("aria-valuemin", start);
    el.setAttribute("aria-valuemax", end);
    return el;
  };
  const a = slider(node("div", "stem-edge edge-a"), "循环起点");
  const b = slider(node("div", "stem-edge edge-b"), "循环终点");
  slider(field, "声部时间轴，方向键定位，回车试听");
  lanes.append(page, field, pointer, band, a, b, hover);
  root.append(info, labels, chart);
  host.replaceChildren(root);

  function value(el, time) {
    el.setAttribute("aria-valuenow", time);
    el.setAttribute("aria-valuetext", clock(time));
  }
  let last, lastStart, lastEnd;
  function paint(t, from, to) {
    if (lastStart !== from || lastEnd !== to) {
      lastStart = from;
      lastEnd = to;
      page.hidden = pageKey.hidden = !(to > from) || (from <= start && to >= end);
      if (!page.hidden) {
        page.style.left = percent(from);
        page.style.width = (fraction(to) - fraction(from)) * 100 + "%";
      }
    }
    const x = percent(t);
    if (last === x) return;
    pointer.style.transform = "translateX(" + x + ")";
    if (last == null || field.getAttribute("aria-valuetext") !== clock(t)) value(field, t);
    last = x;
  }
  function region(r = getRegion()) {
    band.hidden = a.hidden = b.hidden = readout.hidden = !r;
    hint.hidden = !!r;
    action.hidden = length < 0.5;
    action.textContent = r ? "取消选段" : length <= 3 ? "循环整段" : "循环 3 秒";
    if (!r) return;
    const from = r.start_s, to = r.end_s;
    band.style.left = a.style.left = percent(from);
    band.style.width = (fraction(to) - fraction(from)) * 100 + "%";
    b.style.left = percent(to);
    value(a, from);
    value(b, to);
    a.setAttribute("aria-valuemax", to - 0.5);
    b.setAttribute("aria-valuemin", from + 0.5);
    readout.textContent = clock(from) + " – " + clock(to) + " · " + (to - from).toFixed(1) + " 秒";
  }
  function adjust(edge, t) {
    const { start_s: lo, end_s: hi } = getRegion();
    return edge === a
      ? { start_s: clamp(t, start, hi - 0.5), end_s: hi }
      : { start_s: lo, end_s: clamp(t, lo + 0.5, end) };
  }
  let drag;
  const timeAt = (e) => {
    const rect = lanes.getBoundingClientRect();
    return clamp(start + length * (e.clientX - rect.left) / rect.width, start, end);
  };
  function preview(e) {
    if (e.pointerId !== drag.id) return;
    if (Math.abs(e.clientX - drag.x) < 5 && !drag.next) return;
    const t = timeAt(e);
    if (drag.edge) drag.next = adjust(drag.edge, t);
    else {
      const lo = Math.min(drag.time, t, end - 0.5);
      drag.next = { start_s: lo, end_s: Math.max(lo + 0.5, drag.time, t) };
    }
    region(drag.next);
  }
  lanes.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    const edge = e.target === a || e.target === b ? e.target : null;
    drag = { id: e.pointerId, time: timeAt(e), x: e.clientX, edge };
    hover.hidden = true;
    lanes.setPointerCapture(e.pointerId);
  });
  lanes.addEventListener("pointermove", (e) => {
    if (drag) {
      if (length >= 0.5) preview(e);
    } else if (e.pointerType === "mouse") {
      const t = timeAt(e);
      hover.textContent = clock(t);
      hover.style.left = "clamp(32px," + percent(t) + ",100% - 32px)";
      hover.hidden = false;
    }
  });
  lanes.addEventListener("pointerleave", () => { hover.hidden = true; });
  lanes.addEventListener("pointerup", (e) => {
    if (drag?.id !== e.pointerId) return;
    if (length >= 0.5) preview(e);
    const { next, time, edge } = drag;
    drag = null;
    if (next) setRegion(next);
    else if (!edge) locate(time);
  });
  lanes.addEventListener("lostpointercapture", (e) => {
    if (drag?.id !== e.pointerId) return;
    drag = null;
    region();
  });
  lanes.addEventListener("keydown", (e) => {
    const r = getRegion(), edge = e.target;
    const t = edge === a ? r.start_s : edge === b ? r.end_s : cursor();
    const step = e.shiftKey ? 1 : 0.1;
    let next;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = t + step;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = t - step;
    else if (e.key === "Home") next = start;
    else if (e.key === "End") next = end;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
      return;
    }
    else if (e.key === "Escape" && r) {
      e.preventDefault();
      field.focus({ preventScroll: true });
      setRegion(null);
      return;
    } else return;
    e.preventDefault();
    if (edge === field) seek(next);
    else setRegion(adjust(edge, next));
  });

  let frame, measured = false;
  const observer = new ResizeObserver(() => {
    const width = lanes.clientWidth;
    if (width) for (const row of rows) draw(row, span, width);
  });
  observer.observe(lanes);
  return {
    paint, region, actions,
    mark(selected) {
      rows.forEach(({ label, canvas }, i) => {
        label.setAttribute("aria-pressed", String(selected.has(i)));
        canvas.classList.toggle("muted", !!selected.size && !selected.has(i));
      });
    },
    envelope(buffers) {
      if (measured || !buffers.length) return;
      measured = true;
      // 每帧最多测一轨，优先响应换轨和音符点击。
      let index = 0;
      function measure() {
        if (!buffers[index]) {
          measured = false;
          return;
        }
        const row = rows[index];
        row.levels = envelope(buffers[index]);
        draw(row, span, lanes.clientWidth);
        if (++index < rows.length) frame = requestAnimationFrame(measure);
        else {
          legend.textContent = "音符与波形";
          legend.title = "短线表示相对音高，底纹表示已缓冲声部的音量起伏，不随试听音量改变。";
        }
      }
      frame = requestAnimationFrame(measure);
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      root.remove();
    },
  };
}
