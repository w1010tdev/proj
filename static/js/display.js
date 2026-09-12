// 大屏页面逻辑：渲染状态 + 本地音频播放 + 进度回传
import { connectWs } from "./ws.js";

const $ = (id) => document.getElementById(id);

const songTitle = $("song-title"), songArtist = $("song-artist");
const stage = $("lyric-stage"), scrollEl = $("lyric-scroll");
const coverWrap = $("cover-wrap"), coverImg = $("cover-img");
const barFill = $("bar-fill"), tNow = $("t-now"), tTotal = $("t-total");
const unlockEl = $("unlock");
const screens = { song: $("screen-song"), slide: $("screen-slide"), idle: $("screen-idle") };

let st = null;
let audio = null;
let unlocked = false;
let pendingPlay = false;
let loadedSongId = null;
let clockTimer = null; // 时钟模板的整屏时钟定时器
let lyricLyrics = { kind: "plain", lines: [] };
let lyricIdx = -1;
let shiftTimer = null; // 切句过渡：阶段2 上移定时器
let activateTimer = null; // 切句过渡：阶段3 新行激活定时器（阶段2 后 +50ms）
let lastSeq = 0;
let audioEnded = false;

let slideRoot = null, slideEls = null, slideKey = "";

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
};

// 歌词窗口：当前行 ±3 行，动态构建（偏移 0 为当前行）
const LYR_OFFSETS = [-3, -2, -1, 0, 1, 2, 3];
const slotClass = (off) =>
  off === 0 ? "cur"
    : Math.abs(off) === 1 ? "slot1"
    : Math.abs(off) === 2 ? "slot2" : "slot3";
const lyrEls = {};
for (const off of LYR_OFFSETS) {
  const node = el("div", "lyric-line " + slotClass(off));
  stage.append(node);
  lyrEls[off] = node;
}

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};

// ---------- 音频 ----------
function ensureAudio() {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = "auto";
  audio.addEventListener("timeupdate", onTimeUpdate);
  audio.addEventListener("ended", () => { audioEnded = true; sendProgress(true); });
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

function onTimeUpdate() {
  if (!audio || !st || st.mode !== "song") return;
  updateBar();
  if (lyricLyrics.kind === "lrc") {
    const i = currentLyricIndex(audio.currentTime);
    if (i !== lyricIdx) {
      if (shiftTimer || activateTimer) {
        // 上一句过渡未完成又切行（seek/快进）：清掉定时器直接同步渲染，避免错乱
        clearTimeout(shiftTimer); shiftTimer = null;
        clearTimeout(activateTimer); activateTimer = null;
        lyricIdx = i;
        renderLyricWindow();
        stage.classList.remove("lyric-shift");
        return;
      }
      // 阶段 1（t=0）：旧行取消激活（去 cur → 变色缩小）
      const curNode = lyrEls[0];
      if (curNode && !curNode.classList.contains("ghost")) {
        curNode.classList.remove("cur");
        curNode.classList.add("slot1");
      }
      const dir = i > lyricIdx ? 1 : -1;
      // 阶段 2（+0.1s）：新内容上屏（暂不激活）+ 整体上移
      shiftTimer = setTimeout(() => {
        shiftTimer = null;
        lyricIdx = i;
        renderLyricWindow(true);
        const dist = Math.max(lyrEls[1].offsetTop - lyrEls[0].offsetTop, 1);
        stage.style.setProperty("--shift-y", dir * dist + "px");
        stage.classList.remove("lyric-shift");
        void stage.offsetWidth;
        stage.classList.add("lyric-shift");
        // 阶段 3（+0.1s）：新行放大激活，与上移略微错开
        activateTimer = setTimeout(() => {
          activateTimer = null;
          const c = lyrEls[0];
          c.classList.remove("slot1");
          c.classList.add("cur");
        }, 100);
      }, 100);
    }
  }
}

function updateBar() {
  const d = audio.duration, c = audio.currentTime;
  const pct = isFinite(d) && d > 0 ? c / d : 0;
  barFill.style.transform = `scaleX(${pct})`;
  tNow.textContent = fmt(c);
  if (isFinite(d) && d > 0) tTotal.textContent = fmt(d);
}

function renderLyricWindow(suppressCur) {
  const lines = lyricLyrics.lines;
  for (const off of LYR_OFFSETS) {
    const idx = lyricIdx + off;
    const node = lyrEls[off];
    // 归一化档位（渲染即定档）；suppressCur 时当前行暂以小号显示，等上移开始后再激活
    node.className = "lyric-line " + (off === 0 && suppressCur ? "slot1" : slotClass(off));
    node.classList.toggle("ghost", idx < 0 || idx >= lines.length);
    if (idx < 0 || idx >= lines.length) {
      node.textContent = "";
      continue;
    }
    node.textContent = "";
    node.append(el("span", "lyric-main", lines[idx].text));
    if (lines[idx].trans) node.append(el("span", "lyric-trans", lines[idx].trans));
  }
}

function renderLyricsUI() {
  if (shiftTimer) { clearTimeout(shiftTimer); shiftTimer = null; }
  if (activateTimer) { clearTimeout(activateTimer); activateTimer = null; }
  const lines = lyricLyrics.lines;
  if (lyricLyrics.kind === "plain" && lines.length) {
    stage.classList.add("hidden");
    scrollEl.classList.remove("hidden");
    scrollEl.textContent = "";
    for (const t of lines) scrollEl.append(el("p", null, t));
  } else {
    scrollEl.classList.add("hidden");
    stage.classList.remove("hidden");
    if (lyricLyrics.kind === "lrc") renderLyricWindow();
    else for (const off of LYR_OFFSETS) lyrEls[off].textContent = "";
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
      target.textContent = v ?? "";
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
  // 屏幕切换不带动画（瞬时隐藏/显示）；屏内动画由内容自身负责（slide-in/stage-swap 等）
  for (const [k, v] of Object.entries(screens)) v.classList.toggle("hidden", k !== name);
}

function onState(reason, s) {
  st = s;
  lastSeq = s.seq;

  // 音频（与画面模式无关，幻灯片下可继续播放背景音乐）
  if (reason === "restore" || reason === "select") {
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

const ws = connectWs({ role: "display", onState, onStatus: () => {} });
