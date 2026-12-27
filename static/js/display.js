// 大屏页面逻辑：渲染状态 + 本地音频播放 + 进度回传
import { connectWs } from "./ws.js";
import { cleanupTemplate, renderTemplate, renderers } from "./templates.js";
import { decodeLyricText, isTimed, parseLyrics, sweepProgress } from "./lyrics.js";
import { createAmllPlayer } from "./amll-player.js";

const $ = (id) => document.getElementById(id);

const songTitle = $("song-title"), songArtist = $("song-artist");
const stage = $("lyric-stage"), scrollEl = $("lyric-scroll");
const amllBgHost = $("amll-bg-host"), amllLyricHost = $("amll-lyric-host");
const coverWrap = $("cover-wrap"), coverImg = $("cover-img");
const barFill = $("bar-fill"), tNow = $("t-now"), tTotal = $("t-total");
const unlockEl = $("unlock");
const timerOverlay = $("timer-overlay"), timerDigits = $("timer-digits");
const timerBarFill = $("timer-bar-fill"), timerElapsed = $("timer-elapsed"),
  timerTotal = $("timer-total");
const screens = {
  song: $("screen-song"), slide: $("screen-slide"),
  idle: $("screen-idle"),
};
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const previewMode = new URLSearchParams(location.search).has("preview");
let activeScreen = "idle";
const screenTimers = new Map();

let st = null;
let audio = null;
let unlocked = false;
let pendingPlay = false;
let loadedSongId = null;
let lyricLyrics = { kind: "plain", lines: [] };
let lyricRaw = ""; // 原始歌词文本：AMLL 模式直接交给官方 TTML 解析器
let lyricIdx = -1; // 当前行索引（-1 = 尚未定位）
let lyricOffset = 0; // 歌词相对音频偏移（秒）：正=延后，负=提前
// 歌词时间轴 = 音乐播放位置 - 偏移。正值把歌词往后推（歌词慢于音乐），负值把歌词往前拉。
const lyricTime = () => (audio ? audio.currentTime - lyricOffset : 0);
let lyricRaf = 0; // 切句轮询句柄（rAF 读 currentTime，精度远高于 timeupdate）
let lastSeq = 0;
let audioEnded = false;
let timerOffset = 0;
let ws = null;

let slideRoot = null, slideEls = null, slideKey = "";
let amllMode = false;
const amll = createAmllPlayer({
  lyricHost: amllLyricHost,
  bgHost: amllBgHost,
  getTimeMs: () => lyricTime() * 1000,
});

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
};

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};

// mode：ceil 用于「还剩多久」（不能显示 00:00 却还在走），floor 用于「已经用了多久」
const fmtTimer = (s, mode = "ceil") => {
  const raw = Math.max(0, s || 0);
  const total = mode === "floor" ? Math.floor(raw) : Math.ceil(raw);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
};

// ---------- 倒计时悬浮层 ----------
function timerRemaining() {
  const t = st?.timer;
  if (!t) return 0;
  if (t.status === "running" && t.endsAt) {
    return Math.max(0, (t.endsAt - (Date.now() - timerOffset)) / 1000);
  }
  return Math.max(0, t.remaining || 0);
}

function renderTimer() {
  const t = st?.timer;
  const visible = !previewMode && t && t.status !== "idle" && t.duration > 0;
  timerOverlay.classList.toggle("hidden", !visible);
  if (!visible) return;
  const remaining = timerRemaining();
  timerDigits.textContent = fmtTimer(remaining);
  // 进度条 = 剩余占比：从右往左收缩，和「还剩多少」的数字同向
  const duration = t.duration || 0;
  const ratio = duration > 0 ? Math.min(1, Math.max(0, remaining / duration)) : 0;
  timerBarFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
  timerElapsed.textContent = fmtTimer(Math.max(0, duration - remaining), "floor");
  timerTotal.textContent = fmtTimer(duration, "floor");
  timerOverlay.classList.toggle("paused", t.status === "paused");
  timerOverlay.classList.toggle("urgent", t.status === "ended" ||
    (t.status === "running" && remaining <= 10));
  timerOverlay.classList.toggle("ended", t.status === "ended");
  timerOverlay.querySelector(".timer-label").textContent =
    t.status === "ended" ? "时间到" : t.status === "paused" ? "计时暂停" : "环节倒计时";
}
setInterval(renderTimer, 200);

