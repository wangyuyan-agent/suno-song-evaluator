// 在本机项目页的独立标签中模拟 30 分钟六声部。只测翻页和 SVG 构建，不计文件解析与屏幕刷新。
async (anchor) => {
  const source = new URL(anchor.url());
  if (!["localhost", "127.0.0.1", "[::1]"].includes(source.hostname))
    throw Error("请先打开本机项目页");
  const page = await anchor.context().newPage();
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(source.origin + "/");
    await page.addScriptTag({ url: source.origin + "/ui/parts.js" });
    await page.waitForFunction(
      () => !!(window.Notation?.listen && window.createPartControls),
      null,
      { timeout: 3500 }
    );
    return await page.evaluate(async () => {
      const parts = ["长笛", "钢琴", "小提琴", "吉他", "贝斯", "鼓"].map((name, i) => ({
        name,
        percussion: i === 5,
        confidence: "high",
        notes: Array.from({ length: 9000 }, (_, j) => ({
          midi: [72, 60, 65, 53, 36, 40][i] + ((j * 7 + i) % 12),
          start_s: j / 5,
          end_s: Math.min(1800, j / 5 + (j % 43 === 2 ? 1.86 : 0.17)),
        })),
      }));
      const block = window.Notation.listen({
        audio: new Audio(),
        span: { start_s: 0, end_s: 1800 },
        openParts: true,
        readParts: async () => ({ parts }),
        active: () => null,
        play: () => {},
      });
      document.body.replaceChildren(block);
      for (let i = 0; i < 90 && block.querySelectorAll(".part-row").length !== 6; i++)
        await new Promise((r) => requestAnimationFrame(r));
      if (block.querySelectorAll(".part-row").length !== 6) throw Error("分谱未就绪");
      const slot = block.querySelector(".phrase-staff");
      const next = block.querySelector('[aria-label="下一行谱"]');
      const times = [];
      const keys = [];
      const jump = (key) => slot.dispatchEvent(new KeyboardEvent("keydown", { key }));
      for (let i = 0; i < 4; i++) {
        jump("Home");
        const start = performance.now();
        for (let j = 0; j < 12; j++) next.click();
        jump("End");
        for (let j = 0; j < 4; j++) block.querySelector('[aria-label="上一行谱"]').click();
        times.push(+(performance.now() - start).toFixed(2));
        if (!slot.querySelector(".tone") || Number(slot.getAttribute("aria-valuenow")) < 1600)
          throw Error("未正确翻页");
        const visible = Array.from(slot.querySelectorAll(".tone"), (x) => [
          x.dataset.midi,
          x.dataset.time,
        ]);
        keys.push(JSON.stringify(visible));
      }
      if (new Set(keys).size !== 1) throw Error("翻页的音符不稳定");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keys[0]));
      // 用乱序、有跨行延音和二度和弦的短谱验证索引、逆向定位和亮键。
      const audio = new Audio();
      const span = { start_s: 0, end_s: 42 };
      let t = 0;
      Object.defineProperty(audio, "currentTime", { get: () => t });
      const move = (value) => {
        t = value;
        audio.dispatchEvent(new Event("timeupdate"));
      };
      const chord = window.Notation.listen({
        span,
        audio,
        openParts: true,
        active: () => span,
        readParts: async () => ({
          parts: [
            {
              name: "钢琴",
              notes: [
                { midi: 72, start_s: 27.11, end_s: 27.61 },
                { midi: 58, start_s: 2, end_s: 32 },
                { midi: 60, start_s: 27, end_s: 27.5 },
                { midi: 62, start_s: 27, end_s: 27.5 },
                { midi: 71, start_s: 3, end_s: 4 },
              ],
            },
          ],
        }),
        play: (_, value) => move(value),
      });
      document.body.replaceChildren(chord);
      for (let i = 0; i < 90 && !chord.querySelector(".part-row"); i++)
        await new Promise((r) => requestAnimationFrame(r));
      const check = (time, expected) => {
        move(time);
        const lit = Array.from(chord.querySelectorAll(".tone.sounding"), (n) => +n.dataset.midi)
          .sort()
          .join();
        if (
          lit !== expected ||
          chord.querySelectorAll(".phrase-keys .lit").length !== (lit ? lit.split(",").length : 0)
        )
          throw Error("音符或亮键不同 " + time + " " + lit);
      };
      check(27, "58,60,62");
      const tones = [...chord.querySelectorAll('.tone[data-time="27"]')];
      const separated = tones[0].transform.baseVal.getItem(0).matrix.e !==
        tones[1].transform.baseVal.getItem(0).matrix.e;
      check(27.11, "58,60,62,72");
      const svg = chord.querySelector(".music-staff");
      const x = chord.querySelector('.tone[data-midi="72"]').getScreenCTM().e;
      svg.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x }));
      if (Math.abs(t - 27.11) > 0.02) throw Error("谱面坐标反算有偏差");
      check(27.5, "58,72");
      check(32, "");
      check(3, "58,71");
      return {
        notes: 54000,
        turns: 17,
        separated,
        ms: times,
        median_ms: [...times.slice(1)].sort((a, b) => a - b)[1],
        output_digest: Array.from(new Uint8Array(digest), (x) =>
          x.toString(16).padStart(2, "0")
        ).join(""),
      };
    });
  } finally {
    await page.close();
  }
}
