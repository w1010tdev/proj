// AMLL（Apple Music-like Lyrics）v0.7.2 歌词与流动背景封装。
// 仅在大屏切到 AMLL 播放器时才动态加载本地打包的 core，经典模式零开销。
import { isTimed } from "./lyrics.js";

const BUNDLE = "/static/vendor/amll/amll-core.bundle.mjs";
const TTML_BUNDLE = "/static/vendor/amll/amll-ttml.bundle.mjs";
const DEFAULT_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const DEFAULT_CONFIG = {
  fontFamily: DEFAULT_FONT,
  fontSize: 48,
  fontWeight: 600,
  width: 720,
  alignPos: 50,
  infoFontFamily: DEFAULT_FONT,
  infoFontSize: 40,
  infoFontWeight: 700,
  renderScale: 50,      // AMLL 流动背景渲染精度（%，相对 devicePixelRatio）
  fps: 30,              // AMLL 流动背景最大帧率
  blurIntensity: 70,    // 歌词焦外模糊强度：0% 不模糊，70% ≈ 3.5 倍，100% ≈ 5 倍
};
const FONT_FORMATS = {
  ".ttf": "truetype", ".otf": "opentype", ".ttc": "truetype",
  ".woff": "woff", ".woff2": "woff2",
};

// AMLL 内置逐行模糊按「离当前行距离」递增，但 spring 模式钳在 5px 上限，
// 视觉上偏轻；监听 AMLL 写进 lyric line wrapper 的 filter 并按强度等比放大，
// 当前行仍为 0px 清晰。data-blur-gain 记录我们写入的值，避免 Observer 自触发二次放大。
function createDistanceBlur(host, getIntensity) {
  const rawBlur = new WeakMap(); // element -> AMLL 原始 blur px
  const applyTo = (node, raw) => {
    const gain = getIntensity() / 20; // 0→0，70→3.5，100→5
    const scaled = Math.min(30, raw * gain).toFixed(2);
    node.dataset.blurGain = scaled;
    node.style.filter = `blur(${scaled}px)`;
  };
  const boost = (node) => {
    const m = /^blur\(([\d.]+)px\)$/.exec(node.style.filter || "");
    if (!m) return;
    const px = Number(m[1]);
    if (Math.abs(px - Number(node.dataset.blurGain || -1)) < 0.02) return; // 我们写过的放大值
    rawBlur.set(node, px);
    applyTo(node, px);
  };
  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      const node = rec.target;
      if (node.nodeType === 1 && node.dataset?.amllRole === "line-wrapper") boost(node);
    }
  });
  observer.observe(host, { subtree: true, attributes: true, attributeFilter: ["style"] });
  return {
    // 强度滑块变化时，AMLL 的 blur 值可能没变（lastFilterStyle 命中缓存），
    // 需按记录的原始值主动重算所有已渲染行。
    reblur() {
      for (const node of host.querySelectorAll('[data-amll-role="line-wrapper"]')) {
        if (rawBlur.has(node)) applyTo(node, rawBlur.get(node));
      }
    },
  };
}

let bundlePromise = null;
const loadBundle = () => (bundlePromise ||= import(BUNDLE)
  .catch((err) => { bundlePromise = null; throw err; }));
let ttmlBundlePromise = null;
const loadTtmlBundle = () => (ttmlBundlePromise ||= import(TTML_BUNDLE)
  .catch((err) => { ttmlBundlePromise = null; throw err; }));

// 把现有行模型（秒）转成 AMLL LyricLine[]（毫秒）。
// 有逐词时间（YRC/QRC）就按词切分，否则整行作为一个词，逐字动画退化为线性扫色。
export function toAmllLines(parsed) {
  if (!parsed || !isTimed(parsed.kind)) return [];
  const src = parsed.lines;
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    const start = Math.max(0, Math.round(line.t * 1000));
    const nextStart = i + 1 < src.length ? Math.round(src[i + 1].t * 1000) : null;
    let end = line.end != null ? Math.round(line.end * 1000) : (nextStart ?? start + 4000);
    if (end <= start) end = start + 500;
    const raw = line.words && line.words.length ? line.words : null;
    const words = raw
      ? raw.map((w) => {
          const ws = Math.max(start, Math.round(w.t0 * 1000));
          const we = Math.max(ws + 1, Math.round(Math.max(w.t1, w.t0) * 1000));
          return { word: w.text, startTime: ws, endTime: we };
        })
      : [{ word: line.text || "", startTime: start, endTime: end }];
    if (!words.some((w) => w.word && w.word.trim())) continue;
    out.push({
      words,
      translatedLyric: line.trans || "",
      romanLyric: line.roman || "",
      startTime: start,
      endTime: Math.max(end, words[words.length - 1].endTime),
      isBG: false,
      isDuet: false,
    });
    if (line.bg) {
      out.push({
        words: [{ word: line.bg, startTime: start, endTime: end }],
        translatedLyric: "",
        romanLyric: "",
        startTime: start,
        endTime: end,
        isBG: true,
        isDuet: false,
      });
    }
  }
  return out;
}