// ---------- 音频 ----------
function ensureAudio() {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = "auto";
  audio.addEventListener("timeupdate", onTimeUpdate);
  audio.addEventListener("play", startLyricLoop); // 播放中才轮询切句
  audio.addEventListener("pause", stopLyricLoop);
  audio.addEventListener("ended", () => {
    audioEnded = true;
    stopLyricLoop();
    sendProgress(true);
  });
  audio.addEventListener("error", () => {
    if (audio && audio.src) ws.send({ type: "song.error", id: loadedSongId });
  });
  return audio;
}

function waitMetadata() {
  return new Promise((resolve) => {
    if (!audio || audio.readyState >= 1) return resolve();
    const done = () => {
      audio.removeEventListener("loadedmetadata", done);
      audio.removeEventListener("error", done);
      resolve();
    };
    audio.addEventListener("loadedmetadata", done);
    audio.addEventListener("error", done);
  });
}

async function fetchSongData(id) {
  try {
    const r = await fetch(`/api/songs/${id}`);
    const s = await r.json();
    let lyrics = { kind: "plain", lines: [] };
    let rawText = "";
    if (s.lyrics_file) {
      const lr = await fetch(`/media/lrcs/${s.lyrics_file}`);
      // 按字节取回再自己解码：中文歌词常见 GBK，直接 .text() 会变乱码
      if (lr.ok) {
        rawText = decodeLyricText(await lr.arrayBuffer());
        lyrics = parseLyrics(rawText);
      }
    }
    return { lyrics, rawText, cover: s.cover || null };
  } catch {
    return { lyrics: { kind: "plain", lines: [] }, rawText: "", cover: null };
  }
}

function currentLyricIndex(t) {
  const lines = lyricLyrics.lines;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].t <= t) idx = i;
    else break;
  }
  return idx;
}

// ---------- 歌词轨道（真实滚动）----------
// 全部歌词行常驻一条轨道，切句只做两件事：改各行的「档位 class」+ 移动整条轨道。
// 每行都按当前句的最大字号排版，再用 transform 缩放到各档位：
//   1) 最大字号排版能保证换行点固定，不会出现字号动画中逐字挤到下一行；
//   2) transform 不参与排版，行宽、行高和 offsetTop 都不会在动画中变化；
//   3) 行盒高度保持不变，滚动目标在切句瞬间即确定，下一句可平滑续接。
const lyricTrack = el("div", "lyric-track");
stage.append(lyricTrack);
let lyricRows = [];
let lyricY = null; // 当前位移值（相同则不重设，避免打断进行中的过渡）

// 档位 = 与当前行的距离（0 当前 / 1 相邻 / 2、3 渐远 / 更远淡出）
function tierClass(d) {
  return d === 0 ? "cur" : d === 1 ? "near" : d === 2 ? "far2" : d === 3 ? "far3" : "far4";
}

// 把一行拆成「逐字着色」用的片段：CJK 逐字、拉丁按词、空格单独保留。
// 只在当前行需要时调用（其余行保持纯文本，DOM 更轻）。
function splitForSweep(text) {
  const out = [];
  const re = /[A-Za-z0-9'’\-]+|\s+|[^A-Za-z0-9'’\-\s]/gu;
  let m;
  while ((m = re.exec(text))) out.push(m[0]);
  return out.length ? out : [text];
}

