// 从获准的项目页执行。使用独立静音上下文，就绪后断开该上下文网络。
async (anchor) => {
  const url = new URL(anchor.url());
  if (!/^\/projects\/[^/]+$/.test(url.pathname) ||
      (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)))
    throw Error("请从项目页启动");
  const project = url.origin + url.pathname;
  const info = await (await anchor.request.get(project + "/workspace-context?compact=true")).json();
  const jobs = info.astra.jobs.filter((j) => j.mode === "parts" && j.state === "succeeded" &&
    j.instruments?.some((name) => /吉他|guitar/i.test(name)));
  if (!jobs.length) throw Error("需要明确标有吉他的已存分谱");
  const check = (v, msg) => { if (!v) throw Error(msg); };
  const reports = [];
  for (const width of [1440, 390]) for (const job of jobs) {
    const context = await anchor.context().browser().newContext({
      viewport: { width, height: width > 500 ? 970 : 844 },
    });
    try {
      const page = await context.newPage(), errors = [];
      let streams = 0, offline = false, additional = 0;
      page.setDefaultTimeout(12000);
      page.on("pageerror", (error) => errors.push(error.message));
      await context.route("**/*", (route) => {
        const req = route.request(), resource = new URL(req.url());
        if (resource.origin !== url.origin || !["HEAD", "GET"].includes(req.method())) {
          errors.push("写入或跨域请求");
          return route.abort();
        }
        if (/\/(buffer|\d+\.wav)$/.test(resource.pathname)) {
          streams++;
          if (offline) additional++;
        }
        return route.continue();
      });
      await page.addInitScript(() => {
        const connect = AudioNode.prototype.connect;
        const start = AudioBufferSourceNode.prototype.start;
        window.guitarStarts = [];
        AudioNode.prototype.connect = function (target, ...args) {
          if (!(target instanceof AudioDestinationNode)) return connect.call(this, target, ...args);
          const silent = this.context.createGain();
          silent.gain.value = 0;
          connect.call(this, silent);
          connect.call(silent, target);
          return target;
        };
        AudioBufferSourceNode.prototype.start = function (at, offset, ...args) {
          window.guitarStarts.push({ offset, loop: this.loop, a: this.loopStart, b: this.loopEnd });
          return start.call(this, at, offset, ...args);
        };
        document.addEventListener("play", (e) => {
          if (e.target instanceof HTMLMediaElement) e.target.muted = true;
        }, true);
      });
      await page.goto(project + "?view=astra&job=" + encodeURIComponent(job.id));
      const score = page.locator("phrase-score").first();
      const tab = score.locator(".part-fret-toggle");
      const panel = score.locator(".fret-guide");
      const button = (i) => score.locator('[data-key="' + i + '"]');
      await score.locator(".part-buffer[data-state=ready]").waitFor({ timeout: 90000 });
      await tab.waitFor();
      offline = true;
      await context.setOffline(true);
      await tab.click();
      check(await panel.isVisible() && !(await score.locator(".phrase-keys").isVisible()), "跟奏未切换");
      check(await page.evaluate(() => !window.guitarStarts.length), "切视图时自动发声");
      const i = job.instruments.findIndex((name) => /吉他|guitar/i.test(name));
      const checkPositions = async () => score.evaluate((s) => {
        const tones = [...s.querySelectorAll(".part-row .tone")];
        const numbers = [...s.querySelectorAll(".fret-note")];
        const open = [64,59,55,50,45,40];
        const matches = numbers.every(({ dataset: d }) => tones.some(({ dataset: n }) =>
          n.time === d.time && +n.midi === open[d.string - 1] + +d.fret));
        const dots = [...s.querySelectorAll(".fret-dot.current")];
        const sync = dots.every(({ dataset: d }) =>
          open[d.string - 1] + +d.fret === +d.midi &&
          s.querySelector('.fret-note.playing[data-string="' + d.string + '"][data-fret="' + d.fret + '"]'));
        return { marks: numbers.length, matches, sync, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      const first = await checkPositions();
      check(first.matches && first.sync && first.overflow <= 1, "弦位、音高或布局错误");
      await button(i).click();
      await page.waitForFunction(() => window.guitarStarts.length > 0);
      // 在同一次起音内观察连续两帧，不能仅凭品号或颜色判定弦振生效。
      const moving = await page.waitForFunction(() => {
        const host = document.querySelector("phrase-score .fret-guide");
        const lines = [...host.querySelectorAll(".fret-wire path")];
        for (const dot of host.querySelectorAll(".fret-dot.current")) {
          const path = lines[Number(dot.dataset.string) - 1];
          const d = path?.getAttribute("d");
          if (!path?.classList.contains("sounding") || !d.includes("C")) continue;
          const tab = host.closest("phrase-score").querySelectorAll(".fret-tab path")[+dot.dataset.string - 1];
          const ripple = tab?.getAttribute("d");
          const last = window.lastWire;
          window.lastWire = { dot, d, ripple };
          if (last?.dot === dot && last.d !== d && last.ripple !== ripple &&
              ripple?.includes("C") && tab.classList.contains("sounding"))
            return { wires: lines.length, string: +dot.dataset.string, fret: +dot.dataset.fret };
        }
        return false;
      }, null, { timeout: 15000 });
      const motion = await moving.jsonValue();
      await moving.dispose();
      check(motion.wires === 6, "吉他弦数不正确");
      const flat = () => score.locator(".fret-wire path, .fret-tab path").evaluateAll((paths) =>
        paths.length === 12 && paths.every((p) => !p.getAttribute("d").includes("C")));
      await score.locator(".play-score").click();
      check(await flat(), "暂停后仍有弦振");
      await score.locator(".phrase-staff").press("Home");
      await page.emulateMedia({ reducedMotion: "reduce" });
      const before = await page.evaluate(() => window.guitarStarts.length);
      await panel.getByRole("button", { name: "下一音" }).click();
      await page.waitForFunction((n) => window.guitarStarts.length > n, before);
      await score.locator(".fret-note.playing").first().waitFor();
      check(await flat(), "减少动态效果时仍有弦振");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await score.locator(".play-score").click();
      const state = await checkPositions();
      check(state.marks && state.matches && state.sync && state.overflow <= 1, "逐音定位错误");
      const fret = score.locator(".fret-note").first();
      const time = Number(await fret.getAttribute("data-time"));
      await fret.click();
      await page.waitForFunction((expected) =>
        Math.abs(window.guitarStarts.at(-1).offset - expected) < 1 / 32000, time - job.excerpt.start_s);
      const toggle = score.locator(".part-map-toggle");
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      await score.locator(".stem-action").click();
      await page.waitForFunction(() => window.guitarStarts.at(-1).loop);
      const count = await page.evaluate(() => window.guitarStarts.length);
      await tab.click();
      check(!(await panel.isVisible()) && await score.locator(".phrase-keys").isVisible(), "琴键未恢复");
      await tab.click();
      check(await page.evaluate(() => window.guitarStarts.length) === count, "换视图时重启音源");
      if (job.instruments.length > 1) {
        const other = job.instruments.findIndex((name) => /唱|人声|vocal/i.test(name));
        if (other >= 0) {
          await button(other).click();
          check(!(await panel.isVisible()) && !(await tab.isVisible()), "非吉他声部保留了旧指法");
          await button(i).click();
          check(await panel.isVisible(), "切回吉他未恢复跟奏");
        }
      }
      check(!errors.length && streams === 1 && additional === 0, "请求或播放异常 " + errors.join(", "));
      reports.push({ width, marks: state.marks, pitch: state.matches, sync: state.sync, motion, streams, additional });
    } finally {
      await context.close();
    }
  }
  return reports;
}
