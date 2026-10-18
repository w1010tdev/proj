// 大屏页面逻辑：渲染状态 + 本地音频播放 + 进度回传
import { connectWs } from "./ws.js";

const $ = (id) => document.getElementById(id);

const songTitle = $("song-title"), songArtist = $("song-artist");
const stage = $("lyric-stage"), scrollEl = $("lyric-scroll");
const coverWrap = $("cover-wrap"), coverImg = $("cover-img");
const barFill = $("bar-fill"), tNow = $("t-now"), tTotal = $("t-total");
const unlockEl = $("unlock");
const timerOverlay = $("timer-overlay"), timerDigits = $("timer-digits");
const blackoutEl = $("blackout");
const lotteryStage = $("lottery-stage");
const lotteryName = $("lottery-name"), lotteryNote = $("lottery-note");
const screens = {
  song: $("screen-song"), slide: $("screen-slide"),
  lottery: $("screen-lottery"), idle: $("screen-idle"),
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
let clockTimer = null; // 时钟模板的整屏时钟定时器
let lyricLyrics = { kind: "plain", lines: [] };
let lyricIdx = -1; // 当前行索引（-1 = 尚未定位）
let lyricRaf = 0; // 切句轮询句柄（rAF 读 currentTime，精度远高于 timeupdate）
let lastSeq = 0;
let audioEnded = false;
let timerOffset = 0;
let lotteryRoll = 0;
let lotteryRollKey = "";
let ws = null;

let slideRoot = null, slideEls = null, slideKey = "";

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

const fmtTimer = (s) => {
  const total = Math.max(0, Math.ceil(s || 0));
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
  timerOverlay.classList.toggle("paused", t.status === "paused");
  timerOverlay.classList.toggle("urgent", t.status === "ended" ||
    (t.status === "running" && remaining <= 10));
  timerOverlay.classList.toggle("ended", t.status === "ended");
  timerOverlay.querySelector(".timer-label").textContent =
    t.status === "ended" ? "时间到" : t.status === "paused" ? "计时暂停" : "环节倒计时";
}
setInterval(renderTimer, 200);

// ---------- 现场抽签 ----------
function stopLotteryRoll() {
  clearInterval(lotteryRoll);
  lotteryRoll = 0;
}

function renderLottery(s) {
  if (s.mode !== "lottery") {
    stopLotteryRoll();
    lotteryRollKey = "";
    return;
  }
  const lot = s.lottery;
  const key = `${lot.status}\u0001${lot.winner || ""}\u0001${(lot.pool || []).join("\u0001")}`;
  if (key === lotteryRollKey) return;
  lotteryRollKey = key;
  stopLotteryRoll();
  lotteryStage.classList.toggle("rolling", lot.status === "rolling");
  lotteryStage.classList.toggle("revealed", lot.status === "winner");

  if (lot.status === "rolling") {
    const pool = lot.pool || [];
    if (!pool.length) {
      lotteryName.textContent = "准备中";
      lotteryNote.textContent = "等待名单";
      return;
    }
    let i = Math.floor(Math.random() * Math.max(1, pool.length));
    const paint = () => {
      lotteryName.textContent = pool[i % pool.length] || "准备中";
      i += 1;
    };
    paint();
    lotteryNote.textContent = `${pool.length} 个名字在跳动 · 准备揭晓`;
    lotteryRoll = setInterval(paint, 72);
  } else if (lot.status === "winner") {
    lotteryName.textContent = lot.winner || "—";
    lotteryNote.textContent = "恭喜，结果已锁定";
  } else {
    lotteryName.textContent = "准备中";
    lotteryNote.textContent = "等待控制台开始抽取";
  }
}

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
    if (audio && audio.src) ws.send({ type: "song.error" });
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
    if (s.lyrics_file) {
      const lr = await fetch(`/media/lrcs/${s.lyrics_file}`);
      if (lr.ok) lyrics = parseLyrics(await lr.text());
    }
    return { lyrics, cover: s.cover || null };
  } catch {
    return { lyrics: { kind: "plain", lines: [] }, cover: null };
  }
}

function parseLyrics(text) {
  const lrcRe = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const transRe = /[（(]\s*翻译\s*[:：]\s*([^）)]*)[）)]/;
  const items = [];
  let lrc = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const times = [...line.matchAll(lrcRe)];
    if (times.length) {
      lrc = true;
      const tm = line.match(transRe);
      const content = line.replace(transRe, "").replace(lrcRe, "").trim();
      const trans = tm ? tm[1].trim() : "";
      for (const m of times) {
        const sec = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0);
        items.push({ t: sec, text: content, trans });
      }
    } else {
      items.push({ t: -1, text: line });
    }
  }
  if (!lrc) return { kind: "plain", lines: items.map((x) => x.text) };
  items.sort((a, b) => a.t - b.t);
  return { kind: "lrc", lines: items };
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