// 当前行铺一层可扫过的着色层：底色用继承色，扫过部分用朱红。
// 用 background-clip:text + 宽度百分比实现，文字本身保持同一份字形，
// 不会出现「叠两层字」导致的字重/抗锯齿发虚。
// 有逐词时间（YRC）时片段直接取自词边界：每个词的着色区间和它的真实起止时间一一对应。
function prepareSweep(row, line) {
  const main = row.querySelector(".lyric-main");
  if (!main || main.dataset.sweepReady === "1") return;
  main.dataset.sweepReady = "1";
  const words = line?.words;
  const parts = words && words.length ? words.map((w) => w.text) : splitForSweep(main.textContent || "");
  main.textContent = "";
  const total = parts.reduce((n, p) => n + p.length, 0) || 1;
  let acc = 0;
  for (const p of parts) {
    const seg = el("span", "lyric-seg", p);
    // 每段记录它在本行里的起止比例，着色层据此决定扫到哪
    seg.style.setProperty("--seg-from", (acc / total).toFixed(4));
    acc += p.length;
    seg.style.setProperty("--seg-to", (acc / total).toFixed(4));
    main.append(seg);
  }
}

function clearSweep(row) {
  const main = row.querySelector(".lyric-main");
  if (!main || main.dataset.sweepReady !== "1") return;
  delete main.dataset.sweepReady;
  main.textContent = row.dataset.text || "";
}

function buildLyricTrack() {
  lyricTrack.textContent = "";
  lyricRows = [];
  lyricY = null;
  for (const l of lyricLyrics.lines) {
    const row = el("div", "lyric-line");
    const body = el("div", "lyric-body");
    const main = el("span", "lyric-main", l.text || "");
    row.dataset.text = l.text || "";
    body.append(main);
    if (l.trans) body.append(el("span", "lyric-trans", l.trans));
    row.append(body);
    lyricTrack.append(row);
    lyricRows.push(row);
  }
  sizeLyricRows();
}

// 用「当前行字号」预量每一行的高度并锁定。这样切句时只改变字形与颜色，
// 轨道总高度和每行 offsetTop 都保持不变；长句在当前字号下换行也不会把整条轨道顶偏。
function sizeLyricRows() {
  if (!lyricRows.length) return;
  lyricTrack.classList.add("lyric-sizing");
  for (const row of lyricRows) {
    clearSweep(row); // 按纯文本量高度：拆成片段后量出的行数可能与纯文本差一行
    row.className = "lyric-line cur";
    row.style.height = "";
  }
  void lyricTrack.offsetHeight; // 先统一完成排版，再批量读高度
  const heights = lyricRows.map((row) => Math.ceil(row.getBoundingClientRect().height));
  for (let i = 0; i < lyricRows.length; i++) {
    lyricRows[i].style.height = `${heights[i]}px`;
  }
  lyricTrack.classList.remove("lyric-sizing");
}

// 让第 i 行居中：位移 = 窗口中心 - 该行中心（用真实排版位置，长短行都准）
function scrollLyricTo(i, animate) {
  const row = lyricRows[i];
  if (!row) return;
  if (!stage.clientHeight) return; // 屏被隐藏（如幻灯片模式下放着音乐）：等切回歌曲屏再定位
  const y = Math.round(stage.clientHeight / 2 - (row.offsetTop + row.offsetHeight / 2));
  if (animate && y === lyricY) return; // 目标未变：别动，免得打断进行中的过渡
  const dist = lyricY === null ? 0 : Math.abs(y - lyricY);
  lyricY = y;
  if (!animate) {
    lyricTrack.style.transition = "none";
    lyricTrack.style.transform = `translateY(${y}px)`;
    void lyricTrack.offsetHeight; // 强制落位，避免下次过渡从旧位置滑过来
    lyricTrack.style.transition = "";
    return;
  }
  // 时长随位移自适应：短句（64px）约 .46s，长句（200px+）约 .74s。
  // 固定时长会让长句显得仓促、短句显得拖沓——这正是「不够丝滑」的来源之一。
  const dur = Math.min(0.74, Math.max(0.46, 0.4 + dist / 480));
  lyricTrack.style.transition = `transform ${dur.toFixed(3)}s var(--ease-out)`;
  lyricTrack.style.transform = `translateY(${y}px)`;
}

