// 在已授权、启用远程试听的项目页运行。只读、静音，不提交盲听判断。
async (anchor) => {
  const here = new URL(anchor.url());
  const target = here.hash.startsWith("#/projects/") ? new URL(here.hash.slice(1), here.origin) : here;
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(here.hostname);
  if ((!local && here.protocol !== "https:") || !/^\/projects\/[^/]+$/.test(target.pathname))
    throw Error("请从项目页启动");
  const root = here.origin + target.pathname;
  const ctx = await (await anchor.request.get(root + "/workspace-context?compact=true")).json();
  const pages = [[root, ".record-row .record-play"]];
  for (const [mode, selector] of [["parts", ".part-choice[data-index]"], ["review", "#ear-lead .play-score"]]) {
    const job = ctx.astra?.jobs.find((row) => row.mode === mode && row.state === "succeeded");
    if (job) pages.push([root + "?view=astra&job=" + encodeURIComponent(job.id), selector]);
  }
  const blind = ctx.latest_listening?.review_url;
  if (blind) pages.push([here.origin + blind, ".blind-player .blind-button.primary"]);
  const results = [];
  for (const profile of ["saveData", "2g", "hidden"]) {
    const session = await anchor.context().browser().newContext({ viewport: { width: 390, height: 844 } });
    try {
      const page = await session.newPage();
      const errors = [], files = [];
      await session.route("**/*", (route) => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== here.origin || !["GET", "HEAD"].includes(req.method())) {
          errors.push("意外的写入或跨域请求");
          return route.abort();
        }
        if (/\/(?:audio|buffer)$|\.wav$|^\/listening-media\/[^/]+\/[^/]+$/.test(url.pathname))
          files.push(url.pathname);
        return route.continue();
      });
      page.on("pageerror", (e) => errors.push(e.name));
      await page.addInitScript((kind) => {
        if (kind === "hidden") Object.defineProperty(document, "hidden", { get: () => true });
        else Object.defineProperty(navigator, "connection", {
          get: () => ({ effectiveType: kind === "2g" ? "2g" : "4g", saveData: kind === "saveData" }),
        });
        document.addEventListener("play", (e) => { e.target.muted = true; }, true);
      }, profile);
      for (const [url, selector] of pages) {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.locator(selector).first().hover();
        await page.waitForTimeout(selector.startsWith(".part-choice") ? 1600 : 900);
        if (!(await page.evaluate(() => window.AudioPrep.block > 0 && !window.AudioPrep.enabled())))
          throw Error("请启用受测服务的远程试听模式");
        if (files.length || errors.length)
          throw Error(profile + " / " + selector + " 出现预读或脚本错误");
      }
      if (profile !== "hidden") {
        if (!blind) await page.goto(root, { waitUntil: "domcontentloaded" });
        const play = page.locator((blind ? pages.at(-1) : pages[0])[1]).first();
        await play.click();
        await page.waitForFunction(() => Array.from(document.querySelectorAll("audio")).some(
          (a) => !a.paused && a.currentTime > 0.05
        ));
        if (!files.length || errors.length) throw Error("无法手动播放");
        if (blind) {
          const next = page.getByRole("button", { name: /下一组/ }).first();
          if (await next.count() && await next.isEnabled()) {
            const previous = await page.locator(".blind-player audio").first().evaluate((a) => a.currentSrc);
            await next.click();
            await page.waitForTimeout(480);
            const samples = page.locator(".blind-player audio");
            if (await samples.evaluateAll((list) => list.some((a) => !a.paused || a.readyState)))
              throw Error("换组后仍在加载样本");
            await page.locator(".blind-seek").first().evaluate((input) => {
              input.value = Math.min(1, Number(input.max) / 3);
              input.dispatchEvent(new Event("input", { bubbles: true }));
            });
            await play.click();
            await page.waitForFunction((old) => {
              const a = document.querySelector(".blind-player audio");
              return !a.paused && a.currentSrc && a.currentSrc !== old && a.currentTime > 0.2;
            }, previous);
          }
        }
      }
      if (errors.length) throw Error(errors.join(", "));
      results.push({ profile, pages: pages.length, prefetches: 0, played: profile !== "hidden" });
    } finally {
      await session.close();
    }
  }
  return results;
}
