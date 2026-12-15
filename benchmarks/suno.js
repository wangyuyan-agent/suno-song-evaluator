// 只访问授权项目及本机预览接口。写入、计费任务和跨域请求一律阻止。
async (anchor) => {
  const url = new URL(anchor.url());
  if (!/^\/projects\/[^/]+$/.test(url.pathname) ||
      (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)))
    throw Error("请从项目页启动");
  const project = url.origin + url.pathname;
  const { astra } = await (await anchor.request.get(project + "/workspace-context?compact=true")).json();
  const models = ["v6.1", "v6", "v6.1-wild"];
  const check = (condition, msg) => { if (!condition) throw Error(msg); };
  const stored = astra.jobs.filter((j) => j.state === "succeeded" && j.plan_version);
  const source = (j) => j.mode === "review" ? j.id : j.review_id;
  const modelOf = (j) => j.plan_version === 1 ? "v6-mini" : j.suno_model;
  const history = new Map();
  for (const row of stored) {
    if (!history.has(source(row))) history.set(source(row), new Set());
    history.get(source(row)).add(modelOf(row));
  }
  const [review, available] = [...history].sort((a, b) => b[1].size - a[1].size)[0] || [];
  check(review, "需至少一轮带作曲方案的听评");
  const reports = [];
  for (const width of [1440, 390]) {
    const context = await anchor.context().browser().newContext({
      viewport: { width, height: width === 390 ? 844 : 970 },
    });
    try {
      const page = await context.newPage(), errors = [], quotes = [];
      page.setDefaultTimeout(18000);
      page.on("pageerror", (e) => errors.push(e.message));
      await context.route("**/*", (route) => {
        const req = route.request();
        if (req.url() === project + "/astra/preview" && req.method() === "POST") {
          quotes.push(req.postDataJSON());
          return route.continue();
        }
        if (new URL(req.url()).origin === url.origin && ["GET", "HEAD"].includes(req.method()))
          return route.continue();
        errors.push("出现写入或跨域请求");
        return route.abort();
      });
      const option = (model) => page.locator('.model-option[data-model="' + model + '"]');
      const picker = page.locator(".model-picker");
      const screen = async () => check(await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth + 1), "页面横向溢出");
      async function preview(button, model, mode) {
        const response = page.waitForResponse((r) => r.url() === project + "/astra/preview");
        await button.click();
        const body = await (await response).json();
        const modal = page.getByRole("dialog");
        await modal.waitFor();
        const request = quotes.at(-1);
        check(request.mode === mode && request.suno_model === model && body.suno_model === model &&
          body.production_calls > 0, "模型未传入预览");
        check((await modal.innerText()).includes("Suno " + model + " 作曲方案"), "费用弹窗缺目标");
        check(await modal.getByRole("button", { name: "确认并发送" }).isDisabled(), "未确认即允许发送");
        if (mode === "production")
          check(request.review_id === review && !body.audio_seconds && !body.audio_usd &&
            body.calls === body.production_calls, "补做方案改变了听评或包含音频");
        await modal.getByRole("button", { name: "取消" }).click();
        return body.fingerprint;
      }
      await page.goto(project + "?view=astra&job=" + encodeURIComponent(review) + "#ear-production");
      await picker.waitFor();
      let track;
      for (const id of available) {
        await option(id).click();
        const sheet = page.locator('.score-sheet[data-model="' + id + '"]');
        await sheet.waitFor();
        check(await option(id).locator(".model-saved").isVisible(), "历史方案标记缺失");
        if (track) check(await sheet.locator('.score-tabs [aria-pressed="true"]').getAttribute("data-track") === track,
          "切换模型改变了候选");
        await sheet.locator(".score-tabs button").last().click();
        track = await sheet.locator('.score-tabs [aria-pressed="true"]').getAttribute("data-track");
        await screen();
      }
      check(!quotes.length, "查看已生成的方案触发了预览");
      for (const id of models.filter((m) => !available.has(m))) {
        await option(id).click();
        check(!await page.locator(".score-sheet").count(), "空方案残留其他模型内容");
        await preview(page.locator(".plan-stage").getByRole("button", { name: /预览/ }), id, "production");
      }
      await page.getByRole("button", { name: "新一轮听评", exact: true }).click();
      check(await picker.getAttribute("data-model") === "v6.1", "新方案未选标准 v6.1");
      const enabled = page.locator(".sheet-opt-in input");
      await enabled.uncheck();
      check(!await picker.isVisible(), "关闭制作方案后仍显示模型");
      await enabled.check();
      const fingerprints = new Set();
      for (const model of models) {
        await option(model).click();
        await screen();
        fingerprints.add(await preview(page.getByRole("button", { name: "预览用量与发送内容" }), model, "review"));
      }
      check(fingerprints.size === 3 && !errors.length, "跨模型确认未隔离或页面报错 " + errors.join(", "));
      reports.push({ width, saved: [...available], models: fingerprints.size, previews: quotes.length, submitted: 0 });
    } finally {
      await context.close();
    }
  }
  return reports;
}
