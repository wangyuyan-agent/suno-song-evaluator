// 在授权项目页运行。只读、静音，断网仅作用于独立的测试上下文。
// 默认测试声部最多的一段，?all=1 检查全部，?early=1 在缓冲完成前开始试听。
async (anchor) => {
  const here = new URL(anchor.url());
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(here.hostname);
  const target = here.hash.startsWith("#/projects/") ? new URL(here.hash.slice(1), here.origin) : here;
  if ((!local && here.protocol !== "https:") || !/^\/projects\/[^/]+$/.test(target.pathname))
    throw Error("请从授权项目页面启动");
  const project = here.origin + target.pathname;
  const opts = target.searchParams;
  const mobile = opts.get("viewport") === "mobile";
  const early = opts.get("early") === "1";
  const wan = local && opts.get("wan") === "1";
  const rate = wan ? Number(opts.get("rate") || 750000) : null;
  if (wan && (!Number.isSafeInteger(rate) || rate <= 0)) throw Error("rate 应为每秒下载字节数");
  const hold = Math.max(0, Math.min(24, Number(opts.get("hold") || 0)));
  const settle = Math.max(0, Math.min(10000, Number(opts.get("settle") || 0)));
  const data = await (await anchor.request.get(project + "/workspace-context?compact=true")).json();
  const jobs = data.astra.jobs.filter((j) =>
    j.mode === "parts" && j.state === "succeeded" && j.instruments?.length
  ).sort((a, b) => b.instruments.length - a.instruments.length);
  if (!(jobs[0]?.instruments.length >= 2)) throw Error("需要至少一份多声部分谱");
  const results = [];
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  for (const job of opts.get("all") === "1" ? jobs : jobs.slice(0, 1)) {
    const context = await anchor.context().browser().newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(60000);
      const errors = [], requests = [];
      let offline = false;
      page.on("pageerror", (e) => errors.push(e.message));
      await context.route("**/*", (route) => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== here.origin || !["GET", "HEAD"].includes(request.method())) {
          errors.push("写入或跨域请求");
          return route.abort();
        }
        if (/\/(?:buffer|\d+\.wav)$/.test(url.pathname))
          requests.push({ stream: url.pathname.endsWith("/buffer"), offline });
        return route.continue();
      });
      if (wan) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", {
          offline: false, latency: 165, downloadThroughput: rate, uploadThroughput: 500000,
        });
      }
      await page.addInitScript(() => {
        const { start, stop } = AudioBufferSourceNode.prototype, connect = AudioNode.prototype.connect;
        const trace = window.trace = { starts: [], states: [], tick: 0, firstAudio: 0, plays: 0 };
        const now = () => performance.now();
        const live = new Map();
        const samples = new Float32Array(2048);
        let ctx, meter, renderer;
        // 只标记真实 Buffer 的归属，不拦截取流，不替换播放器的样本、时钟或调度。
        Object.defineProperty(window, "PartRenderer", {
          configurable: true,
          set(Renderer) {
            const preload = Renderer.prototype.preload;
            Renderer.prototype.preload = function (...args) {
              renderer = this;
              trace.begin ??= now();
              const p = preload.apply(this, args);
              p.then(() => { if (this.score?.state === "ready") trace.ready ??= now(); });
              return p;
            };
            Object.defineProperty(window, "PartRenderer", { value: Renderer, configurable: true });
          },
        });
        document.addEventListener("click", (e) => {
          if (e.target.closest("button, .tone")) trace.tick = now();
        }, true);
        document.addEventListener("play", (e) => {
          if (e.target instanceof HTMLMediaElement) { e.target.muted = true; trace.plays++; }
        }, true);
        AudioNode.prototype.connect = function (dest, ...args) {
          if (!(dest instanceof AudioDestinationNode)) return connect.call(this, dest, ...args);
          if (!ctx) {
            ctx = this.context;
            ctx.addEventListener("statechange", () => trace.states.push([ctx.state, now()]));
          }
          meter = ctx.createAnalyser();
          meter.fftSize = samples.length;
          const mute = ctx.createGain();
          mute.gain.value = 0;
          connect.call(this, meter);
          connect.call(meter, mute);
          connect.call(mute, dest);
          return dest;
        };
        AudioBufferSourceNode.prototype.start = function (when, offset, ...rest) {
          const score = renderer.score;
          let id = score.tracks.indexOf(this.buffer);
          let block = 0;
          if (id === -1) {
            id = score.chunks.findIndex((chunks) => chunks.includes(this.buffer));
            if (id >= 0) block = score.chunks[id].indexOf(this.buffer) * score.step;
          }
          const record = {
            id, when, origin: when - offset - block, end: when + (rest[0] ?? Infinity),
            delay: now() - trace.tick + (when - this.context.currentTime) * 1000,
            loop: this.loop, a: this.loopStart, b: this.loopEnd, ready: !!trace.ready,
          };
          trace.starts.push(record);
          live.set(this, record);
          this.addEventListener("ended", () => live.delete(this));
          return start.call(this, when, offset, ...rest);
        };
        // ended 事件可能晚于音频时钟，不把已到停止时刻的旧音源计入同步检查。
        AudioBufferSourceNode.prototype.stop = function (at = 0) {
          const result = stop.call(this, at);
          const record = live.get(this);
          if (record) record.stop = at;
          return result;
        };
        window.sample = () => {
          const tracks = renderer?.score?.tracks;
          const at = ctx?.currentTime ?? 0;
          const active = [...live.values()].filter((v) =>
            v.when <= at && at < v.end && at < (v.stop ?? Infinity));
          meter?.getFloatTimeDomainData(samples);
          const rms = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length);
          if (rms > 1e-5 && !trace.firstAudio) trace.firstAudio = now() - trace.tick;
          return {
            at, rms, active, started: !!ctx,
            lengths: tracks?.map((t) => t.length),
            extra: document.documentElement.scrollWidth - innerWidth,
          };
        };
      });
      await page.goto(project + "?view=astra&job=" + encodeURIComponent(job.id), {
        waitUntil: "domcontentloaded",
      });
      const score = page.locator("phrase-score").first();
      const key = (id) => score.locator('[data-key="' + id + '"]');
      const press = async (id) => key(id).click();
      const ready = async () => {
        await page.waitForFunction(() => {
          const state = document.querySelector(".part-buffer")?.dataset.state;
          return ["ready", "idle", "error"].includes(state);
        });
        check(await score.locator(".part-buffer").getAttribute("data-state") === "ready", "预缓冲失败");
        await page.waitForFunction(() => window.trace.ready > 0);
        const s = await page.evaluate(() => window.sample());
        check(s.lengths.length === job.instruments.length &&
          s.lengths.every((x) => x > 0 && x === s.lengths[0]), "声部未全部就绪");
        offline = true;
        await context.setOffline(true);
      };
      const sample = () => page.evaluate(() => window.sample());
      const n = job.instruments.length, ids = Array.from({ length: n }, (_, i) => i);
      const stats = { voices: n, latency: [], checks: 0, drift: 0, peakRms: 0 };
      const verify = async (expected) => {
        // 成员与时钟偏差取同一帧，避免跨越切换边界后测到下一组。
        const snapshot = await page.waitForFunction((wanted) => {
          const state = window.sample();
          const live = state.active.map((a) => a.id).sort();
          return live.join() === wanted.join() && state;
        }, expected, { timeout: 6000 });
        const { active, rms, extra } = await snapshot.jsonValue();
        await snapshot.dispose();
        const times = active.map((a) => a.origin);
        const drift = Math.max(...times) - Math.min(...times);
        check(extra <= 1, "出现横向滚动");
        check(drift < 0.00003125, "轨道时钟偏差超过 1 个采样点");
        const labels = await score.locator(".part-row").evaluateAll((els) => els.map((e) => e.dataset.name));
        check(labels.join() === expected.map((i) => job.instruments[i]).join(), "可见谱面与声音不一致");
        stats.peakRms = Math.max(stats.peakRms, rms);
        stats.drift = Math.max(stats.drift, drift);
        stats.checks++;
      };
      await key(0).waitFor();
      if (!early) await ready();
      else if (settle) await page.waitForTimeout(settle);
      check(!(await sample()).started, "未点击时启用了音频输出");
      await press(0);
      await page.waitForFunction(() => window.sample().rms > 1e-5);
      if (n > 1) await press("multi");
      for (const i of ids.slice(1)) await press(i);
      await verify(ids);
      if (early) await ready();
      if (hold && !results.length) {
        await page.waitForFunction((seconds) =>
          window.sample().at - window.trace.starts[0].when >= seconds, hold);
        await verify(ids);
      }
      const before = await page.evaluate(() => window.trace.starts);
      const origins = before.map((b) => b.origin);
      const gap = Math.max(...ids.map((id) => {
        const list = before.filter((b) => b.id === id);
        return Math.max(0, ...list.slice(1).map((b, i) => Math.abs(b.when - list[i].end)));
      }));
      check(gap < 1 / 32000 && Math.max(...origins) - Math.min(...origins) < 1 / 32000,
        "连续播放有空隙或错位");
      stats.gap = gap;
      const staff = score.locator(".phrase-staff");
      await staff.press("Home");
      await verify(ids);
      if (n > 1) {
        await press("solo");
        await verify([n - 1]);
        for (let k = 0; k < Math.max(n, 12); k++) {
          const id = k % n;
          await press(id);
          await verify([id]);
          const last = await page.evaluate(() => window.trace.starts.at(-1));
          stats.latency.push(Math.round(last.delay));
        }
        const last = (Math.max(n, 12) - 1) % n;
        await press("multi");
        for (const id of ids) if (id !== last) await press(id);
        await verify(ids);
        const levels = score.locator(".part-levels");
        await levels.locator("summary").click();
        await levels.locator("input").first().fill("37");
        check(await levels.locator("output").first().textContent() === "37%", "音量调节失效");
        await levels.locator("summary").click();
      }
      await score.locator(".repeat-score").click();
      await staff.press("End");
      await page.waitForTimeout(240);
      await verify(ids);
      const after = await sample();
      check(after.active.length === n && after.active.every((s) => s.loop), "循环没有持续播放整轨");
      await score.locator(".phrase-staff .tone").first().click({ force: true });
      await verify(ids);
      if (opts.get("timeline") === "1") {
        const toggle = score.locator(".part-map-toggle");
        if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
        const map = score.locator(".stem-map");
        await map.locator(".stem-legend").filter({ hasText: "波形" }).waitFor();
        const labels = map.locator(".stem-name");
        check((await labels.allTextContents()).join() === job.instruments.join(), "时间轴声部错位");
        const field = map.locator(".stem-field");
        await field.scrollIntoViewIfNeeded();
        const rect = await field.boundingBox();
        const y = rect.y + rect.height / 2;
        const len = job.excerpt.end_s - job.excerpt.start_s;
        // 反向框选，校验浏览器实际播放的整轨偏移，不能用 UI 显示值代替。
        await page.mouse.move(rect.x + rect.width * 0.51, y);
        await page.mouse.down();
        await page.mouse.move(rect.x + rect.width * 0.28, y, { steps: 5 });
        await page.mouse.up();
        // 像素取整只影响拖动落点。后续调节 0.1 秒须等到新音源生效，窄屏一像素可能已超过 0.1 秒。
        const offset = async (edge) =>
          Number(await map.locator(".edge-" + edge).getAttribute("aria-valuenow")) - job.excerpt.start_s;
        const a = await offset("a"), b = await offset("b");
        check(Math.max(Math.abs(a - len * 0.28), Math.abs(b - len * 0.51)) < 1.1 * len / rect.width,
          "时间轴位置与框选位置不符");
        const assertLoop = async (wanted, from, to) => {
          await page.waitForFunction(({ wanted, from, to, tolerance }) => {
            const { active, extra } = window.sample();
            return extra <= 1 && active.map((s) => s.id).sort().join() === wanted.join() &&
              active.every((s) => s.loop && Math.abs(s.a - from) < tolerance &&
                Math.abs(s.b - to) < tolerance);
          }, { wanted, from, to, tolerance: 1 / 32000 }, { timeout: 3000 });
          stats.checks++;
        };
        await assertLoop(ids, a, b);
        await map.locator(".edge-a").press("ArrowRight");
        await assertLoop(ids, a + 0.1, b);
        if (n > 1) {
          const retained = (await sample()).active.find((s) => s.id === 0).when;
          await labels.nth(1).click();
          await assertLoop(ids.filter((i) => i !== 1), a + 0.1, b);
          await labels.nth(1).click();
          await assertLoop(ids, a + 0.1, b);
          check((await sample()).active.find((s) => s.id === 0).when === retained, "组合切换重启保留轨");
        }
        await map.locator(".stem-action").click();
        await page.waitForFunction(() => {
          const { active } = window.sample();
          return active.length && active.every((s) => !s.loop);
        });
        await verify(ids);
        stats.timeline = true;
      }
      await score.locator(".play-score").click();
      await page.waitForFunction(() => window.sample().active.length === 0, null, { timeout: 2000 });
      const trace = await page.evaluate(() => window.trace);
      const resources = await page.evaluate(() => performance.getEntriesByType("resource")
        .filter((r) => r.name.includes("/buffer?"))
        .map((r) => ({ at: r.startTime, bytes: r.encodedBodySize })));
      const stalls = trace.states.filter(([s]) => s === "suspended");
      const stalledMs = stalls.reduce((sum, [, at]) => {
        const resumed = trace.states.find(([s, t]) => t > at && s === "running");
        return sum + ((resumed?.[1] ?? at) - at);
      }, 0);
      Object.assign(stats, {
        loadMs: Math.round(trace.ready - (resources[0]?.at ?? trace.begin)),
        visibleWaitMs: Math.round(trace.ready - trace.begin),
        clickToSampleMs: Math.round(trace.firstAudio),
        streamBytes: resources.reduce((sum, r) => sum + r.bytes, 0), starts: trace.starts.length,
        requests: requests.length, afterReady: requests.filter((r) => r.offline).length,
        stalls: stalls.length, stalledMs: Math.round(stalledMs), maxSwitchMs: Math.max(0, ...stats.latency),
      });
      check(!errors.length, "页面异常 " + errors.join(", "));
      check(!trace.plays && stats.peakRms > 1e-5, "没有真实样本或原曲叠播");
      check(stats.requests === 1 && requests[0].stream && !stats.afterReady && stats.streamBytes > 0,
        "分谱重复取流 " + JSON.stringify(stats));
      check(!stalls.length, "持续播放意外暂停 " + JSON.stringify(stats));
      check(stats.maxSwitchMs < 100, "切换调度过慢 " + JSON.stringify(stats));
      results.push(stats);
    } finally {
      await context.close();
    }
  }
  return { mobile, early, wan, rate, hold, settle, results };
}
