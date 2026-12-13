// 与 browser.js 使用相同的本机入口。每次回到总览，强制回收后再比较仍被引用的对象。
async (anchor) => {
  const source = new URL(anchor.url());
  const target = source.hash.startsWith("#/projects/")
    ? new URL(source.hash.slice(1), source.origin)
    : source;
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(source.hostname) ||
    !/^\/projects\/[^/]+$/.test(target.pathname) ||
    target.origin !== source.origin
  )
    throw Error("请从本机项目地址启动");
  const page = await anchor
    .context()
    .browser()
    .newPage({ viewport: { width: 1440, height: 960 } });
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const snapshots = [];
    let errors = 0;
    page.on("pageerror", () => errors++);
    page.on("request", (req) => {
      if (req.method() !== "GET" || new URL(req.url()).origin !== source.origin) errors++;
    });
    await page.goto(source.origin + target.pathname + "?view=overview");
    const wait = async (view) => {
      const selectors = {
        overview: '.candidate-table canvas[aria-label*="解码"]',
        plan: ".reference-summary .tone",
        named: ".named-phrase summary",
        astra: ".ear-page",
      };
      await page.waitForFunction(
        ([view, s]) =>
          new URL(location.href).searchParams.get("view") === view &&
          document.querySelector(s) !== null,
        [view, selectors[view]],
        { timeout: 8000 }
      );
      await frame();
    };
    const frame = () =>
      page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
    async function sample(cycles) {
      await page.waitForLoadState("networkidle");
      await cdp.send("HeapProfiler.collectGarbage");
      await frame();
      await cdp.send("HeapProfiler.collectGarbage");
      const m = Object.fromEntries(
        (await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value])
      );
      snapshots.push({
        cycles,
        heapKiB: Math.round(m.JSHeapUsedSize / 1024),
        nodes: m.Nodes,
        listeners: m.JSEventListeners,
        documents: m.Documents,
        live: await page.evaluate(() => document.querySelectorAll("*").length),
      });
    }
    await wait("overview");
    await sample(0);
    for (let i = 1; i <= 16; i++) {
      for (const v of ["named", "plan", "astra", "overview"]) {
        await page.evaluate(
          (v) => document.querySelector('.nav-list a[href$="?view=' + v + '"]').click(),
          v
        );
        await wait(v);
      }
      if ([1, 4, 8, 12, 16].includes(i)) await sample(i);
    }
    // 隔离标签中控制读取完成顺序，避免靠固定延时猜测网络竞态。
    const navigation = await page.evaluate(async () => {
      const original = window.fetch;
      const click = (view) =>
        document.querySelector('.nav-list a[href$="?view=' + view + '"]').click();
      const verify = (view) => {
        if (
          new URL(location.href).searchParams.get("view") !== view ||
          !document.querySelector('.nav-list [aria-current][href$="?view=' + view + '"]') ||
          document.getElementById("app").getAttribute("aria-busy") !== "false"
        )
          throw Error("过期响应改变了导航或留下忙碌状态");
      };
      let pending;
      window.fetch = (url, options) => {
        if (!String(url).endsWith("/workspace-context?compact=true")) return original(url, options);
        return new Promise((resolve) => {
          pending = { resolve, signal: options.signal };
        });
      };
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const late = async (view) => {
        if (!pending?.signal?.aborted) throw Error("未取消已过时的页面请求");
        pending.resolve(Response.json({}));
        await frame();
        verify(view);
        pending = null;
      };
      try {
        click("astra");
        click("named");
        await late("named");
        click("astra");
        const back = new Promise((resolve) =>
          window.addEventListener("popstate", resolve, { once: true })
        );
        history.back();
        await back;
        await late("overview");
        click("astra");
        pending.resolve(new Response(null, { status: 503 }));
        await frame();
        verify("overview");
        if (!document.querySelector('#toast-region [role="alert"]')) throw Error("读失败缺少提示");
        return ["快速切换", "浏览器后退", "读取失败保持原页"];
      } finally {
        window.fetch = original;
      }
    });
    if (errors) throw Error("出现页面错误、外联或写请求");
    // 跳过首次编译和缓存填充。不同浏览器中堆大小和回收时机不同，另行报告。
    const [start, end] = [snapshots[2], snapshots.at(-1)];
    if (
      end.nodes - end.live > start.nodes - start.live + 100 ||
      end.listeners > start.listeners + 10 ||
      end.documents > start.documents + 1
    )
      throw Error("切换视图后残留节点或监听器增长，请检查 " + JSON.stringify(snapshots));
    return { changes: 64, snapshots, navigation };
  } finally {
    await page.close();
  }
}