function setLyricIndex(i, animate = true) {
  if (!lyricRows.length) return;
  // 前奏/尾奏（i = -1）仍要把第 0 行当焦点：否则轨道把它居中却标成灰色 near 档，
  // 看上去像「当前行不是当前行」。这里统一成「焦点行索引」，-1 折叠到 0。
  const focus = i < 0 ? 0 : i;
  if (i === lyricIdx) return;
  lyricIdx = i;
  lyricRows.forEach((row, k) => {
    const cls = "lyric-line " + tierClass(Math.abs(k - focus));
    if (row.className !== cls) row.className = cls; // 档位没变的行不动，避免打断字号过渡
    if (k === focus) prepareSweep(row, lyricLyrics.lines[k]);
    else clearSweep(row);
  });
  scrollLyricTo(focus, animate);
  applySweep(); // 切句/暂停态 seek 后立即反映进度，不等下一次 rAF
}

// 逐字着色：按本句时长把扫过进度从 0 推到 1。
// 只有行时间（LRC）时整句线性推进；有逐词时间（YRC）时按每个词的真实起止推进，
// 词间空档停住不硬推。计算全在 lyrics.js 的纯函数里，这里只负责写回 CSS 变量。
let sweepRaf = 0;
function applySweep() {
  if (amllMode || lyricIdx < 0 || !audio) return;
  const row = lyricRows[lyricIdx];
  if (!row) return;
  const lines = lyricLyrics.lines;
  const next = lyricIdx + 1 < lines.length ? lines[lyricIdx + 1].t : null;
  const p = sweepProgress(lines[lyricIdx], next, lyricTime());
  row.style.setProperty("--sweep", p.toFixed(4));
}
function sweepTick() {
  sweepRaf = requestAnimationFrame(sweepTick);
  if (!audio || audio.paused) return;
  applySweep();
}

// 把焦点行对齐到 audio.currentTime。播放中由 lyricTick 每帧调，
// 暂停态 seek 由 timeupdate 调（后台拖进度条时歌词也得跟着走）。
function syncLyricIndex() {
  if (amllMode || !isTimed(lyricLyrics.kind) || !lyricRows.length) return;
  const i = currentLyricIndex(lyricTime());
  if (i !== lyricIdx) setLyricIndex(i);
}

function lyricTick() {
  lyricRaf = requestAnimationFrame(lyricTick);
  if (amllMode || !audio || audio.paused || !st || st.mode !== "song") return;
  syncLyricIndex();
}

function startLyricLoop() {
  if (!lyricRaf) lyricRaf = requestAnimationFrame(lyricTick);
  if (!sweepRaf) sweepRaf = requestAnimationFrame(sweepTick);
}

function stopLyricLoop() {
  cancelAnimationFrame(lyricRaf);
  cancelAnimationFrame(sweepRaf);
  lyricRaf = 0;
  sweepRaf = 0;
}

function renderLyricWindow() {
  // LRC：重建轨道并定位到当前行（无过渡，避免从上一首的位置滑过来）
  buildLyricTrack();
  if (!isTimed(lyricLyrics.kind) || !lyricRows.length) return;
  // 保持前奏/尾奏的 -1 语义：setLyricIndex 内部会折叠到第 0 行做焦点，
  // 但 sweep 不该在还没到第一句时就开始计时
  setLyricIndexInstant(lyricIdx);
}

function setLyricIndexInstant(i) {
  lyricTrack.classList.add("lyric-sizing");
  lyricIdx = -1; // 轨道已重建：清掉「已应用」标记，强制重新设定档位
  setLyricIndex(i, false);
  void lyricTrack.offsetHeight; // 让档位缩放先落到目标值，再恢复后续动画
  lyricTrack.classList.remove("lyric-sizing");
}

