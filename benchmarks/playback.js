// 只读测试，使用项目内真实可播放的录音。每个页面单独开临时上下文，保留浏览器缓存行为。
// 从 /projects/<id> 或本机 /#/projects/<id> 运行。查询参数 settle 为阅读等待毫秒。
async (anchor) => {
  const here = new URL(anchor.url());
  const target = here.hash.startsWith("#/projects/") ? new URL(here.hash.slice(1), here.origin) : here;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(here.hostname);
  if ((!local && here.protocol !== "https:") || !/^\/projects\/[^/]+$/.test(target.pathname))
    throw Error("请从授权项目页面启动");
  const params = target.searchParams;
  const settle = Math.min(10000, Math.max(0, Number(params.get("settle") ?? 2500)));
  const wan = local && params.get("wan") === "1";
  const project = here.origin + target.pathname;
  const resp = await anchor.request.get(project + "/workspace-context?compact=true");
  if (!resp.ok()) throw Error("项目不可读");
  const ctx = await resp.json();
  const first = (mode) => ctx.astra?.jobs?.find((j) => j.mode === mode && j.state === "succeeded");
  const review = first("review"), parts = first("parts");
  const blind = ctx.latest_listening?.review_url;
  const browser = anchor.context().browser();
  const results = [];
  const input = params.get("sample")?.split(",");
  const measure = async (name, path, ready, play) => {
    if (input && !input.includes(name)) return;
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(55000);
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      if (wan)
        await cdp.send("Network.emulateNetworkConditions", {
          offline: false, latency: 165, downloadThroughput: 750000, uploadThroughput: 500000,
        });
      const errors = [], requests = new Map();
      page.on("pageerror", (e) => errors.push(e.name));
      page.on("response", (r) => {
        if (r.status() >= 400) errors.push(r.status());
      });
      page.on("request", (r) => {
        if (r.method() !== "GET" && r.method() !== "HEAD") errors.push("write");
      });
      cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
        const url = new URL(request.url);
        const p = url.pathname;
        if (/\/(?:audio|buffer)$|\.wav$|^\/listening-media\/[^/]+\/[^/]+$/.test(p))
          requests.set(requestId, { bytes: 0, score: p.endsWith("/buffer") });
      });
      cdp.on("Network.dataReceived", (e) => {
        const entry = requests.get(e.requestId);
        if (entry) entry.bytes += e.dataLength;
      });
      const streams = () => [...requests.values()].filter((r) => r.score);
      const bytes = (entries = requests.values()) => [...entries].reduce((s, r) => s + r.bytes, 0);
      await page.addInitScript(() => {
        let tick = 0, begun = 0, meter;
        // 原曲以 playing 事件计时，分谱在浏览器输出分析器首次有非零样本时计时。
        document.addEventListener("click", () => {
          tick = performance.now();
          begun = 0;
        }, true);
        document.addEventListener("play", (e) => {
          if (e.target instanceof HTMLMediaElement) e.target.muted = true;
        }, true);
        document.addEventListener("playing", (e) => {
          if (!begun && e.target instanceof HTMLMediaElement && !e.target.paused)
            begun = performance.now();
        }, true);
        const connect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (dest, ...args) {
          if (!(dest instanceof AudioDestinationNode)) return connect.call(this, dest, ...args);
          meter = this.context.createAnalyser();
          meter.fftSize = 2048;
          const silent = this.context.createGain();
          silent.gain.value = 0;
          connect.call(this, meter);
          connect.call(meter, silent);
          connect.call(silent, dest);
          return dest;
        };
        const buf = new Float32Array(2048);
        window.sampleStart = (stem) => {
          if (!tick) return null;
          if (stem) {
            if (!meter) return null;
            meter.getFloatTimeDomainData(buf);
            if (!buf.some((s) => Math.abs(s) > 0.00001)) return null;
            return Math.round(performance.now() - tick);
          }
          return begun && Math.round(begun - tick + 0.5);
        };
      });
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await page.locator(ready).first().waitFor({ state: "visible" });
      await page.waitForTimeout(settle);
      const data = { name, preBytes: bytes(), ms: {} };
      const preScoreBytes = bytes(streams());
      const playing = () => page.evaluate(() =>
        [...document.querySelectorAll("audio")].filter((a) => !a.paused).length);
      if (await playing()) throw Error("预取不应自动播放");
      const start = async (key, control, stem = false) => {
        await control.click();
        const reading = await page.waitForFunction((isStem) => window.sampleStart(isStem), stem);
        data.ms[key] = await reading.jsonValue();
        await page.waitForTimeout(160);
        if (await playing() !== (stem ? 0 : 1)) throw Error("播放源数量错误");
      };
      await play(start, page);
      if (errors.length) throw Error(name + " " + errors.join(","));
      if (streams().length) {
        if (name !== "parts" || streams().length !== 1) throw Error("意外的整谱请求");
        Object.assign(data, {
          preScoreBytes, scoreBytes: bytes(streams()), scoreRequests: streams().length,
          voices: parts.instruments.length, duration: parts.excerpt.end_s - parts.excerpt.start_s,
        });
      }
      results.push({ ...data, requests: requests.size, bytes: bytes() });
    } finally {
      await context.close();
    }
  };
  if (ctx.candidates?.some((c) => c.audio_url)) {
    await measure("overview", project, ".record-row .record-play", async (start, page) => {
      const rows = page.locator(".record-row .record-play");
      await start("first", rows.first());
      await rows.first().click();
      await start("resume", rows.first());
      if (await rows.count() > 1) {
        await start("next", rows.nth(1));
        await start("back", rows.first());
      }
    });
  }
  if (/^\/listening\/[a-zA-Z0-9_-]+$/.test(blind || "")) {
    await measure("blind", here.origin + blind, ".blind-workspace", async (start, page) => {
      const btns = page.locator(".blind-player .blind-button.primary");
      if (await btns.count() === 2) {
        await start("a", btns.first());
        await start("b", btns.last());
        await start("again", btns.first());
      }
    });
  }
  const url = (j) => project + "?view=astra&job=" + encodeURIComponent(j.id);
  if (review) {
    await measure("review", url(review), "#ear-lead", async (start, page) => {
      const cue = page.locator("#ear-lead .play-score").first();
      if (await cue.count()) {
        await start("cue", cue);
        await cue.click();
        await start("resume", cue);
        const full = page.getByRole("button", { name: "播放首选全曲" });
        if (await full.count()) await start("full", full.first());
      }
    });
  }
  if (parts) {
    await measure("parts", url(parts), ".part-choice[data-index]", async (start, page) => {
      const firstVoice = page.locator('.part-choice[data-index="0"]').first();
      await start("solo", firstVoice, true);
      await start("original", page.locator('[data-key="original"]').first());
    });
  }
  if (!results.length) throw Error("没有匹配的试听场景");
  return { settle, wan, results };
}