function buildLyricTrack() {
  lyricTrack.textContent = "";
  lyricRows = [];
  lyricY = null;
  for (const l of lyricLyrics.lines) {
    const row = el("div", "lyric-line");
    const body = el("div", "lyric-body");
    body.append(el("span", "lyric-main", l.text || ""));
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
  lyricY = y;
  if (!animate) lyricTrack.style.transition = "none";
  lyricTrack.style.transform = `translateY(${y}px)`;
  if (!animate) {
    void lyricTrack.offsetHeight; // 强制落位，避免下次过渡从旧位置滑过来
    lyricTrack.style.transition = "";
  }
}

function setLyricIndex(i, animate = true) {
  if (i === lyricIdx || !lyricRows.length) return;
  lyricIdx = i;
  lyricRows.forEach((row, k) => {
    const cls = "lyric-line " + tierClass(Math.abs(k - i));
    if (row.className !== cls) row.className = cls; // 档位没变的行不动，避免打断字号过渡
  });
  scrollLyricTo(i, animate);
}

function lyricTick() {
  lyricRaf = requestAnimationFrame(lyricTick);
  if (!audio || audio.paused || !st || st.mode !== "song") return;
  if (lyricLyrics.kind !== "lrc") return;
  const i = currentLyricIndex(audio.currentTime);
  if (i !== lyricIdx) setLyricIndex(i);
}

function startLyricLoop() {
  if (!lyricRaf) lyricRaf = requestAnimationFrame(lyricTick);
}

function stopLyricLoop() {
  cancelAnimationFrame(lyricRaf);
  lyricRaf = 0;
}

function renderLyricWindow() {
  // LRC：重建轨道并定位到当前行（无过渡，避免从上一首的位置滑过来）
  buildLyricTrack();
  if (lyricLyrics.kind !== "lrc" || !lyricRows.length) return;
  const target = lyricIdx >= 0 ? lyricIdx : 0;
  setLyricIndexInstant(target);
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
}

function updateBar() {
  const d = audio.duration, c = audio.currentTime;
  const pct = isFinite(d) && d > 0 ? c / d : 0;
  barFill.style.transform = `scaleX(${pct})`;
  tNow.textContent = fmt(c);
  if (isFinite(d) && d > 0) tTotal.textContent = fmt(d);
}

function renderLyricsUI() {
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
  ws.send({ type: "song.progress", seq: lastSeq, position: audio.currentTime, duration: d, ended: !!ended });
}

setInterval(() => {
  if (!audio || audio.paused || audioEnded) return;
  sendProgress(false);
}, 500);

async function loadSong(s) {
  ensureAudio();
  audioEnded = false;
  if (loadedSongId !== s.id) {
    loadedSongId = s.id;
    audio.src = `/media/songs/${s.file}`;
    const meta = await fetchSongData(s.id);
    lyricLyrics = meta.lyrics;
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
  if (Math.abs(audio.currentTime - (s.position || 0)) > 0.5) {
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

function unloadSong() {
  if (audio) {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  loadedSongId = null;
  audioEnded = false;
  lyricLyrics = { kind: "plain", lines: [] };
  lyricIdx = -1;
  renderLyricsUI();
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
  if (lyricLyrics.kind === "lrc" && lyricIdx >= 0) {
    const target = lyricIdx;
    sizeLyricRows();
    setLyricIndexInstant(target);
  }
});

// ---------- 幻灯片渲染 ----------
const renderers = {
  welcome: {
    build(slots) {
      const root = el("div", "tmpl tmpl-welcome");
      const title = el("div", "w-title", slots.title ?? "");
      const sub = el("div", "w-sub", slots.subtitle ?? "");
      const date = el("div", "w-date", slots.date ?? "");
      root.append(title, sub, date);
      return { root, els: { title, subtitle: sub, date } };
    },
  },
  speech: {
    build(slots) {
      const root = el("div", "tmpl tmpl-speech");
      const title = el("div", "s-title", slots.title ?? "");
      const body = el("div", "s-body", slots.body ?? "");
      root.append(title, body);
      return { root, els: { title, body } };
    },
  },
  quote: {
    build(slots) {
      const root = el("div", "tmpl tmpl-quote");
      // 引号跟随文字：包裹文本块，左右引号浮在文本左上/右下角
      const wrap = el("div", "q-wrap");
      const mark = el("span", "q-mark", "「");
      const markR = el("span", "q-mark-r", "」");
      const text = el("div", "q-text", slots.text ?? "");
      const source = el("div", "q-source", slots.source ?? "");
      wrap.append(mark, text, markR);
      root.append(wrap, source);
      return { root, els: { text, source } };
    },
  },
  card: {
    build(slots) {
      const root = el("div", "tmpl tmpl-card");
      const frame = el("div", "c-frame");
      const title = el("div", "c-title", slots.title ?? "");
      const body = el("div", "c-body", slots.body ?? "");
      frame.append(title, body);
      root.append(frame);
      return { root, els: { title, body } };
    },
  },
  program: {
    build(slots) {
      const root = el("div", "tmpl tmpl-program");
      const title = el("div", "p-title", slots.title ?? "");
      const list = el("ol", "p-list");
      const rows = [];
      for (const p of slots.programs || []) {
        const li = el("li", "p-row", p);
        rows.push(li);
        list.append(li);
      }
      root.append(title, list);
      return { root, els: { title, list, rows } };
    },
  },
  clock: {
    build() {
      // 普通大字时钟：HH:MM:SS + 日期，无动画无装饰
      const root = el("div", "tmpl tmpl-clock");
      const time = el("div", "cl-time", "--:--:--");
      const date = el("div", "cl-date", "");
      root.append(time, date);
      const tick = () => {
        const d = new Date();
        time.textContent =
          `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
        date.textContent =
          `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 · 星期${"日一二三四五六"[d.getDay()]}`;
      };
      tick();
      clearInterval(clockTimer);
      clockTimer = setInterval(tick, 250); // 250ms 刷新对齐秒跳，显示不滞后
      return { root, els: {} };
    },
  },
};

function programsKey(s) {
  // 节目单：标题 + 节目列表任一变化都需重建（标题修改也要实时上屏）
  return s.slide.templateId === "program"
    ? (s.slide.slots.title ?? "") + "\u0001" + (s.slide.slots.programs || []).join("\u0001")
    : "";
}

function buildSlide(s) {
  const screen = screens.slide;
  const oldRoots = [...screen.children]; // 全部现存根（可能多个：连续重建时旧根可能尚未移除）
  const r = renderers[s.slide.templateId] || renderers.welcome;
  const built = r.build(s.slide.slots);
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
  // 新屏拿到真实尺寸后再定位歌词；隐藏期间量不到 offsetTop。
  requestAnimationFrame(() => {
    if (name === "song" && lyricLyrics.kind === "lrc" && lyricIdx >= 0) {
      scrollLyricTo(lyricIdx, false);
    }
  });
}

function onState(reason, s) {
  st = s;
  lastSeq = s.seq;
  timerOffset = Date.now() - (s.timer?.now || Date.now());
  blackoutEl.classList.toggle("hidden", !s.blackout);
  renderTimer();
  renderLottery(s);
  screens.song.classList.toggle("playing", s.song.status === "playing");
  screens.song.classList.toggle("has-song", !!s.song.id);

  // 音频（与画面模式无关，幻灯片下可继续播放背景音乐）
  const songIdentity = s.song.id || null;
  const songNeedsSync = reason === "restore" || reason === "select"
    || reason === "playlist" || songIdentity !== loadedSongId;
  if (songNeedsSync) {
    if (s.song.id) {
      songTitle.textContent = s.song.title || "";
      songArtist.textContent = s.song.artist || "";
      loadSong(s.song);
    } else {
      unloadSong();
    }
  } else if (audio && loadedSongId === s.song.id) {
    if (reason === "play") {
      if (audioEnded) { audioEnded = false; audio.currentTime = 0; }
      if (unlocked) audio.play().catch(() => {});
      else pendingPlay = true;
    } else if (reason === "pause") {
      audio.pause();
    } else if (reason === "seek") {
      waitMetadata().then(() => {
        if (audio && loadedSongId === s.song.id) {
          try { audio.currentTime = s.song.position; } catch { /* 忽略 */ }
          // 跳转不做滚动过渡：直接落到目标行
          if (lyricLyrics.kind === "lrc") setLyricIndex(currentLyricIndex(audio.currentTime), false);
        }
      });
    } else if (reason === "volume") {
      audio.volume = s.song.volume;
    } else if (reason === "ended" || reason === "error") {
      audioEnded = true;
    }
  }

  // 画面
  if (s.mode === "song") {
    showScreen("song");
    // 屏幕锁只挡歌曲模式（解锁=播放权限+全屏）；幻灯片/时钟直接可见
    if (!unlocked) unlockEl.classList.remove("hidden");
    if (!s.song.id) { songTitle.textContent = "未选择歌曲"; songArtist.textContent = ""; }
  } else if (s.mode === "slide" && s.slide) {
    showScreen("slide");
    unlockEl.classList.add("hidden"); // 幻灯片不需要解锁，别挡画面
    if (reason === "apply" || reason === "restore" || !slideRoot) buildSlide(s);
    else patchSlide(s);
  } else if (s.mode === "lottery") {
    showScreen("lottery");
    unlockEl.classList.add("hidden");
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
  blackoutEl.classList.add("hidden");
  window.addEventListener("message", (e) => {
    if (e.origin !== location.origin) return;
    if (e.data?.type === "preview-slide" && e.data.slide) {
      showScreen("slide");
      buildSlide({ slide: e.data.slide });
    } else if (e.data?.type === "preview-clear") {
      showScreen("idle");
    }
  });
} else {
  ws = connectWs({ role: "display", onState, onStatus: () => {} });
}