function onTimeUpdate() {
  if (!audio || !st || st.mode !== "song") return;
  updateBar();
  if (amllMode) return; // AMLL 自己逐帧按 audio.currentTime 定位，不需要旧轨道同步
  // 暂停态 seek 不会触发 lyricTick/sweepTick（两者都要求 !paused），
  // 但 timeupdate 一定会来：在这里补上，歌词焦点和扫色才跟得上后台拖动。
  syncLyricIndex();
  applySweep();
}

function updateBar() {
  const d = audio.duration, c = audio.currentTime;
  const pct = isFinite(d) && d > 0 ? c / d : 0;
  barFill.style.transform = `scaleX(${pct})`;
  tNow.textContent = fmt(c);
  if (isFinite(d) && d > 0) tTotal.textContent = fmt(d);
}

function renderLyricsUI(isSeek = true) {
  if (amllMode) {
    amll.setLyrics(lyricLyrics, isSeek, lyricRaw);
    return;
  }
  const lines = lyricLyrics.lines;
  if (lyricLyrics.kind === "plain" && lines.length) {
    stage.classList.add("hidden");
    scrollEl.classList.remove("hidden");
    scrollEl.textContent = "";
    for (const t of lines) scrollEl.append(el("p", null, t));
  } else {
    scrollEl.classList.add("hidden");
    stage.classList.remove("hidden");
    renderLyricWindow();
  }
}

function sendProgress(ended) {
  if (!audio) return;
  const d = isFinite(audio.duration) ? audio.duration : 0;
  ws.send({
    type: "song.progress",
    id: loadedSongId,
    seq: lastSeq,
    position: audio.currentTime,
    duration: d,
    ended: !!ended,
  });
}

setInterval(() => {
  if (!audio || audio.paused || audioEnded) return;
  sendProgress(false);
}, 500);

async function loadSong(s) {
  ensureAudio();
  const sameSong = loadedSongId === s.id;
  if (!sameSong) {
    audioEnded = false;
    loadedSongId = s.id;
    audio.src = `/media/songs/${s.file}`;
    const meta = await fetchSongData(s.id);
    if (loadedSongId !== s.id) return; // 等待期间又切了歌：丢弃这份过期素材
    lyricLyrics = meta.lyrics;
    lyricRaw = meta.rawText;
    setCover(meta.cover);
    // 换歌：重置到第一句（预览态：loaded 时不出声，歌词停在开头等播放）
    lyricIdx = 0;
    renderLyricsUI();
    // 切歌过渡：歌词窗口 + 歌名弹入（标题文本已在 onState 更新）
    stage.classList.remove("stage-swap");
    void stage.offsetWidth;
    stage.classList.add("stage-swap");
    songTitle.classList.remove("txt-pop");
    void songTitle.offsetWidth;
    songTitle.classList.add("txt-pop");
    songArtist.classList.remove("txt-pop");
    void songArtist.offsetWidth;
    songArtist.classList.add("txt-pop");
  } else if ((s.position || 0) <= 0.5) {
    // 同一首歌重新上槽位（服务端 select 会把 position 归 0）：同样重置到第一句预览
    lyricIdx = 0;
    renderLyricsUI();
  }
  audio.volume = s.volume;
  await waitMetadata();
  if (loadedSongId !== s.id) return; // 元数据等待期间已切歌：别再动播放器
  // 正在播放的同一首歌以本机时钟为准：服务端 position 只是 500ms 轮询的快照，
  // 强行对齐会把音乐拽回去（切幻灯片时背景音乐回跳）。装填/换歌/重连才按服务端位置落位。
  const keepLocalClock = sameSong && s.status === "playing" && !audio.paused;
  if (!keepLocalClock && Math.abs(audio.currentTime - (s.position || 0)) > 0.5) {
    try { audio.currentTime = s.position || 0; } catch { /* 忽略 */ }
  }
  updateBar();
  sendProgress(false); // 选中即回传时长，让控制台立刻显示总长
  if (s.status === "playing") {
    if (unlocked) audio.play().catch(() => {});
    else pendingPlay = true;
  } else {
    audio.pause();
  }
}

