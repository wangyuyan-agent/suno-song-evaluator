// 使用独立静音标签页，仅在本机已完成分析的项目中执行。写请求仅可用于本机临时分离。
async (anchor) => {
  const here = new URL(anchor.url());
  const root = here.pathname.match(/^\/projects\/[^/]+/)?.[0];
  if (!root || !["localhost", "127.0.0.1", "[::1]"].includes(here.hostname))
    throw Error("请打开本地项目页");
  const project = here.origin + root;
  const ctx = await (await anchor.request.get(project + "/workspace-context?compact=true")).json();
  const successes = ctx.astra.jobs.filter((row) => row.state === "succeeded");
  if (!ctx.candidates?.some((c) => c.measured_duration_s && c.audio_available))
    throw Error("需要至少一条可用录音");
  const page = await anchor.context().newPage();
  const results = [],
    errors = [],
    kinds = [],
    audio = [],
    issued = [];
  const check = (ok, why) => {
    if (!ok) throw Error(kind + " " + why);
  };
  let kind = "准备";
  page.setDefaultTimeout(12000);
  page.on("pageerror", (e) => errors.push([kind, e.message.slice(0, 120)]));
  await page.route("**/*", (route) => {
    const req = route.request(),
      url = req.url();
    if (url.startsWith(here.origin + "/") && req.method() === "GET") {
      if (/\/(?:audio|buffer)$|\.wav$/.test(new URL(url).pathname)) audio.push(url);
      return route.continue();
    }
    if (
      url.startsWith(project + "/artifacts/") &&
      url.endsWith("/local-parts") &&
      req.method() === "POST"
    ) {
      issued.push(req.postDataJSON());
      return route.continue();
    }
    errors.push([kind, "请求越界 " + req.method()]);
    return route.abort();
  });
  try {
    await page.addInitScript(() => {
      // 给实际解码后的 AudioBuffer 关联来源。仅检查音源，不替换样本或播放逻辑。
      const links = new WeakMap(),
        live = new Map();
      const arrayBuffer = Response.prototype.arrayBuffer,
        decode = BaseAudioContext.prototype.decodeAudioData;
      const start = AudioBufferSourceNode.prototype.start,
        connect = AudioNode.prototype.connect;
      let meter;
      Response.prototype.arrayBuffer = async function () {
        const bytes = await arrayBuffer.call(this);
        const url = new URL(this.url);
        links.set(bytes, {
          id: url.pathname,
          block: Number(url.searchParams.get("block") || 0) * (window.AudioPrep?.block || 0),
        });
        return bytes;
      };
      BaseAudioContext.prototype.decodeAudioData = async function (bytes, ...args) {
        const clip = await decode.call(this, bytes, ...args);
        links.set(clip, links.get(bytes));
        return clip;
      };
      // 多路流不经过 Response.arrayBuffer。按实际解码后的对象身份识别轨道，
      // 包括正在边收边播的块以及合并后的整轨，不从当前按钮反推结果。
      let renderer;
      Object.defineProperty(window, "PartRenderer", {
        configurable: true,
        set(Renderer) {
          const schedule = Renderer.prototype.schedule;
          Renderer.prototype.schedule = function (...args) {
            renderer = this;
            return schedule.apply(this, args);
          };
          Object.defineProperty(window, "PartRenderer", { value: Renderer, configurable: true });
        },
      });
      AudioBufferSourceNode.prototype.start = function (when, offset, ...more) {
        const score = renderer?.score;
        if (score) {
          for (let i = 0; i < score.count; i++) {
            const k = score.tracks[i] === this.buffer ? 0 : score.chunks[i]?.indexOf(this.buffer);
            if (k >= 0) links.set(this.buffer, {
              id: score.data.stemsUrl + i + ".wav", block: k * score.step,
            });
          }
        }
        const { id, block } = links.get(this.buffer) || { id: "?", block: 0 };
        live.set(this, { id, time: when - offset - block, when, until: when + (more[0] ?? Infinity) });
        this.addEventListener("ended", () => live.delete(this));
        return start.call(this, when, offset, ...more);
      };
      AudioNode.prototype.connect = function (dest, ...args) {
        if (!(dest instanceof AudioDestinationNode)) return connect.call(this, dest, ...args);
        meter = this.context.createAnalyser();
        meter.fftSize = 8192;
        const mute = this.context.createGain();
        mute.gain.value = 0;
        connect.call(this, meter);
        connect.call(meter, mute);
        connect.call(mute, dest);
        return dest;
      };
      document.addEventListener(
        "play",
        (e) => {
          if (e.target instanceof HTMLMediaElement) e.target.muted = true;
        },
        true
      );
      window.state = () => {
        const data = new Float32Array(meter?.fftSize || 0);
        meter?.getFloatTimeDomainData(data);
        // 已排到未来的块尚未出声。只统计当前时钟正在输出的源。
        const clock = meter?.context.currentTime ?? 0;
        const entries = [...live.values()].filter((e) => e.when <= clock && e.until > clock);
        return {
          urls: entries.map((e) => e.id),
          aligned: entries.every((e) => Math.abs(e.time - entries[0].time) < 0.0001),
          original: [...document.querySelectorAll("audio")].filter((a) => !a.paused).length,
          rms: Math.sqrt(data.reduce((n, s) => n + s * s, 0) / (data.length || 1)),
          extra: document.documentElement.scrollWidth > innerWidth + 1,
        };
      };
    });
    const visit = async (tag, path, selector) => {
      kind = tag;
      kinds.push(tag);
      const requests = audio.length, jobs = issued.length;
      await page.goto(path);
      await page.locator(selector).first().waitFor();
      const remote = await page.evaluate(() => window.AudioPrep?.block > 0);
      check(issued.length === jobs, "页面自动请求新分离");
      if (remote) {
        const state = await page.evaluate(() => window.state());
        check(!state.urls.length && !state.original, "预取时意外起播");
        check(new Set(audio.slice(requests)).size <= 4, "首屏预读过多录音");
      } else check(audio.length === requests, "本地页面自动读取音频");
      check(!(await page.evaluate(() => window.state().extra)), "页面超出视口");
    };
    const dialog = page.locator("dialog.separation");
    const score = dialog.locator("phrase-score");
    const mixKey = (s, key) => s.locator('[data-key="' + key + '"]');
    const close = async () => {
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.waitForFunction(
        () => !window.state().urls.length && !window.state().original,
        null,
        { timeout: 2200 }
      );
    };
    async function split(s) {
      const tab = s.locator(".part-tab").nth(1);
      if ((await tab.getAttribute("aria-pressed")) !== "true") await tab.click();
    }
    async function verify(s, initial = null, source = "", options = {}) {
      await mixKey(s, 0).waitFor({ timeout: 35000 });
      await s.scrollIntoViewIfNeeded();
      const names = await s
        .locator(".part-choice[data-index]")
        .evaluateAll((list) => list.map((el) => el.getAttribute("aria-label") || el.textContent));
      const now = { kind, names, counts: [], samples: [] };
      const test = async (indices) => {
        const expected = indices.map((i) => names[i]).sort();
        await page.waitForFunction((n) => window.state().urls.length === n, indices.length, {
          timeout: 30000,
        });
        await page.waitForTimeout(115);
        const state = await page.evaluate(() => window.state());
        const labels = (
          await s.locator(".part-row").evaluateAll((rows) => rows.map((row) => row.dataset.name))
        ).sort();
        const urls = state.urls;
        check(!state.extra, "横向滚动");
        check(!state.original && state.aligned, "原曲叠播或各轨不同步");
        check(
          JSON.stringify(labels) === JSON.stringify(expected),
          "谱面与所选声部不一致 " + labels + " / " + expected
        );
        check(
          urls.length === indices.length &&
            indices.every((i) =>
              urls.some((u) => u.includes(source) && u.endsWith("/" + i + ".wav"))
            ),
          "期望轨道 " + indices + "，播放中的音源 " + (urls.map((u) => u.slice(-6)).join() || "无")
        );
        now.counts.push(state.urls.length);
        now.samples.push(+state.rms.toFixed(6));
      };
      const i = initial ?? 0;
      if (initial === null) await mixKey(s, i).click();
      await test([i]);
      if (names.length > 1) {
        // 独听可能跳到末尾才出现的弱起音。验证完该声部后退回选段开头，
        // 给切换组合留足播放时间，避免把自然结束误判为丢轨。
        const staff = s.locator(".phrase-staff");
        const left = await staff.evaluate(
          (n) => Number(n.getAttribute("aria-valuemax")) - Number(n.getAttribute("aria-valuenow"))
        );
        if (left < 2) {
          await staff.press("Home");
          now.rewound = true;
        }
        await mixKey(s, "multi").click();
        const j = i === 0 ? 1 : 0;
        await mixKey(s, j).click();
        await test([i, j]);
        if (options.all) {
          if (names.length > 2) {
            for (let k = 0; k < names.length; k++)
              if (k !== i && k !== j) await mixKey(s, k).click();
            await test(names.map((_, a) => a));
          }
          if (await mixKey(s, "backing").count()) {
            await mixKey(s, "backing").click();
            await test(names.map((_, a) => a).filter((k) => !/唱|人声/.test(names[k])));
          }
        }
      }
      if (!now.samples.some((n) => n > 0.00001)) {
        await page.waitForFunction(() => window.state().rms > 0.00001, null, { timeout: 3200 });
        now.samples.push(+(await page.evaluate(() => window.state().rms)).toFixed(6));
      }
      if (options.original) {
        await mixKey(s, "original").click();
        await page.waitForFunction(
          () => window.state().original === 1 && !window.state().urls.length
        );
        await s.locator(".play-score").click();
      } else await s.locator(".play-score").click();
      await page.waitForFunction(
        () => !window.state().original && !window.state().urls.length,
        null,
        { timeout: 3000 }
      );
      results.push(now);
    }
    const local = async (s, url) => {
      await split(s);
      const run = s.locator(".part-notice .primary");
      await run.waitFor();
      await run.click();
      await verify(score, null, url.replace(/\/audio$/, "") + "/local-parts/", {
        all: true,
        original: true,
      });
      await close();
    };
    const jobUrl = (j) => project + "?view=astra&job=" + encodeURIComponent(j.id);
    const saved = successes.filter((j) => j.mode === "parts" && j.instruments?.length);
    check(await anchor.locator('meta[name="local-parts"]').count(), "未启用本机分离引擎");
    check(saved.length > 0, "需要至少一条有声部的已存分谱");
    // 逐版比对乐器名称和发声的 WAV 路径。全曲分离从手动选中的位置开始。
    const itemScore = page.locator(".audition phrase-score");
    for (const view of ["overview", "named"]) {
      await visit(
        view,
        project + "?view=" + view,
        view === "overview" ? ".record-title" : "details.named-phrase"
      );
      for (const [index, candidate] of ctx.candidates.entries()) {
        const clips = saved
          .filter(
            (j) =>
              j.excerpt?.artifact_id === candidate.artifact_id &&
              j.excerpt.end_s <= candidate.measured_duration_s + 0.0001
          )
          .sort((a, b) => a.excerpt.start_s - b.excerpt.start_s);
        if (!candidate.measured_duration_s || !candidate.audio_url) continue;
        kind = view + "-" + index;
        const card = page.locator("section[data-artifact-id]").nth(index);
        if (view === "overview") await page.locator(".record-title").nth(index).click();
        else await card.locator("details.named-phrase > summary").click();
        const s = view === "overview" ? itemScore : card.locator("phrase-score");
        await split(s);
        const rows = s.locator(".saved-part");
        check((await rows.count()) === clips.length, "已存乐句数量或录音归属不符");
        for (const [pos, clip] of clips.entries()) {
          const chips = rows.nth(pos).locator(".part-choice");
          check(
            JSON.stringify(await chips.allTextContents()) === JSON.stringify(clip.instruments),
            "声部名不一致"
          );
          const voice = view === "overview" ? 0 : clip.instruments.length - 1;
          await chips.nth(voice).click();
          await verify(score, voice, "/jobs/" + clip.id + "/parts/", {
            original: index === 0,
            all: view === "overview",
          });
          if (view === "overview" && index === 0 && pos === 0) {
            // 同一乐句的音符归属与模型分组未必相同，切换时不可按索引误播。
            const change = dialog.locator(".separation-head .regroup");
            await change.click();
            await verify(score, null, "/local-parts/", { all: true });
            const sent = issued.at(-1);
            check(
              sent.start_s === clip.excerpt.start_s && sent.end_s === clip.excerpt.end_s,
              "更换分组方式时乐句错位"
            );
            await change.click();
            await mixKey(score, 0).waitFor();
            check(!(await page.evaluate(() => window.state().urls.length)), "切换后意外起播");
            await verify(score, null, "/jobs/" + clip.id + "/parts/");
          }
          await close();
          check(
            await page.evaluate(() => document.activeElement.classList.contains("part-choice")),
            "返回焦点丢失"
          );
        }
        if (view === "overview" || index === 0) {
          // 未播放过的录音仍是 preload=none，直接定位也必须取对时间段。
          const start =
            candidate.measured_duration_s > 50 ? Math.floor(candidate.measured_duration_s / 3) : 0;
          const scroller = (
            view === "overview" ? page.locator(".record-strip").nth(index) : card
          ).locator('input[aria-label^="定位 "]');
          await scroller.evaluate((n, t) => {
            n.value = String(t);
            n.dispatchEvent(new Event("input", { bubbles: true }));
          }, start);
          await local(s, candidate.audio_url);
          const sent = issued.at(-1);
          check(
            Math.abs(sent.start_s - start) < 0.002 &&
              sent.end_s <= candidate.measured_duration_s + 0.002,
            "拖动后分离的不是当前位置"
          );
        }
      }
    }
    if (ctx.references.length) {
      await visit("plan", project + "?view=plan", ".reference-summary phrase-score");
      for (const [i, r] of ctx.references.entries()) {
        await local(
          page.locator(".reference-summary phrase-score").nth(i),
          root + "/artifacts/" + encodeURIComponent(r.source_artifact_id) + "/audio"
        );
      }
    }
    for (const row of saved) {
      await visit("parts", jobUrl(row), "phrase-score .part-choice[data-index]");
      await verify(page.locator("phrase-score").first(), null, "/jobs/" + row.id + "/parts/", {
        all: true,
      });
      await page.locator("phrase-score .regroup").click();
      await verify(score, null, "/local-parts/", { all: true });
      await close();
    }
    for (const mode of ["ask", "duel"]) {
      for (const job of successes.filter((j) => j.mode === mode)) {
        await visit(mode, jobUrl(job), ".ear-content .part-open");
        const current = await (await anchor.request.get(project + "/astra/jobs/" + job.id)).json();
        const clips = current.result.excerpts;
        const cues = page.locator(".ear-content .part-open");
        check((await cues.count()) === clips.length, "回听片段缺少分谱入口");
        for (const [i, clip] of clips.entries()) {
          await cues.nth(i).click();
          await score.waitFor({ timeout: 35000 });
          check(
            await score.evaluate((s, id) => s.settings.span.artifact_id === id, clip.artifact_id),
            "误用另一版录音"
          );
          await verify(score, null, "/", { all: true });
          await close();
        }
      }
    }
    // 在听评中检查已存乐句与按需本机分离两条路径，离开时不提交草稿。
    const review = successes.find((j) => j.mode === "review");
    if (!review) throw Error("需要已完成的整组听评");
    {
      await visit("听评室", jobUrl(review), "#ear-lead phrase-score");
      const hereScore = page.locator("#ear-lead phrase-score");
      const testInline = async (s) => {
        await split(s);
        await s.locator(".part-choices:visible, .part-notice .primary").first().waitFor();
        if (await s.locator(".part-choices:visible").count()) await verify(s, null, "/parts/");
        else {
          await s.locator(".part-notice .primary").click();
          await verify(score, null, "/local-parts/");
          await close();
        }
      };
      await testInline(hereScore);
      // 同一播放栏会在首选全曲和不同乐句间复用，分谱须跟随最新音源及进度。
      kind = "底部播放栏";
      const dock = page.locator(".ear-dock");
      const player = dock.locator("audio");
      await page.getByRole("button", { name: "播放首选全曲" }).click();
      await page.waitForFunction(() => document.querySelector(".ear-dock audio").currentTime > 0.04);
      const track = await player.evaluate((a) => {
        a.pause();
        const offset = a.duration > 100 ? 80 : a.duration > 30 ? Math.floor(a.duration / 3) : 0;
        a.currentTime = offset;
        return { offset, path: new URL(a.src).pathname };
      });
      await dock.locator(".part-open").click();
      await verify(score, null, track.path.replace(/\/audio$/, "") + "/local-parts/");
      check(Math.abs(issued.at(-1).start_s - track.offset) < 0.002, "全曲分轨位置错误");
      await close();
      check(
        await player.evaluate((a, t) => a.paused && Math.abs(a.currentTime - t) < 0.01, track.offset),
        "关闭分谱后原曲跳位或意外播放"
      );
      await dock.getByText("关闭", { exact: true }).click();
      const popup = async (tag, button) => {
        kind = tag;
        await button.click();
        await verify(score, null, "/");
        await close();
      };
      const first = page
        .locator("#ear-choices .ear-choice")
        .filter({ has: page.locator(".part-open") })
        .first();
      await popup("整组取舍", first.locator(".part-open"));
      await first.getByText("加入复听", { exact: true }).click();
      await popup("复听区", page.locator("#ear-compare .ear-pick .part-open").first());
      await popup("对照片段", page.locator("#ear-alignment .part-open").first());
      if (await page.locator(".ear-edit .part-open").count())
        await popup("修改与保留", page.locator(".ear-edit .part-open").first());
      const readings = page.locator(".ear-detail-list details");
      for (const group of await readings.all()) {
        await group.locator("summary").first().click();
        await group.locator(".ear-pass").first().waitFor();
        const count = await group.locator(".ear-moment").count();
        check(
          (await group.locator(".ear-moment .part-open").count()) === count,
          "逐版细听存在缺口"
        );
        if (count) await popup("逐版细听", group.locator(".ear-moment .part-open").first());
      }
      for (const tab of await page.locator(".score-tabs button").all()) {
        kind = "内嵌作曲方案";
        await tab.click();
        await testInline(page.locator(".score-body phrase-score").first());
      }
      await page.locator(".ear-toolbar").getByRole("button", { name: "新一轮听评" }).click();
      const tracks = page.locator(".ear-track-row");
      check((await tracks.count()) === ctx.candidates.length, "候选数不一致");
      for (const i of ctx.candidates.keys()) {
        const row = tracks.nth(i);
        const checkbox = row.locator('input[type="checkbox"]');
        if (await checkbox.isDisabled()) continue;
        const before = await checkbox.isChecked();
        await popup("新一轮听评的候选 " + (i + 1), row.locator(".part-open"));
        check(before === (await checkbox.isChecked()), "试听改变了勾选");
      }
      const sel = page
        .locator("select")
        .filter({ has: page.locator("option", { hasText: "不带参考片段" }) })
        .first();
      await sel.selectOption({ index: 1 });
      await popup("新一轮听评的参考", page.locator(".ear-clip .part-open").first());
      for (const job of successes.filter((j) => j.mode === "production")) {
        await visit("历史作曲方案", jobUrl(job), ".score-body phrase-score");
        for (const tab of await page.locator(".score-tabs button").all()) {
          await tab.click();
          await testInline(page.locator(".score-body phrase-score").first());
        }
      }
    }
    check(!errors.length, "脚本错误或请求越界");
    return { pages: kinds, successful: results.length, requests: issued.length, results, errors };
  } catch (e) {
    const failure = await page
      .locator(".part-feedback.error, .separation-status, #toast-region")
      .allTextContents()
      .catch(() => []);
    throw Error(
      JSON.stringify({
        kind,
        passed: results.length,
        errors,
        reason: e.message.slice(0, 400),
        failure: failure.join(" ").slice(0, 180),
      })
    );
  } finally {
    await page.close();
  }
}
