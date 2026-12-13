// 在本机已保存的两声部以上分谱运行。只发 GET，请求的声音在测试标签内静音。
// 记录按钮点击到首次音源调度的时间，校验真实解码、声部选择、相位和静音。
async (anchor) => {
  const url = new URL(anchor.url());
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.searchParams.get("view") !== "astra" ||
    !url.searchParams.has("job")
  )
    throw Error("请从本机已保存的乐器分谱打开");
  const page = await anchor.context().newPage();
  const failures = [],
    downloads = [],
    checks = [];
  page.setDefaultTimeout(60000);
  page.on("pageerror", (e) => failures.push(e.message));
  page.on("request", (r) => {
    if (r.method() !== "GET") failures.push("意外写请求");
    if (/\/audio$/.test(r.url())) failures.push("独听时载入原曲");
    if (/\/parts\/\d+\.wav$/.test(r.url())) downloads.push(r.url());
  });
  try {
    await page.addInitScript(() => {
      const start = AudioBufferSourceNode.prototype.start;
      const connect = AudioNode.prototype.connect;
      const active = new Set();
      const played = [];
      let meter;
      AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
        const item = {
          origin: when - offset,
          scheduled: performance.now() + 1000 * (when - this.context.currentTime),
        };
        active.add(item);
        played.push(item);
        this.addEventListener("ended", () => active.delete(item));
        return start.call(this, when, offset, duration);
      };
      AudioNode.prototype.connect = function (node, ...args) {
        if (!(node instanceof AudioDestinationNode)) return connect.call(this, node, ...args);
        meter = this.context.createAnalyser();
        meter.fftSize = 8192;
        const silent = this.context.createGain();
        silent.gain.value = 0;
        connect.call(this, meter);
        connect.call(meter, silent);
        connect.call(silent, node);
        return node;
      };
      document.addEventListener(
        "play",
        (e) => {
          if (e.target instanceof HTMLMediaElement) e.target.muted = true;
        },
        true
      );
      document.addEventListener("click", () => (window.clickMs ??= performance.now()), true);
      window.readVoices = () => {
        const samples = new Float32Array(meter?.fftSize || 0);
        meter?.getFloatTimeDomainData(samples);
        const origin = [...active][0]?.origin;
        return {
          n: active.size,
          starts: played.length,
          aligned: [...active].every((x) => Math.abs(x.origin - origin) < 0.0001),
          rms: Math.sqrt(samples.reduce((a, b) => a + b * b, 0) / (samples.length || 1)),
          original: [...document.querySelectorAll("audio")].some((a) => !a.paused),
          latency: Math.round(played[0]?.scheduled - window.clickMs),
        };
      };
    });
    await page.goto(url.href);
    const score = page.locator("phrase-score").first();
    const press = (name) => score.locator('[data-key="' + name + '"]').click();
    await score.locator('[data-key="1"]').waitFor({ timeout: 7000 });
    if (downloads.length) throw Error("点击前下载了分轨");
    const check = async (n) => {
      await page.waitForFunction((expected) => window.readVoices().n === expected, n);
      await page.waitForTimeout(180);
      const s = await page.evaluate(() => window.readVoices());
      if (s.original || !s.aligned || n !== s.n || (await score.locator(".part-row").count()) !== n)
        throw Error("听到的声部与谱面或时钟不符");
      checks.push(s);
      return s;
    };
    await press("0");
    await check(1);
    await press("multi");
    await press("1");
    const combined = await check(2);
    await press("0");
    const solo = await check(1);
    if (combined.starts !== 2 || solo.starts !== 2) throw Error("组合切换重启了原有声部");
    await press("0");
    await check(2);
    await score.locator(".play-score").click();
    await page.waitForFunction(() => window.readVoices().n === 0);
    if (downloads.length !== 2 || new Set(downloads).size !== 2)
      throw Error("同一声部发生重复下载");
    if (!checks.some((c) => c.rms > 0.0001)) throw Error("选段无音频输出");
    if (failures.length) throw Error(failures.join(" / "));
    return {
      method: await score.locator(".part-source").innerText(),
      downloads: downloads.length,
      checks,
    };
  } finally {
    await page.close();
  }
}
