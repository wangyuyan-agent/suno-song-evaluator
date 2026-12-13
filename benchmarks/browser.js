// 在单独的 Chrome 会话运行。每个页面使用新的无痕上下文，不清空其他标签页的缓存。
// 起点为本机 /projects/<id> 或 /#/projects/<id>，后者不会预热项目的音频。
async (anchor) => {
  const input = await anchor.evaluate(() => {
    const target = location.hash.startsWith("#/projects/")
      ? new URL(location.hash.slice(1), location.origin)
      : location;
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) ||
      !/^\/projects\/[^/]+$/.test(target.pathname)
    )
      return null;
    return {
      home: location.origin + "/",
      project: target.origin + target.pathname,
      job: new URLSearchParams(target.search).get("job"),
      latency: new URLSearchParams(target.search).get("latency") === "80" ? 80 : 0,
    };
  });
  if (!input) throw Error("请从本机项目地址启动");
  const { home, project } = input;
  const response = await anchor.request.get(project + "/workspace-context?compact=true");
  if (!response.ok()) throw Error("项目不可读");
  const context = await response.json();
  if (!context.candidates?.length) throw Error("此项目没有可比较的本机录音");
  const projectUrl = project + "?view=";
  const pages = [
    [home, ".overture", "home"],
    [projectUrl + "overview", ".candidate-table canvas", "overview"],
    [projectUrl + "named", ".named-phrase summary", "named"],
  ];
  if (context.references?.length)
    pages.push([projectUrl + "plan", ".reference-summary .tone", "plan"]);
  const job = context.astra?.jobs?.find(
    (j) => j.mode === "review" && j.state === "succeeded" && (!input.job || j.id === input.job)
  );
  if (input.job && !job) throw Error("请使用本项目已完成的整组听评");
  if (job)
    pages.push([projectUrl + "astra&job=" + encodeURIComponent(job.id), ".ear-hero .tone", "ear"]);
  const blind = context.latest_listening?.review_url;
  if (/^\/listening\/[a-zA-Z0-9_-]+$/.test(blind || ""))
    pages.push([home + blind.slice(1), ".blind-player", "blind"]);
  const samples = [];
  const browser = anchor.context().browser();
  for (const [dest, ready, label] of pages) {
    const isolated = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    try {
      const page = await isolated.newPage();
      const client = await isolated.newCDPSession(page);
      await client.send("Performance.enable");
      await client.send("Network.enable");
      if (input.latency)
        await client.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: input.latency,
          uploadThroughput: -1,
          downloadThroughput: -1,
        });
      const entries = new Map();
      let errors = 0;
      page.on("pageerror", () => errors++);
      client.on("Network.requestWillBeSent", (e) => {
        if (e.request.url.startsWith(home)) {
          entries.set(e.requestId, { url: e.request.url, bytes: 0 });
          if (e.request.method !== "GET") errors++;
        }
      });
      client.on("Network.responseReceived", (e) => {
        if (e.response.status >= 400) errors++;
      });
      client.on("Network.loadingFinished", (e) => {
        const t = entries.get(e.requestId);
        if (t) t.bytes = e.encodedDataLength;
      });
      const metric = async () =>
        Object.fromEntries(
          (await client.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value])
        );
      for (let i = 0; i < 4; i++) {
        await page.goto("about:blank");
        entries.clear();
        const before = await metric();
        await page.goto(dest);
        await page.locator(ready).first().waitFor({ timeout: 12000 });
        if (label === "overview") {
          const waves = page.locator(ready);
          for (const canvas of await waves.all()) await canvas.scrollIntoViewIfNeeded();
          await page.waitForFunction(
            () =>
              [...document.querySelectorAll(".candidate-table canvas")].every((c) =>
                c.getAttribute("aria-label")?.includes("解码")
              ),
            null,
            { timeout: 15000 }
          );
        }
        if (label === "blind")
          await page.locator("canvas.waveform[aria-label]").nth(1).waitFor({ timeout: 9000 });
        const readyTime = await page.evaluate(() => performance.now());
        await page.waitForLoadState("networkidle", { timeout: 12000 });
        const after = await metric();
        const requests = [...entries.values()];
        const sum = (fn) => requests.filter(fn).reduce((n, x) => n + x.bytes, 0);
        const audio = requests.filter(
          (x) =>
            /\/audio(?:\?|$)|\/listening-media\/|\/parts\/(?:\d+\.wav|buffer)|\/local-parts(?:\/|$)/.test(
              x.url
            ) && !x.url.endsWith("/waveform")
        );
        if (errors) throw Error(label + " 加载有错误或发生了写请求");
        if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1))
          throw Error(label + " 出现横向溢出");
        samples.push({
          label,
          repeat: i,
          ms: +readyTime.toFixed(2),
          bytes: sum(() => true),
          media: sum((x) => audio.includes(x)),
          audio_requests: audio.length,
          requests: requests.length,
          cpu: +((after.TaskDuration - before.TaskDuration) * 1e3).toFixed(2),
          heap: +(after.JSHeapUsedSize / 1048576).toFixed(2),
          nodes: after.Nodes,
        });
      }
    } finally {
      await isolated.close();
    }
  }
  return { latency: input.latency, samples };
}