function setCover(name) {
  amll.setCover(name ? `/media/covers/${name}` : null);
  if (name) {
    coverImg.src = `/media/covers/${name}`;
    coverImg.classList.remove("loaded");
    coverWrap.classList.remove("hidden"); // 占位：加载期间歌词位置不跳动，加载完成后淡入
    coverImg.onload = () => coverImg.classList.add("loaded");
    coverImg.onerror = () => coverImg.classList.remove("loaded"); // 加载失败保留灰块占位
  } else {
    coverWrap.classList.add("hidden");
    coverImg.classList.remove("loaded");
    coverImg.removeAttribute("src");
  }
}

// 歌词文件在服务端被替换后重新拉取并原地重排：不动音频、不重置播放位置。
async function reloadLyrics(id) {
  const meta = await fetchSongData(id);
  if (loadedSongId !== id) return; // 等待期间已切歌：丢弃
  lyricLyrics = meta.lyrics;
  lyricRaw = meta.rawText;
  lyricIdx = isTimed(lyricLyrics.kind) && audio ? currentLyricIndex(lyricTime()) : 0;
  renderLyricsUI(false);
}

function unloadSong() {
  if (audio) {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  loadedSongId = null;
  audioEnded = false;
  lyricLyrics = { kind: "plain", lines: [] };
  lyricRaw = "";
  lyricIdx = -1;
  renderLyricsUI();
  amll.setCover(null);
  coverWrap.classList.add("hidden");
  coverImg.removeAttribute("src");
  songTitle.textContent = "未选择歌曲";
  songArtist.textContent = "";
  barFill.style.transform = "scaleX(0)";
  tNow.textContent = "0:00";
  tTotal.textContent = "0:00";
}

// 窗口尺寸变化（全屏切换/缩放）：重新居中，避免停在旧位置上
window.addEventListener("resize", () => {
  if (amllMode) return; // AMLL 自带 ResizeObserver 重排
  if (isTimed(lyricLyrics.kind) && lyricIdx >= 0) {
    const target = lyricIdx;
    sizeLyricRows();
    setLyricIndexInstant(target);
  }
});

function programsKey(s) {
  // 节目单：标题 + 节目列表任一变化都需重建（标题修改也要实时上屏）
  return s.slide.templateId === "program"
    ? (s.slide.slots.title ?? "") + "\u0001" + (s.slide.slots.programs || []).join("\u0001")
    : "";
}

function buildSlide(s) {
  const screen = screens.slide;
  const oldRoots = [...screen.children]; // 全部现存根（可能多个：连续重建时旧根可能尚未移除）
  const built = renderTemplate(s.slide.templateId, s.slide.slots);
  slideRoot = built.root;
  slideRoot.dataset.slideId = s.slide.id;
  slideEls = built.els;
  slideKey = programsKey(s);
  screen.append(slideRoot);
  applyHighlight(s.slide.highlight);
  for (const o of oldRoots) {
    o.classList.add("slide-out");
    setTimeout(() => o.remove(), 300);
  }
  // 新根弹性进入
  slideRoot.classList.remove("slide-in");
  void slideRoot.offsetWidth;
  slideRoot.classList.add("slide-in");
}

function patchSlide(s) {
  if (!slideRoot || slideRoot.dataset.slideId !== s.slide.id) { buildSlide(s); return; }
  if (s.slide.templateId === "program") {
    const key = programsKey(s);
    if (key !== slideKey) { buildSlide(s); return; }
    applyHighlight(s.slide.highlight);
    return;
  }
  const renderer = renderers[s.slide.templateId];
  if (typeof renderer?.patch === "function") {
    renderer.patch(s.slide, slideEls);
    return;
  }
  for (const [k, v] of Object.entries(s.slide.slots)) {
    const target = slideEls[k];
    if (target) {
      const text = v ?? "";
      if (target.textContent === String(text)) continue;
      target.textContent = text;
      target.classList.remove("txt-pop");
      void target.offsetWidth;
      target.classList.add("txt-pop"); // 实时编辑上屏：文字弹入
    }
  }
}

function applyHighlight(idx) {
  const rows = slideEls && slideEls.rows;
  if (!rows) return;
  rows.forEach((r, i) => {
    r.classList.toggle("current", i === idx);
    r.classList.toggle("dim", idx >= 0 && i !== idx);
  });
  const cur = rows[idx];
  if (cur) cur.scrollIntoView({ block: "center", behavior: "smooth" });
}

// ---------- 状态应用 ----------
function showScreen(name) {
  const next = screens[name];
  if (!next || activeScreen === name) {
    if (next) next.classList.remove("hidden");
    return;
  }
  const prev = screens[activeScreen];

  // 只让上一屏与新屏参与交叉过渡；连续快速切换时取消旧定时器，避免把新屏误藏。
  for (const screen of Object.values(screens)) {
    const timer = screenTimers.get(screen);
    if (timer) {
      clearTimeout(timer);
      screenTimers.delete(screen);
    }
    if (screen === next || screen === prev) continue;
    screen.classList.add("hidden");
    screen.classList.remove("screen-enter", "screen-leave");
  }

  next.classList.remove("hidden", "screen-leave");
  void next.offsetWidth;
  next.classList.add("screen-enter");
  screenTimers.set(next, setTimeout(() => {
    next.classList.remove("screen-enter");
    screenTimers.delete(next);
  }, reducedMotion.matches ? 0 : 620));

  if (prev) {
    prev.classList.remove("screen-enter");
    void prev.offsetWidth;
    prev.classList.add("screen-leave");
    screenTimers.set(prev, setTimeout(() => {
      prev.classList.add("hidden");
      prev.classList.remove("screen-leave");
      screenTimers.delete(prev);
    }, reducedMotion.matches ? 0 : 300));
  }

  activeScreen = name;
  amll.setActive(name === "song" && !previewMode);
  // 新屏拿到真实尺寸后再定位歌词；隐藏期间量不到 offsetTop。
  requestAnimationFrame(() => {
    if (name === "song" && !amllMode && isTimed(lyricLyrics.kind) && lyricIdx >= 0) {
      scrollLyricTo(lyricIdx, false);
    }
  });
}

function onState(reason, s) {
  st = s;
  lastSeq = s.seq;
  // 播放器外观先于音频同步应用：loadSong/renderLyricsUI 据此决定走哪套歌词渲染。
  const wantAmll = s.player?.mode === "amll";
  if (wantAmll !== amllMode) {
    amllMode = wantAmll;
    screens.song.classList.toggle("amll-mode", amllMode);
    amllBgHost.classList.toggle("hidden", !amllMode);
    amllLyricHost.classList.toggle("hidden", !amllMode);
    amll.setEnabled(amllMode);
    if (loadedSongId) renderLyricsUI(false); // 切换播放器时按当前模式重挂歌词
  }
  amll.applyConfig(s.player);
  amll.setPlaying(s.song.status === "playing");
  lyricOffset = Number(s.song?.lyricsOffset) || 0;
  timerOffset = Date.now() - (s.timer?.now || Date.now());
  renderTimer();
  screens.song.classList.toggle("playing", s.song.status === "playing");
  screens.song.classList.toggle("has-song", !!s.song.id);

  // 音频（与画面模式无关，幻灯片下可继续播放背景音乐）
  const songIdentity = s.song.id || null;
  const songNeedsSync = reason === "restore" || reason === "playlist"
    || songIdentity !== loadedSongId;
  if (songNeedsSync) {
    if (s.song.id) {
      songTitle.textContent = s.song.title || "";
      songArtist.textContent = s.song.artist || "";
      loadSong(s.song);
    } else {
      unloadSong();
    }
  } else if (audio && loadedSongId === s.song.id) {
    if (reason === "lyrics") {
      // 歌词文件被替换（翻译工作台保存 / 后台换歌词）：原地重排，不打断播放
      reloadLyrics(s.song.id);
    } else if (reason === "lyrics-offset") {
      // 延迟微调：只重算焦点与扫色，不动音频、不重拉歌词
      syncLyricIndex();
      applySweep();
    } else if (reason === "play") {
      if (audioEnded) { audioEnded = false; audio.currentTime = 0; }
      if (unlocked) audio.play().catch(() => {});
      else pendingPlay = true;
    } else if (reason === "pause" || reason === "standby") {
      // 待命会把服务端状态压成 paused，大屏必须跟着停，否则后台「已暂停」而现场还在出声
      audio.pause();
    } else if (reason === "seek") {
      amll.notifySeek();
      waitMetadata().then(() => {
        if (audio && loadedSongId === s.song.id) {
          try { audio.currentTime = s.song.position; } catch { /* 忽略 */ }
          // 跳转不做滚动过渡：直接落到目标行
          if (isTimed(lyricLyrics.kind)) setLyricIndex(currentLyricIndex(lyricTime()), false);
        }
      });
    } else if (reason === "volume") {
      audio.volume = s.song.volume;
    } else if (reason === "ended" || reason === "error") {
      audioEnded = true;
    }
  }
  // 兜底：停止方向以服务端快照为唯一事实源。任何原因（apply / playlist-config /
  // standby …）只要说「不在播」，本地就必须停，否则后台显示已暂停、现场还在出声。
  if (audio && loadedSongId && loadedSongId === s.song.id
      && s.song.status !== "playing" && !audio.paused) {
    audio.pause();
  }
  if (s.song.status !== "playing") pendingPlay = false;

  // 画面
  if (s.mode !== "slide") cleanupTemplate();
  if (s.mode === "song") {
    showScreen("song");
    // 屏幕锁只挡歌曲模式（解锁=播放权限+全屏）；幻灯片/时钟直接可见
    if (!unlocked) unlockEl.classList.remove("hidden");
    if (!s.song.id) { songTitle.textContent = "未选择歌曲"; songArtist.textContent = ""; }
  } else if (s.mode === "slide" && s.slide) {
    showScreen("slide");
    unlockEl.classList.add("hidden"); // 幻灯片不需要解锁，别挡画面
    if (reason === "restore" || !slideRoot) buildSlide(s);
    else patchSlide(s);
  } else {
    showScreen("idle");
    unlockEl.classList.add("hidden");
  }
}

// ---------- 解锁 ----------
unlockEl.addEventListener("click", () => {
  unlocked = true;
  unlockEl.classList.add("hidden");
  document.documentElement.requestFullscreen().catch(() => {});
  if (pendingPlay && audio) {
    pendingPlay = false;
    audio.play().catch(() => {});
  } else if (audio && st && st.song.status === "playing") {
    audio.play().catch(() => {});
  }
});

if (previewMode) {
  document.body.classList.add("preview");
  unlockEl.classList.add("hidden");
  timerOverlay.classList.add("hidden");
  window.addEventListener("message", (e) => {
    if (e.origin !== location.origin) return;
    if (e.data?.type === "preview-slide" && e.data.slide) {
      showScreen("slide");
      buildSlide({ slide: e.data.slide });
    } else if (e.data?.type === "preview-clear") {
      cleanupTemplate();
      showScreen("idle");
    }
  });
} else {
  ws = connectWs({ role: "display", onState, onStatus: () => {} });
}