export function createAmllPlayer({ lyricHost, bgHost, getTimeMs }) {
  let enabled = false;       // 控制台是否选中 AMLL 播放器
  let active = false;        // 大屏当前是否显示歌曲屏
  let playing = false;       // 音频是否正在播放
  let lyricPlayer = null;
  let distanceBlur = null;
  let bg = null;
  let bgFps = 0, bgScale = 0; // 已应用到背景渲染器的精度/帧率，避免重复触发 canvas resize
  let raf = 0, lastFrame = 0;
  let pendingSeek = false;
  let coverUrl = null;
  let coverReq = 0;
  let config = { ...DEFAULT_CONFIG };
  let lines = [];
  let lyricReq = 0;
  let rebuildTimer = 0;
  let fontStyleEl = null;
  let loadedFontIds = new Set();
  let loadedFontFamilies = new Set();
  let fontFetch = null;
  let lastFontLoadKey = "";

  // CSS 变量设在歌曲屏上，歌词区与左侧歌曲信息都能继承到
  const rootEl = lyricHost.closest("#screen-song") || document.documentElement;
  const currentMs = () => Math.max(0, Number(getTimeMs()) || 0);

  // 把控制台上传/挑选的字体以 @font-face 注入大屏，保证 display 端无该字体也能显示
  async function ensureFonts() {
    // 配置里出现尚未注入的 WBFont_ 家族时（控制台刚上传/下发字体），重新拉取字体清单
    const wanted = `${config.fontFamily} ${config.infoFontFamily}`.match(/WBFont_[\w]+/g) || [];
    if (wanted.some((f) => !loadedFontFamilies.has(f))) fontFetch = null;
    if (!fontFetch) {
      fontFetch = fetch("/api/fonts")
        .then((r) => (r.ok ? r.json() : { uploaded: [] }))
        .catch(() => ({ uploaded: [] }));
    }
    const data = await fontFetch;
    const list = Array.isArray(data.uploaded) ? data.uploaded : [];
    const fresh = list.filter((f) => f && f.id && f.url && !loadedFontIds.has(f.id));
    const loadKey = `${config.fontFamily}|${config.fontWeight}|${config.infoFontFamily}|${config.infoFontWeight}`;
    if (!fresh.length && loadKey === lastFontLoadKey) return;
    lastFontLoadKey = loadKey;
    if (fresh.length) {
      if (!fontStyleEl) {
        fontStyleEl = document.createElement("style");
        fontStyleEl.id = "amll-font-faces";
        document.head.append(fontStyleEl);
      }
      for (const f of fresh) {
        loadedFontIds.add(f.id);
        loadedFontFamilies.add(f.family);
        const fmt = FONT_FORMATS[f.ext] || "";
        const src = `url("${f.url}") format("${fmt}")`;
        fontStyleEl.append(document.createTextNode(
          `@font-face{font-family:"${f.family}";src:${src};font-display:swap;}`,
        ));
      }
    }
    // 即使用户只是切到已注入的字体，也要触发一次 load 让 FontFace 进入 loaded
    await Promise.all([
      ...wanted.map((f) => document.fonts.load(`${config.fontWeight} ${config.fontSize}px "${f}"`)),
      ...wanted.map((f) => document.fonts.load(`${config.infoFontWeight} ${config.infoFontSize}px "${f}"`)),
      document.fonts.ready,
    ].map((p) => p.catch(() => {})));
    scheduleRebuild();
  }

  function syncPlayback() {
    if (lyricPlayer) {
      if (playing) lyricPlayer.resume();
      else lyricPlayer.pause();
    }
    if (bg) {
      if (active && playing) bg.resume();
      else bg.pause();
    }
  }

  function tick(now) {
    raf = requestAnimationFrame(tick);
    if (!lyricPlayer) return;
    const dt = lastFrame ? Math.min(100, now - lastFrame) : 16;
    lastFrame = now;
    lyricPlayer.setCurrentTime(currentMs(), pendingSeek);
    pendingSeek = false;
    lyricPlayer.update(dt);
  }

  function startLoop() {
    if (!raf) {
      lastFrame = 0;
      raf = requestAnimationFrame(tick);
    }
  }

  function stopLoop() {
    cancelAnimationFrame(raf);
    raf = 0;
    lastFrame = 0;
  }

  function applyConfigDom() {
    // 歌词变量直接写到 .amll-lyric-host（AMLL 组件读取该元素上的 --amll-lp-*），
    // 同时写到 #screen-song 供三等距 grid 公式与默认继承使用。
    lyricHost.style.fontFamily = config.fontFamily;
    lyricHost.style.fontWeight = String(config.fontWeight);
    for (const target of [lyricHost, rootEl]) {
      target.style.setProperty("--amll-lp-font-size", `${config.fontSize}px`);
      target.style.setProperty("--amll-lp-font-weight", String(config.fontWeight));
      target.style.setProperty("--amll-lp-width", "100%");
      target.style.setProperty("--amll-lyric-width", `${config.width}px`);
    }
    rootEl.style.setProperty("--amll-info-font-family", config.infoFontFamily);
    rootEl.style.setProperty("--amll-info-font-size", `${config.infoFontSize}px`);
    rootEl.style.setProperty("--amll-info-font-weight", String(config.infoFontWeight));
    if (bg) {
      if (bgFps !== config.fps) { bg.setFPS(config.fps); bgFps = config.fps; }
      if (bgScale !== config.renderScale) {
        bg.setRenderScale(config.renderScale / 100);
        bgScale = config.renderScale;
      }
    }
    if (lyricPlayer) {
      lyricPlayer.setAlignPosition(config.alignPos / 100);
      // AMLL 在构造/尺寸变化时缓存 baseFontSize（用于间奏点间距与行平衡），字号改动后需主动刷新
      if (typeof lyricPlayer.onResize === "function") lyricPlayer.onResize();
      scheduleRebuild();
    }
  }

  function scheduleRebuild() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      if (!lyricPlayer) return;
      try {
        lyricPlayer.rebuildLyricView(currentMs());
      } catch { /* 隐藏或尺寸未就绪时忽略 */ }
    }, 120);
  }

  async function ensureInstances() {
    const mod = await loadBundle();
    if (!lyricPlayer) {
      lyricPlayer = new mod.LyricPlayer();
      lyricPlayer.setEnableSpring(true);
      lyricPlayer.setEnableBlur(true);
      distanceBlur = createDistanceBlur(lyricHost, () => config.blurIntensity);
      lyricPlayer.setEnableScale(true);
      lyricPlayer.setWordFadeWidth(0.5);
      lyricHost.append(lyricPlayer.getElement());
      applyConfigDom();
      lyricPlayer.setLyricLines(lines, currentMs());
      scheduleRebuild();
    }
    if (!bg) {
      // Isolation 是 v0.7.2 的 WebGL1 四点流动渐变背景；不支持时退回经典 MeshGradient。
      const Renderer = mod.IsolationRenderer.isSupported()
        ? mod.IsolationRenderer
        : mod.MeshGradientRenderer.isSupported() ? mod.MeshGradientRenderer : null;
      if (Renderer) {
        bg = mod.BackgroundRender.new(Renderer);
        const canvas = bg.getElement();
        canvas.className = "amll-bg-canvas";
        bgHost.append(canvas);
        bg.setFPS(config.fps);
        bg.setRenderScale(config.renderScale / 100);
        bgFps = config.fps;
        bgScale = config.renderScale;
        bg.setFlowSpeed(1);
        bg.setHasLyric(true);
        bg.setLowFreqVolume(0.6);
        applyCover();
      }
    }
    syncPlayback();
  }

  // 直接从封面图片生成暗色取色素材：保留封面色相与明暗分布，
  // 压低高光（白云/白底不会主导调色板），再交给 AMLL 背景渲染器生成流动渐变。
  async function buildCoverSource(url) {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const maxSide = 240;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const frame = ctx.getImageData(0, 0, w, h);
    const px = frame.data;
    for (let i = 0; i < px.length; i += 4) {
      const rgb = [px[i] / 255, px[i + 1] / 255, px[i + 2] / 255];
      const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
      for (let c = 0; c < 3; c++) {
        const v = Math.max(0, Math.min(1, lum + (rgb[c] - lum) * 1.2));
        px[i + c] = Math.round(v ** 1.45 * 0.34 * 255);
      }
    }
    ctx.putImageData(frame, 0, 0);
    return await new Promise((resolve, reject) => {
      const out = new Image();
      out.onload = () => resolve(out);
      out.onerror = reject;
      out.src = cv.toDataURL("image/png");
    });
  }

  // 把暗化后的封面作为 AMLL 背景的取色素材，流动渐变完全由 AMLL 渲染器生成
  function applyCover() {
    const url = coverUrl || "";
    if (!bg) return;
    const req = ++coverReq;
    if (!url) {
      bg.setAlbum(undefined).catch(() => {});
      return;
    }
    buildCoverSource(url).then((source) => {
      if (req !== coverReq || !bg) return;
      return bg.setAlbum(source);
    }).catch(() => {});
  }

  // TTML 直接交给 AMLL 官方 @applemusic-like-lyrics/ttml 解析，保留 <span> 之间的空格与逐词时间轴；
  // 其余格式（LRC/YRC/纯文本）仍复用 lyrics.js 的行模型。
  async function setLyrics(parsed, isSeek = true, rawText = "") {
    const req = ++lyricReq;
    let nextLines = toAmllLines(parsed);
    if (parsed?.kind === "ttml" && rawText) {
      try {
        const mod = await loadTtmlBundle();
        const result = mod.parseTTML(rawText);
        if (Array.isArray(result?.lines)) nextLines = result.lines;
      } catch { /* 官方解析器不可用时退回兼容行模型 */ }
    }
    if (req !== lyricReq) return; // 解析期间已切歌：丢弃过期歌词
    lines = nextLines;
    const t = currentMs();
    if (lyricPlayer) {
      lyricPlayer.setLyricLines(lines, t);
      lyricPlayer.setCurrentTime(t, isSeek);
      lyricPlayer.update(0);
    }
  }

  function setCover(url) {
    coverUrl = url || null;
    try {
      applyCover();
    } catch { /* 无封面或解码失败时保留当前渐变 */ }
  }

  return {
    async setEnabled(on) {
      enabled = !!on;
      if (!enabled) {
        stopLoop();
        syncPlayback();
        return;
      }
      try {
        await ensureInstances();
      } catch { /* 本地组件加载失败：退回经典歌词显示 */ }
      if (!enabled) return;
      if (active) startLoop();
      syncPlayback();
      ensureFonts();
    },
    setActive(on) {
      active = !!on;
      if (active && enabled) startLoop();
      else stopLoop();
      syncPlayback();
    },
    setPlaying(on) {
      playing = !!on;
      syncPlayback();
    },
    setCover,
    setLyrics,
    notifySeek() {
      pendingSeek = true;
    },
    applyConfig(cfg) {
      const amll = cfg?.amll || {};
      const num = (key, lo, hi) => {
        const v = Number(amll[key]);
        return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : DEFAULT_CONFIG[key];
      };
      const next = {
        fontFamily: amll.fontFamily || DEFAULT_CONFIG.fontFamily,
        fontSize: num("fontSize", 24, 96),
        fontWeight: num("fontWeight", 100, 900),
        width: num("width", 300, 4000),
        alignPos: num("alignPos", 0, 100),
        infoFontFamily: amll.infoFontFamily || DEFAULT_CONFIG.infoFontFamily,
        infoFontSize: num("infoFontSize", 20, 80),
        infoFontWeight: num("infoFontWeight", 100, 900),
        renderScale: num("renderScale", 25, 150),
        fps: num("fps", 15, 120),
        blurIntensity: num("blurIntensity", 0, 100),
      };
      const layoutChanged = next.fontFamily !== config.fontFamily
        || next.fontSize !== config.fontSize
        || next.fontWeight !== config.fontWeight
        || next.width !== config.width
        || next.alignPos !== config.alignPos;
      const blurChanged = next.blurIntensity !== config.blurIntensity;
      config = next;
      applyConfigDom();
      ensureFonts();
      if (blurChanged && distanceBlur) distanceBlur.reblur();
      if (layoutChanged && lyricPlayer) scheduleRebuild();
    },
  };
}
