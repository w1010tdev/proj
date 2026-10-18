// 控制台页面逻辑：管理歌曲、幻灯片，通过 WS 控制大屏
import { connectWs } from "./ws.js";

const $ = (id) => document.getElementById(id);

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

const debounce = (fn, ms) => {
  let h;
  return (...a) => { clearTimeout(h); h = setTimeout(() => fn(...a), ms); };
};

let st = null;
let templates = [];
let slides = [];
let songs = [];
let selectedId = null; // 当前打开编辑的幻灯片（与上屏无关）
let lastOnAirId = null; // 上次渲染列表时正在大屏的幻灯片
let autoOpened = false; // 首次加载是否已自动打开编辑区
let pickerTimer = 0; // 模板面板收起动画结束后再隐藏
let seekDrag = false;
let volDrag = false;
let volumeLastSend = 0;
let editApplyBtn = null;
let editProgWrap = null;
let progRowsRef = null;
let lotteryData = { participants: [], drawn: [], remaining: [] };
let timerOffset = 0; // 本地时钟 - 服务端时钟，避免设备时间偏差影响倒计时
let previewReady = false;
let previewId = null;
let previewSentKey = "";
let playlist = { items: [], auto: false };
let playlistSaveChain = Promise.resolve();
let playlistRevision = 0;
let selectedPlaylistId = null;
let insertType = "song";
let insertSlideSource = "new";
let toastTimer = 0;
let toastHideTimer = 0;

// ---------- 通用对话框（替换 alert/confirm） ----------
let uiResolve = null;
function uiDialog({ title = "提示", body = "", okText = "确定", danger = false, cancel = true } = {}) {
  if (uiResolve) { uiResolve(false); uiResolve = null; } // 关掉上一个未决对话框
  return new Promise((resolve) => {
    uiResolve = resolve;
    $("ui-title").textContent = title;
    $("ui-body").textContent = body;
    const ok = $("ui-ok");
    ok.textContent = okText;
    ok.classList.toggle("btn-danger", danger);
    $("ui-cancel").classList.toggle("hidden", !cancel);
    $("ui-mask").classList.remove("closing", "hidden");
  });
}
function closeUiDialog(v) {
  const mask = $("ui-mask");
  mask.classList.add("closing");
  setTimeout(() => {
    mask.classList.add("hidden");
    mask.classList.remove("closing");
  }, 260);
  if (uiResolve) { uiResolve(v); uiResolve = null; }
}
$("ui-ok").onclick = () => closeUiDialog(true);
$("ui-cancel").onclick = () => closeUiDialog(false);
$("ui-x").onclick = () => closeUiDialog(false);
$("ui-mask").addEventListener("click", (e) => { if (e.target === $("ui-mask")) closeUiDialog(false); });

// ---------- 自绘滑条 ----------
function bindSlider(root, { onInput, onChange }) {
  const track = root.querySelector(".slider-track");
  const fill = root.querySelector(".slider-fill");
  const knob = root.querySelector(".slider-knob");
  let dragging = false;
  const set = (pct) => {
    const p = Math.min(1, Math.max(0, pct));
    fill.style.transform = `scaleX(${p})`;
    knob.style.left = `${p * 100}%`;
  };
  const fromEvent = (e) => {
    const r = track.getBoundingClientRect();
    if (!r.width) return 0;
    return (e.clientX - r.left) / r.width;
  };
  root.addEventListener("pointerdown", (e) => {
    if (root.classList.contains("disabled")) return;
    dragging = true;
    root.classList.add("dragging");
    try { root.setPointerCapture(e.pointerId); } catch { /* 非真实指针（测试/无障碍） */ }
    const p = fromEvent(e);
    set(p); // 本地即时跟随，不等服务端回传
    onInput(p);
  });
  root.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const p = fromEvent(e);
    set(p);
    onInput(p);
  });
  const up = (e) => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove("dragging");
    onChange(fromEvent(e));
  };
  root.addEventListener("pointerup", up);
  root.addEventListener("pointercancel", up);
  return { set };
}

// ---------- 数据刷新 ----------
async function refreshSlides() {
  slides = await (await fetch("/api/slides")).json();
  await refreshPlaylist();
  renderSlideList();
  updateEditorState();
  populatePreviewOptions(previewId);
  sendPreview();
}

async function refreshSongs() {
  songs = await (await fetch("/api/songs")).json();
  await refreshPlaylist();
  renderSongList();
}

// ---------- 现场状态 ----------
function updateStageStatus() {
  const s = st;
  let label = "待命";
  let live = false;
  if (s) {
    if (s.blackout) label = "已熄屏";
    else if (s.playlist?.breakaway) {
      const item = playlist.items.find((x) => x.id === s.playlist.activeId);
      const position = item ? `队列 ${s.playlist.index + 1}/${s.playlist.total}` : "临时画面";
      label = `临时：${s.playlist.breakaway.label || "跳出"} · ${position}`;
      live = true;
    }
    else if (s.playlist?.activeId) {
      const item = playlist.items.find((x) => x.id === s.playlist.activeId);
      label = item
        ? `${s.playlist.index + 1}/${s.playlist.total} · ${playlistTitle(item)}`
        : "导播播放中";
      live = true;
    }
    else if (s.mode === "slide" && s.slide) { label = s.slide.name || "幻灯片"; live = true; }
    else if (s.mode === "song" && s.song.id) { label = s.song.title || "歌曲"; live = true; }
    else if (s.mode === "lottery") {
      label = s.lottery.status === "winner"
        ? `已抽中：${s.lottery.winner || "—"}`
        : "抽签进行中";
      live = true;
    }
  }
  $("stage-status").textContent = label;
  $("stage-status").parentElement.classList.toggle("live", live);
  $("stage-status").parentElement.classList.toggle("black", !!s?.blackout);
  $("quickbar-now").classList.toggle("live", live);
  $("quickbar-now").classList.toggle("black", !!s?.blackout);
  const canNavigate = playlist.items.length > 0 || slides.length > 0;
  $("stage-prev").disabled = !canNavigate;
  $("stage-next").disabled = !canNavigate;
  const black = $("stage-blackout");
  black.classList.toggle("active", !!s?.blackout);
  black.textContent = s?.blackout ? "恢复" : "熄屏";
}

function timerRemainingSeconds() {
  const t = st?.timer;
  if (!t) return 300;
  if (t.status === "running" && t.endsAt) {
    return Math.max(0, (t.endsAt - (Date.now() - timerOffset)) / 1000);
  }
  return Math.max(0, t.remaining || 0);
}

function renderTimer() {
  const t = st?.timer || { status: "idle", duration: 300, remaining: 300 };
  const remaining = timerRemainingSeconds();
  const shown = t.status === "ended" ? 0 : remaining;
  $("timer-clock").textContent = t.status === "idle" && !remaining
    ? fmtTimer(t.duration || 300)
    : fmtTimer(shown);
  const labels = { idle: "未开始", running: "进行中", paused: "已暂停", ended: "时间到" };
  const badge = $("timer-status");
  badge.textContent = labels[t.status] || "未开始";
  badge.classList.toggle("off", t.status === "idle");
  badge.classList.toggle("danger", t.status === "running" || t.status === "ended");
  const urgent = t.status === "ended" || (t.status === "running" && shown <= 10);
  $("timer-clock").parentElement.classList.toggle("urgent", urgent);
  $("timer-start").textContent = t.status === "paused" ? "继续" : t.status === "running" ? "计时中" : "开始";
  $("timer-start").disabled = t.status === "running";
  $("timer-pause").disabled = t.status !== "running";
}

function syncTimerState(reason, t) {
  timerOffset = Date.now() - (t.now || Date.now());
  if ((reason === "timer" || reason === "restore") && document.activeElement !== $("timer-duration")) {
    $("timer-duration").value = String(Math.max(1, Math.round(t.duration || 300)));
  }
  renderTimer();
}

async function refreshLottery(fillText = false) {
  lotteryData = await (await fetch("/api/lottery")).json();
  if (fillText) $("lottery-names").value = lotteryData.participants.join("\n");
  renderLottery();
}

function renderLottery() {
  const lot = st?.lottery || { status: "idle", pool: [], winner: null };
  const rolling = lot.status === "rolling";
  const winner = lot.winner || lotteryData.drawn.at(-1) || null;
  const remaining = lotteryData.remaining.length;
  $("lottery-count").textContent = `${remaining} 人待抽`;
  $("lottery-count").classList.toggle("off", remaining === 0 && !rolling);
  $("lottery-remaining").textContent = `待抽 ${remaining} 人 · 已抽 ${lotteryData.drawn.length} 人`;
  $("lottery-last").textContent = `最近：${winner || "—"}`;
  $("lottery-names").disabled = rolling;
  $("lottery-save").disabled = rolling;
  $("lottery-reset").disabled = rolling || !lotteryData.drawn.length;
  $("lottery-draw").textContent = rolling ? "停止并揭晓" : winner && remaining ? "再抽一次" : "开始抽取";
  $("lottery-draw").disabled = !rolling && remaining === 0;
  $("lottery-close").disabled = st?.mode !== "lottery";
  $("lottery-close").classList.toggle("hidden", st?.mode !== "lottery");
  $("lottery-count").parentElement.parentElement.classList.toggle("rolling", rolling);
}

function parsedLotteryNames() {
  return $("lottery-names").value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

function setLotteryMessage(text, ok = false) {
  const node = $("lottery-msg");
  node.textContent = text;
  node.classList.toggle("ok", ok);
}

async function saveLottery({ quiet = false } = {}) {
  const names = parsedLotteryNames();
  const btn = $("lottery-save");
  btn.disabled = true;
  try {
    const r = await fetch("/api/lottery", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ participants: names }),
    });
    if (!r.ok) {
      setLotteryMessage(await r.text());
      return false;
    }
    lotteryData = await r.json();
    $("lottery-names").value = lotteryData.participants.join("\n");
    setLotteryMessage(quiet ? "" : `已保存 ${lotteryData.participants.length} 个名字`, !quiet);
    renderLottery();
    return true;
  } catch {
    setLotteryMessage("保存失败，请检查连接");
    return false;
  } finally {
    btn.disabled = false;
  }
}

async function handleLotteryDraw() {
  if (st?.lottery?.status === "rolling") {
    ws.send({ type: "lottery.stop" });
    return;
  }
  const names = parsedLotteryNames();
  if (names.join("\u0001") !== lotteryData.participants.join("\u0001")) {
    if (!(await saveLottery({ quiet: true }))) return;
  }
  if (!lotteryData.remaining.length) {
    setLotteryMessage("没有待抽名字，请先补充名单或清空记录");
    return;
  }
  setLotteryMessage("");
  ws.send({ type: "lottery.start" });
}

// ---------- 彩排预演 ----------
function populatePreviewOptions(preferred = previewId) {
  const select = $("preview-slide");
  const valid = new Set(slides.map((s) => s.id));
  let next = [preferred, st?.slide?.id, selectedId, slides[0]?.id]
    .find((id) => id && valid.has(id)) || "";
  previewId = next;
  select.textContent = "";
  const idle = new Option("待命屏", "");
  select.append(idle);
  for (const s of slides) {
    select.append(new Option(`${s.name} · ${tmplName(s.templateId)}`, s.id));
  }
  select.value = next;
  $("preview-apply").disabled = !next;
}

function sendPreview() {
  if (!previewReady) return;
  const slide = slides.find((s) => s.id === previewId);
  const key = slide ? JSON.stringify(slide) : "";
  if (key === previewSentKey) return;
  previewSentKey = key;
  $("preview-frame").contentWindow?.postMessage(
    slide ? { type: "preview-slide", slide } : { type: "preview-clear" },
    location.origin,
  );
}

function setPreviewSlide(id, switchTab = false) {
  previewId = id || null;
  populatePreviewOptions(previewId);
  sendPreview();
  if (switchTab) activateTab("live");
}

$("preview-frame").addEventListener("load", () => {
  previewReady = true;
  previewSentKey = "";
  sendPreview();
});

// ---------- 统一导播列表 ----------
function showToast(text) {
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  const node = $("toast");
  node.textContent = text;
  node.classList.remove("hidden");
  requestAnimationFrame(() => node.classList.add("visible"));
  toastTimer = setTimeout(() => {
    node.classList.remove("visible");
    toastHideTimer = setTimeout(() => node.classList.add("hidden"), 260);
  }, 2200);
}

function playlistAsset(item) {
  if (!item) return null;
  return item.type === "song"
    ? songs.find((s) => s.id === item.refId)
    : slides.find((s) => s.id === item.refId);
}

function playlistTitle(item) {
  const asset = playlistAsset(item);
  if (!asset) return "内容已删除";
  return item.type === "song"
    ? (asset.title || "未命名歌曲")
    : (asset.name || "未命名幻灯片");
}

function playlistMeta(item) {
  const asset = playlistAsset(item);
  if (!asset) return item.type === "song" ? "音乐" : "幻灯片";
  return item.type === "song"
    ? `${asset.artist || "未知歌手"} · ${item.autoPlay === false ? "等待播放" : "自动播放"}`
    : tmplName(asset.templateId);
}

function playlistCurrentIndex() {
  const activeId = st?.playlist?.activeId || null;
  return playlist.items.findIndex((item) => item.id === activeId);
}

function fillPlaylistPosition(selected = playlist.items.length) {
  const select = $("insert-position");
  if (!select) return;
  select.textContent = "";
  for (let i = 0; i <= playlist.items.length; i++) {
    const label = i === 0
      ? "列表开头"
      : i === playlist.items.length
        ? `第 ${i} 项之后（列表末尾）`
        : `第 ${i} 项之后`;
    select.append(new Option(label, String(i)));
  }
  select.value = String(Math.max(0, Math.min(playlist.items.length, selected)));
}

function populatePlaylistPickers(preset = {}) {
  const songSelect = $("insert-song");
  const slideSelect = $("insert-slide");
  const templateSelect = $("insert-template");
  const tempSelect = $("temp-slide-select");
  const tempTemplate = $("temp-slide-template");
  const keep = (node, fallback = "") => [...node.options].some((o) => o.value === node.value)
    ? node.value
    : fallback;
  const previousSong = keep(songSelect, preset.refId || songs[0]?.id || "");
  const previousSlide = keep(slideSelect, preset.refId || slides[0]?.id || "");
  const previousTemplate = keep(templateSelect, templates[0]?.id || "");
  const previousTemp = keep(tempSelect, slides[0]?.id || "");
  const previousTempTemplate = keep(tempTemplate, templates[0]?.id || "");

  songSelect.textContent = "";
  songs.forEach((song) => {
    songSelect.append(new Option(
      `${song.title}${song.artist ? " · " + song.artist : ""}`,
      song.id,
    ));
  });
  if (!songs.length) songSelect.append(new Option("音乐库为空，请先上传", ""));
  if (songs.length) songSelect.value = previousSong;

  slideSelect.textContent = "";
  slides.forEach((slide) => {
    slideSelect.append(new Option(
      `${slide.name} · ${tmplName(slide.templateId)}`,
      slide.id,
    ));
  });
  if (!slides.length) slideSelect.append(new Option("还没有幻灯片页面", ""));
  if (slides.length) slideSelect.value = previousSlide;

  for (const select of [templateSelect, tempTemplate]) {
    select.textContent = "";
    templates.forEach((tmpl) => {
      select.append(new Option(`${tmpl.name} · ${tmpl.desc || ""}`, tmpl.id));
    });
    select.value = select === templateSelect ? previousTemplate : previousTempTemplate;
  }

  tempSelect.textContent = "";
  slides.forEach((slide) => {
    tempSelect.append(new Option(
      `${slide.name} · ${tmplName(slide.templateId)}`,
      slide.id,
    ));
  });
  if (!slides.length) tempSelect.append(new Option("还没有可临时上屏的页面", ""));
  if (slides.length) tempSelect.value = previousTemp;

  if (preset.type === "song" && preset.refId) songSelect.value = preset.refId;
  if (preset.type === "slide" && preset.refId) slideSelect.value = preset.refId;
  const selectedIndex = playlist.items.findIndex((item) => item.id === selectedPlaylistId);
  const defaultPosition = selectedIndex >= 0
    ? selectedIndex + 1
    : playlistCurrentIndex() + 1 || playlist.items.length;
  fillPlaylistPosition(preset.position ?? defaultPosition);
}

async function refreshPlaylist() {
  playlist = await (await fetch("/api/playlist")).json();
  populatePlaylistPickers();
  renderPlaylist();
}

function applyPlaylistSnapshot(next) {
  playlist = next || { version: 2, items: [], auto: playlist.auto };
  if (!playlist.items.some((item) => item.id === selectedPlaylistId)) selectedPlaylistId = null;
  populatePlaylistPickers();
  renderPlaylist();
}

function renderPlaylist() {
  const list = $("playlist-list");
  list.textContent = "";
  const activeIndex = playlistCurrentIndex();
  const nextId = activeIndex >= 0 ? playlist.items[activeIndex + 1]?.id || null : null;
  playlist.items.forEach((item, i) => {
    const row = el("li", "playlist-row");
    row.dataset.id = item.id;
    row.dataset.kind = item.type;
    row.style.setProperty("--i", Math.min(i, 10));
    const asset = playlistAsset(item);
    const isActive = st?.playlist?.activeId === item.id;
    row.classList.toggle("current", isActive);
    row.classList.toggle("next", item.id === nextId);
    row.classList.toggle("selected", item.id === selectedPlaylistId);
    row.classList.toggle("breakaway", isActive && !!st?.playlist?.breakaway);
    row.append(el("span", "pl-num", String(i + 1).padStart(2, "0")));
    row.append(el("span", "pl-kind " + item.type, item.type === "song" ? "音乐" : "幻灯片"));
    const main = el("div", "pl-main");
    main.append(el("div", "pl-title", playlistTitle(item)),
                el("div", "pl-meta", playlistMeta(item)));
    row.append(main);
    if (item.type === "song") {
      const autoBadge = el(
        "button",
        "pl-auto" + (item.autoPlay === false ? " manual" : ""),
        item.autoPlay === false ? "等待播放" : "自动",
      );
      autoBadge.type = "button";
      autoBadge.title = "切换进入此条后是否自动播放";
      autoBadge.onclick = (e) => {
        e.stopPropagation();
        patchPlaylistItem(item.id, { autoPlay: item.autoPlay === false })
          .catch(() => showToast("自动播放设置保存失败"));
      };
      row.append(autoBadge);
    }
    if (item.type === "slide") {
      const wrap = el("label", "pl-duration");
      wrap.append(el("span", null, "停留"));
      const input = el("input", "input");
      input.type = "number";
      input.min = "1";
      input.max = "3600";
      input.placeholder = "手动";
      input.value = item.duration == null ? "" : String(Math.round(item.duration));
      input.onchange = () => {
        const value = input.value.trim();
        const duration = value === ""
          ? null
          : Math.max(1, Math.min(3600, Number(value) || 10));
        input.value = duration == null ? "" : String(Math.round(duration));
        patchPlaylistItem(item.id, { duration }).catch(() => {
          showToast("停留时间保存失败");
        });
      };
      wrap.onclick = (e) => e.stopPropagation();
      wrap.append(input, el("span", null, "秒"));
      row.append(wrap);
    }
    const actions = el("div", "pl-actions");
    const songPlaying = isActive && item.type === "song" && st?.song?.status === "playing";
    const play = el(
      "button",
      "btn btn-ghost btn-sm pl-play",
      item.type === "song" && isActive
        ? (songPlaying ? "暂停" : "播放")
        : (item.type === "song" ? "播放" : "上屏"),
    );
    play.disabled = !asset;
    play.onclick = () => {
      if (st?.playlist?.activeId === item.id && item.type === "song") {
        ws.send({
          type: st?.song?.status === "playing" ? "song.pause" : "song.play",
        });
      } else {
        activatePlaylistItem(item.id);
      }
    };
    if (item.type === "slide") {
      const edit = el("button", "btn btn-ghost btn-sm", "编辑");
      edit.disabled = !asset;
      edit.onclick = (e) => {
        e.stopPropagation();
        if (!asset) return;
        activateTab("slide");
        selectSlide(asset.id);
      };
      actions.append(edit);
    }
    const up = el("button", "btn btn-ghost btn-sm", "↑");
    up.title = "上移";
    up.disabled = i === 0;
    up.onclick = (e) => { e.stopPropagation(); movePlaylistItem(i, -1); };
    const down = el("button", "btn btn-ghost btn-sm", "↓");
    down.title = "下移";
    down.disabled = i === playlist.items.length - 1;
    down.onclick = (e) => { e.stopPropagation(); movePlaylistItem(i, 1); };
    const remove = el("button", "btn btn-ghost btn-sm danger", "移除");
    remove.onclick = async (e) => {
      e.stopPropagation();
      if (isActive && !(await uiDialog({
        title: "移除当前节目",
        body: "该节目当前正在队列中。移除后会退出队列，确定继续吗？",
        okText: "移除",
        danger: true,
      }))) return;
      try {
        await mutatePlaylist(`/api/playlist/items/${item.id}`, { method: "DELETE" });
        showToast("已从播放列表移除");
      } catch {
        showToast("移除失败，请重试");
      }
    };
    actions.append(play, up, down, remove);
    row.append(actions);
    row.onclick = () => {
      selectedPlaylistId = item.id;
      renderPlaylist();
    };
    if (item.type === "slide" && asset) {
      row.ondblclick = () => {
        activateTab("slide");
        selectSlide(asset.id);
      };
    }
    list.append(row);
    const rail = el("div", "pl-insert-after");
    const insert = el("button", null, "＋ 插入到这里");
    insert.type = "button";
    insert.onclick = () => openInsertModal({ position: i + 1 });
    rail.append(insert);
    list.append(rail);
  });
  $("playlist-empty").classList.toggle("hidden", playlist.items.length > 0);
  $("playlist-auto").checked = playlist.auto;
  updatePlaylistActiveState();
}

function updatePlaylistActiveState() {
  const activeId = st?.playlist?.activeId || null;
  const activeIndex = playlistCurrentIndex();
  const nextId = activeIndex >= 0 ? playlist.items[activeIndex + 1]?.id || null : null;
  document.querySelectorAll(".playlist-row").forEach((row) => {
    const isCurrent = row.dataset.id === activeId;
    row.classList.toggle("current", isCurrent);
    row.classList.toggle("playing", isCurrent
      && st?.mode === "song" && st.song.status === "playing");
    row.classList.toggle("next", row.dataset.id === nextId);
    row.classList.toggle("breakaway", row.dataset.id === activeId
      && !!st?.playlist?.breakaway);
    const playButton = row.querySelector(".pl-play");
    if (playButton && isCurrent && row.dataset.kind === "song") {
      playButton.textContent = st?.song?.status === "playing" ? "暂停" : "播放";
    }
  });
  const active = playlist.items.find((item) => item.id === activeId);
  const next = playlist.items.find((item) => item.id === nextId);
  const breaking = st?.playlist?.breakaway || null;
  $("playlist-current-label").textContent = active ? playlistTitle(active) : "未开始";
  $("playlist-current-meta").textContent = active
    ? `${activeIndex + 1}/${playlist.items.length} · ${playlistMeta(active)}`
    : "从任意一项开始";
  $("playlist-next-label").textContent = next ? playlistTitle(next) : "—";
  $("playlist-next-meta").textContent = next
    ? playlistMeta(next)
    : (playlist.items.length ? "已到列表末尾" : "列表为空");
  $("playlist-breakaway").classList.toggle("hidden", !breaking);
  $("playlist-breakaway").classList.toggle("off", !breaking);
  $("playlist-breakaway").textContent = breaking ? `跳出：${breaking.label}` : "临时画面";
  $("playlist-resume").classList.toggle("hidden", !breaking);
  $("playlist-start").disabled = !playlist.items.length;
  $("playlist-stop").disabled = !activeId;
  $("playlist-clear").disabled = !playlist.items.length;
  $("quick-prev").disabled = !playlist.items.length;
  $("quick-next").disabled = !playlist.items.length;
  $("quick-resume").classList.toggle("hidden", !breaking);
  $("quick-play").disabled = !st?.song?.id;
  $("quick-play").textContent = st?.song?.status === "playing" ? "暂停" : "播放";
  let quickTitle = "待命";
  let quickMeta = "未开始播放";
  if (breaking) {
    quickTitle = breaking.label;
    quickMeta = `队列 ${activeIndex + 1}/${playlist.items.length} 已暂停 · 可返回`;
  } else if (active) {
    quickTitle = playlistTitle(active);
    quickMeta = `${activeIndex + 1}/${playlist.items.length} · ${playlistMeta(active)}`;
  } else if (st?.mode === "song" && st.song?.id) {
    quickTitle = st.song.title || "音乐";
    quickMeta = st.song.status === "playing" ? "临时音乐播放中" : "临时音乐已准备";
  } else if (st?.mode === "slide" && st.slide) {
    quickTitle = st.slide.name || "幻灯片";
    quickMeta = "临时上屏中";
  } else if (st?.mode === "lottery") {
    quickTitle = st.lottery?.status === "winner" ? `已抽中：${st.lottery.winner}` : "抽签中";
    quickMeta = "临时画面";
  }
  $("quickbar-title").textContent = quickTitle;
  $("quickbar-meta").textContent = quickMeta;
  $("quick-blackout").textContent = st?.blackout ? "恢复画面" : "熄屏";
  $("quick-blackout").classList.toggle("active", !!st?.blackout);
  $("quick-lottery").textContent = st?.mode === "lottery" && st?.lottery?.status === "rolling"
    ? "停止抽签"
    : "抽签";
  $("quick-timer").textContent = st?.timer?.status === "running" ? "计时中" : "计时";
}

function persistPlaylist() {
  const revision = ++playlistRevision;
  const payload = JSON.stringify({ items: playlist.items, auto: playlist.auto });
  playlistSaveChain = playlistSaveChain.catch(() => {}).then(async () => {
    try {
      const r = await fetch("/api/playlist", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
      if (!r.ok) throw new Error(await r.text());
      const saved = await r.json();
      if (revision === playlistRevision) {
        applyPlaylistSnapshot(saved);
      }
    } catch {
      showToast("导播列表保存失败，请检查连接");
    }
  });
  return playlistSaveChain;
}

async function requestPlaylist(url, options = {}) {
  const response = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

async function mutatePlaylist(url, options = {}, pick = (value) => value) {
  const revision = ++playlistRevision;
  const payload = await requestPlaylist(url, options);
  if (revision === playlistRevision) applyPlaylistSnapshot(pick(payload));
  return payload;
}

async function patchPlaylistItem(itemId, patch) {
  await mutatePlaylist(`/api/playlist/items/${itemId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

function movePlaylistItem(index, step) {
  const target = index + step;
  if (target < 0 || target >= playlist.items.length) return;
  [playlist.items[index], playlist.items[target]] = [playlist.items[target], playlist.items[index]];
  renderPlaylist();
  mutatePlaylist("/api/playlist/order", {
    method: "PUT",
    body: JSON.stringify({ itemIds: playlist.items.map((item) => item.id) }),
  }).catch(() => {
    showToast("排序保存失败，正在重新同步");
    refreshPlaylist();
  });
}

function setInsertType(type) {
  insertType = type === "slide" ? "slide" : "song";
  document.querySelectorAll("[data-insert-type]").forEach((button) => {
    button.classList.toggle("active", button.dataset.insertType === insertType);
  });
  $("insert-music-fields").classList.toggle("hidden", insertType !== "song");
  $("insert-slide-fields").classList.toggle("hidden", insertType !== "slide");
}

function setInsertSlideSource(source) {
  insertSlideSource = source === "existing" ? "existing" : "new";
  document.querySelectorAll("[data-slide-source]").forEach((button) => {
    button.classList.toggle("active", button.dataset.slideSource === insertSlideSource);
  });
  $("insert-slide-new").classList.toggle("hidden", insertSlideSource !== "new");
  $("insert-slide-existing").classList.toggle("hidden", insertSlideSource !== "existing");
}

function openInsertModal(preset = {}) {
  populatePlaylistPickers(preset);
  setInsertType(preset.type || "song");
  setInsertSlideSource(preset.slideSource || "new");
  if (preset.type === "slide" && preset.refId) setInsertSlideSource("existing");
  $("insert-slide-duration").disabled = !$("insert-slide-auto").checked;
  $("insert-msg").textContent = "";
  const mask = $("insert-mask");
  mask.classList.remove("hidden", "closing");
  requestAnimationFrame(() => mask.querySelector("select")?.focus());
}

function closeInsertModal() {
  const mask = $("insert-mask");
  mask.classList.add("closing");
  setTimeout(() => {
    mask.classList.add("hidden");
    mask.classList.remove("closing");
  }, 260);
}

async function submitInsert() {
  const position = Number($("insert-position").value);
  const message = $("insert-msg");
  message.textContent = "";
  const confirm = $("insert-confirm");
  confirm.disabled = true;
  try {
    let saved;
    let createdSlideId = null;
    if (insertType === "song") {
      const refId = $("insert-song").value;
      if (!refId) throw new Error("音乐库为空，请先上传歌曲");
      saved = await mutatePlaylist("/api/playlist/items", {
        method: "POST",
        body: JSON.stringify({
          type: "song",
          refId,
          position,
          autoPlay: $("insert-auto-play").checked,
        }),
      });
    } else {
      const auto = $("insert-slide-auto").checked;
      const duration = auto
        ? Math.max(1, Math.min(3600, Number($("insert-slide-duration").value) || 10))
        : null;
      if (insertSlideSource === "new") {
        const result = await mutatePlaylist("/api/playlist/pages", {
          method: "POST",
          body: JSON.stringify({
            templateId: $("insert-template").value,
            position,
            duration,
          }),
        }, (value) => value.playlist);
        saved = result.playlist;
        createdSlideId = result.slide?.id || null;
        await refreshSlides();
      } else {
        const refId = $("insert-slide").value;
        if (!refId) throw new Error("还没有可插入的幻灯片页面");
        saved = await mutatePlaylist("/api/playlist/items", {
          method: "POST",
          body: JSON.stringify({ type: "slide", refId, position, duration }),
        });
      }
    }
    const inserted = saved.items[position];
    selectedPlaylistId = inserted?.id || null;
    renderPlaylist();
    if (createdSlideId) {
      selectedId = createdSlideId;
      renderSlideList();
    }
    closeInsertModal();
    showToast(createdSlideId ? "页面已创建并插入，可点「编辑」继续修改" : "已插入播放列表");
  } catch (error) {
    message.textContent = error.message || "插入失败，请重试";
  } finally {
    confirm.disabled = false;
  }
}

function openTempSlideModal() {
  populatePlaylistPickers();
  const mask = $("temp-slide-mask");
  mask.classList.remove("hidden", "closing");
}

function closeTempSlideModal() {
  const mask = $("temp-slide-mask");
  mask.classList.add("closing");
  setTimeout(() => {
    mask.classList.add("hidden");
    mask.classList.remove("closing");
  }, 260);
}

function sendTempSlide(slideId) {
  if (!slideId) return;
  ws.send({
    type: "stage.tempSlide",
    slideId,
    keepAudio: $("temp-slide-keep-audio").checked,
  });
  closeTempSlideModal();
}

function editPlaylistSlide(item) {
  const asset = playlistAsset(item);
  if (!asset) return;
  selectedPlaylistId = item.id;
  activateTab("slide");
  selectSlide(asset.id);
}

async function activatePlaylistItem(itemId) {
  ws.send({ type: "playlist.activate", itemId });
}

// ---------- 歌曲 ----------
function songRow(song) {
  const li = el("li", "song-row");
  li.dataset.id = song.id;
  const info = el("div", "song-info");
  if (song.cover) {
    const img = el("img", "song-cover");
    img.src = `/media/covers/${song.cover}`;
    img.alt = "";
    info.append(img);
  }
  const texts = el("div", "song-texts");
  texts.append(el("div", "song-title", song.title),
               el("div", "song-artist", song.artist || "未知歌手"));
  info.append(texts);
  const act = el("div", "song-actions");
  const playBtn = el("button", "btn btn-ghost btn-sm", "载入");
  const queueBtn = el("button", "btn btn-ghost btn-sm", "＋ 队列");
  const delBtn = el("button", "btn btn-ghost btn-sm danger song-del", "删除");
  playBtn.onclick = () => ws.send({ type: "song.select", id: song.id }); // 点歌只替换到播放槽位，不直接开播
  queueBtn.onclick = () => openInsertModal({ type: "song", refId: song.id });
  delBtn.onclick = async () => {
    if (!(await uiDialog({ title: "删除歌曲", body: `确定删除「${song.title}」吗？\n删除后不可恢复。`, okText: "删除", danger: true }))) return;
    li.classList.add("row-leave"); // 先滑出，再真删
    setTimeout(async () => {
      await fetch(`/api/songs/${song.id}`, { method: "DELETE" });
      await refreshSongs();
    }, 270);
  };
  act.append(playBtn, queueBtn);
  li.append(info, act, delBtn);
  return li;
}

function renderSongList() {
  const ul = $("song-list");
  ul.textContent = "";
  songs.forEach((s, i) => {
    const row = songRow(s);
    row.style.setProperty("--i", Math.min(i, 10)); // 逐行弹入延迟（上限防长列表拖沓）
    if (st && st.song.id === s.id) row.classList.add("current");
    ul.append(row);
  });
  $("song-empty").classList.toggle("hidden", songs.length > 0);
}

// ---------- 添加歌曲弹窗 ----------
function openSongModal() {
  const mask = $("song-modal-mask");
  mask.classList.remove("closing", "hidden");
  $("song-form-msg").textContent = "";
  $("f-audio").value = "";
  $("f-cover").value = "";
  $("f-lyric-add").value = "";
  $("f-title").value = "";
  $("f-artist").value = "";
  $("f-audio-name").textContent = "未选择";
  $("f-cover-name").textContent = "未选择";
  $("f-lyric-add-name").textContent = "未选择";
  $("song-modal-mask").classList.remove("hidden");
}

function closeSongModal() {
  const mask = $("song-modal-mask");
  if (mask.classList.contains("hidden")) return;
  mask.classList.add("closing");
  setTimeout(() => {
    mask.classList.add("hidden");
    mask.classList.remove("closing");
  }, 260);
}

$("btn-add-song").onclick = openSongModal;
$("modal-close").onclick = closeSongModal;
$("modal-cancel").onclick = closeSongModal;
$("song-modal-mask").addEventListener("click", (e) => {
  if (e.target === $("song-modal-mask")) closeSongModal();
});
$("f-audio").addEventListener("change", () => {
  $("f-audio-name").textContent = $("f-audio").files[0]?.name || "未选择";
});
$("f-cover").addEventListener("change", () => {
  $("f-cover-name").textContent = $("f-cover").files[0]?.name || "未选择";
});
$("f-lyric-add").addEventListener("change", () => {
  $("f-lyric-add-name").textContent = $("f-lyric-add").files[0]?.name || "未选择";
});

$("modal-save").onclick = async () => {
  const audioFile = $("f-audio").files[0];
  if (!audioFile) {
    $("song-form-msg").textContent = "请选择音频文件（必填）";
    return;
  }
  const fd = new FormData();
  fd.append("file", audioFile);
  if ($("f-cover").files[0]) fd.append("cover", $("f-cover").files[0]);
  if ($("f-lyric-add").files[0]) fd.append("lyric", $("f-lyric-add").files[0]);
  const title = $("f-title").value.trim();
  const artist = $("f-artist").value.trim();
  if (title) fd.append("title", title);
  if (artist) fd.append("artist", artist);
  const save = $("modal-save");
  save.disabled = true;
  save.textContent = "上传中…";
  try {
    const r = await fetch("/api/songs/upload", { method: "POST", body: fd });
    if (!r.ok) { $("song-form-msg").textContent = await r.text(); return; }
    closeSongModal();
    await refreshSongs();
  } finally {
    save.disabled = false;
    save.textContent = "保存并添加";
  }
};

// ---------- 幻灯片 ----------
function tmplName(tid) {
  const t = templates.find((x) => x.id === tid);
  return t ? t.name : tid;
}

function slotPreview(templateId, slots) {
  const t = templates.find((x) => x.id === templateId);
  if (!t || !t.slots[0]) return "";
  const first = t.slots[0];
  const v = slots[first.key];
  if (first.type === "list") return Array.isArray(v) ? `${v.length} 项` : "";
  return String(v ?? "").replace(/\s+/g, " ").slice(0, 14);
}

function renderTemplatePicker() {
  const box = $("template-picker");
  box.textContent = "";
  for (const t of templates) {
    const card = el("div", "template-card");
    card.append(el("div", "template-name", t.name),
                el("div", "template-desc", t.desc || ""),
                el("div", "template-slots", t.slots.map((s) => s.label).join(" · ")));
    card.onclick = async () => {
      const r = await fetch("/api/slides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ templateId: t.id }),
      });
      if (!r.ok) { uiDialog({ title: "提示", body: "新建失败，请重试", okText: "知道了", cancel: false }); return; }
      const slide = await r.json();
      closeTemplatePicker();
      await refreshSlides();
      selectSlide(slide.id);
    };
    box.append(card);
  }
}

function openTemplatePicker() {
  const picker = $("template-picker");
  clearTimeout(pickerTimer);
  if (picker.classList.contains("hidden")) {
    picker.classList.remove("hidden", "closing", "opening");
    void picker.offsetWidth;
    picker.classList.add("opening");
    $("btn-new-slide").textContent = "收起";
  } else {
    closeTemplatePicker();
  }
}

function closeTemplatePicker() {
  const picker = $("template-picker");
  if (picker.classList.contains("hidden")) return;
  clearTimeout(pickerTimer);
  picker.classList.remove("opening");
  picker.classList.add("closing");
  $("btn-new-slide").textContent = "＋ 新建";
  const delay = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 180;
  pickerTimer = setTimeout(() => {
    picker.classList.add("hidden");
    picker.classList.remove("closing");
  }, delay);
}

function renderSlideList() {
  const ul = $("slide-list");
  ul.textContent = "";
  slides.forEach((s, i) => {
    const li = el("li", "slide-row");
    li.style.setProperty("--i", Math.min(i, 10)); // 逐行弹入延迟
    li.dataset.id = s.id;
    li.classList.toggle("selected", s.id === selectedId); // 选中项淡金底 + 金描边
    const pv = slotPreview(s.templateId, s.slots);
    const meta = `${tmplName(s.templateId)}${pv ? " · " + pv : ""}`;
    const onAir = !!(st && st.mode === "slide" && st.slide && st.slide.id === s.id);
    const head = el("div", "slide-row-head");
    const name = el("div", "slide-name", s.name);
    name.title = s.name;
    head.append(name);
    if (onAir) head.append(el("span", "on-air-tag", "大屏中"));
    const right = el("div", "slide-row-actions");
    const queueBtn = el("button", "btn btn-ghost btn-sm slide-go", "＋ 队列");
    queueBtn.title = "加入导播播放列表";
    queueBtn.onclick = (e) => {
      e.stopPropagation();
      openInsertModal({ type: "slide", refId: s.id, slideSource: "existing" });
    };
    right.append(queueBtn);
    if (!onAir) {
      const goBtn = el("button", "btn btn-ghost btn-sm slide-go", "临时上屏");
      goBtn.onclick = (e) => {
        e.stopPropagation();
        applySlide(s.id);
      };
      right.append(goBtn);
    }
    const delBtn = el("button", "btn btn-ghost btn-sm danger slide-del", "删除");
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!(await uiDialog({ title: "删除幻灯片", body: `确定删除「${s.name}」吗？\n删除后不可恢复。`, okText: "删除", danger: true }))) return;
      li.classList.add("row-leave"); // 先滑出，再真删
      setTimeout(async () => {
        await fetch(`/api/slides/${s.id}`, { method: "DELETE" });
        if (selectedId === s.id) {
          selectedId = null;
          showEditorEmpty();
        }
        await refreshSlides();
      }, 270);
    };
    right.append(delBtn);
    const foot = el("div", "slide-row-foot");
    foot.append(el("div", "slide-meta", meta), right);
    li.append(head, foot);
    li.onclick = () => selectSlide(s.id);
    ul.append(li);
  });
  lastOnAirId = (st && st.mode === "slide" && st.slide && st.slide.id) || null;
  $("slide-empty").classList.toggle("hidden", slides.length > 0);
  updateStageStatus();
}

function selectSlide(id) {
  selectedId = id;
  renderSlideList(); // 立即应用选中高亮（金色标识）
  openEditor(id);
  setPreviewSlide(id);
}

function applySlide(id) {
  if (!id) return;
  if (selectedId !== id) selectSlide(id); // 临时上屏同时选中对应页面，避免编辑区停在上一张
  ws.send({ type: "slide.apply", slideId: id });
}

function showEditorEmpty() {
  const box = $("editor");
  box.classList.add("empty");
  box.textContent = "";
  box.append(el("p", "empty-hint", "点击左侧幻灯片开始编辑（不会改变大屏）；编辑好后点「临时上屏」。"));
  box.classList.remove("pop");
  void box.offsetWidth;
  box.classList.add("pop");
  editApplyBtn = null;
  editProgWrap = null;
  progRowsRef = null;
  $("editing-badge").classList.add("hidden");
}

function openEditor(id) {
  const slide = slides.find((s) => s.id === id);
  const tmpl = templates.find((t) => t.id === slide?.templateId);
  if (!slide || !tmpl) return false; // 数据未就绪（首次连接时），稍后由 onState/init 补开
  const box = $("editor");
  box.classList.remove("empty");
  box.textContent = "";
  box.classList.remove("pop");
  void box.offsetWidth;
  box.classList.add("pop"); // 打开编辑区：淡入上浮
  progRowsRef = null;
  const onAir = !!(st && st.mode === "slide" && st.slide && st.slide.id === id);

  // 名称
  const nameField = el("div", "field");
  nameField.append(el("label", "field-label", "名称"));
  const nameInput = el("input", "input");
  nameInput.value = slide.name;
  nameInput.oninput = debounce(() => {
    const v = nameInput.value.trim();
    if (!v) return;
    ws.send({ type: "slide.update", slideId: id, name: v });
    const cur = slides.find((s) => s.id === id);
    if (cur) {
      cur.name = v;
      renderSlideList();
      renderPlaylist();
      populatePreviewOptions(previewId);
      if (previewId === id) sendPreview();
    }
  }, 200);
  nameField.append(nameInput);
  box.append(nameField);

  // 槽位（修改即时保存；选中即上屏，所以同时同步大屏）
  for (const slot of tmpl.slots) {
    const field = el("div", "field");
    field.append(el("label", "field-label", slot.label));
    if (slot.type === "list") {
      const rowsBox = el("div", "list-rows");
      const items = Array.isArray(slide.slots[slot.key]) ? [...slide.slots[slot.key]] : [];
      const commit = debounce(() => {
        commitSlots(id, { ...(slides.find((s) => s.id === id)?.slots || {}),
                          [slot.key]: items.filter((x) => x.trim() !== "") });
      }, 200);
      const renderRows = () => {
        rowsBox.textContent = "";
        items.forEach((val, i) => {
          const row = el("div", "list-row");
          const input = el("input", "input");
          input.value = val;
          input.oninput = () => { items[i] = input.value; commit(); };
          const del = el("button", "btn btn-ghost btn-sm danger", "删除");
          del.onclick = () => { items.splice(i, 1); renderRows(); commit(); };
          row.append(input, del);
          rowsBox.append(row);
        });
        const add = el("button", "btn btn-ghost btn-sm", "＋ 添加一行");
        add.onclick = () => { items.push(""); renderRows(); };
        rowsBox.append(add);
      };
      renderRows();
      field.append(rowsBox);
    } else {
      const input = slot.type === "textarea" ? el("textarea", "input textarea") : el("input", "input");
      input.value = slide.slots[slot.key] ?? "";
      input.oninput = debounce(() => {
        commitSlots(id, { ...(slides.find((s) => s.id === id)?.slots || {}),
                          [slot.key]: input.value });
      }, 200);
      field.append(input);
    }
    box.append(field);
  }

  if (!tmpl.slots.length) {
    // 无内容模板（如时钟）：编辑区只显示名称
    const hint = el("p", "editor-hint", "此模板无内容可编辑");
    box.append(hint);
  }

  // 操作区：上屏（大按钮）＋ 复制 ＋ 删除
  const actions = el("div", "editor-actions");
  const applyBtn = el("button", "btn btn-red", onAir ? "正在大屏" : "临时上屏");
  applyBtn.disabled = onAir;
  applyBtn.onclick = () => applySlide(id);
  editApplyBtn = applyBtn;
  actions.append(applyBtn);

  const previewBtn = el("button", "btn btn-ghost", "彩排预演");
  previewBtn.onclick = () => setPreviewSlide(id, true);
  actions.append(previewBtn);

  const queueBtn = el("button", "btn btn-ghost", "加入导播列表");
  queueBtn.onclick = () => openInsertModal({
    type: "slide", refId: id, slideSource: "existing",
  });
  actions.append(queueBtn);

  const dupBtn = el("button", "btn btn-ghost", "复制为新幻灯片");
  dupBtn.onclick = async () => {
    const r = await fetch(`/api/slides/${id}/duplicate`, { method: "POST" });
    if (!r.ok) return;
    const dup = await r.json();
    await refreshSlides();
    selectSlide(dup.id);
  };
  actions.append(dupBtn);

  const delBtn = el("button", "btn btn-ghost danger", "删除");
  delBtn.onclick = async () => {
    if (!(await uiDialog({ title: "删除幻灯片", body: `确定删除「${slide.name}」吗？\n删除后不可恢复。`, okText: "删除", danger: true }))) return;
    await fetch(`/api/slides/${id}`, { method: "DELETE" });
    await refreshSlides();
    if (!slides.some((s) => s.id === id)) {
      selectedId = null;
      showEditorEmpty();
    }
  };
  actions.append(delBtn);
  box.append(actions);

  // 节目单高亮控制（仅当这张正在大屏时可操作）
  if (tmpl.id === "program") {
    const wrap = el("div", "prog-ctrl");
    const head = el("div", "field-label", "当前节目高亮（点击行直接高亮）");
    const rowsBox = el("div", "prog-rows");
    const items = slide.slots.programs || [];
    items.forEach((p, i) => {
      const row = el("button", "prog-row", p);
      row.dataset.i = i;
      row.onclick = () => ws.send({ type: "slide.highlight", index: i });
      rowsBox.append(row);
    });
    const btns = el("div", "row");
    const nextBtn = el("button", "btn btn-ghost btn-sm", "下移一行");
    nextBtn.onclick = () => {
      const cur = (st && st.slide && st.slide.highlight) ?? -1;
      const n = items.length;
      ws.send({ type: "slide.highlight", index: n ? (cur + 1) % n : -1 });
    };
    const clearBtn = el("button", "btn btn-ghost btn-sm", "清除高亮");
    clearBtn.onclick = () => ws.send({ type: "slide.highlight", index: -1 });
    btns.append(nextBtn, clearBtn);
    wrap.append(head, rowsBox, btns);
    progRowsRef = rowsBox;
    editProgWrap = wrap;
    box.append(wrap);
  }

  updateEditorState();
  return true;
}

function commitSlots(id, slots) {
  const cur = slides.find((s) => s.id === id);
  if (!cur) return;
  ws.send({ type: "slide.update", slideId: id, slots });
  cur.slots = slots;
  if (cur.templateId === "program") rebuildProgRows(cur.slots.programs || []);
  if (previewId === id) sendPreview();
}

function rebuildProgRows(items) {
  if (!progRowsRef) return;
  progRowsRef.textContent = "";
  items.forEach((p, i) => {
    const row = el("button", "prog-row", p);
    row.dataset.i = i;
    row.onclick = () => ws.send({ type: "slide.highlight", index: i });
    progRowsRef.append(row);
  });
  updateProgHighlight();
}

// ---------- 状态应用（不重建编辑区，避免输入失焦） ----------
function onState(reason, s) {
  st = s;
  syncTimerState(reason, s.timer);
  updateStageStatus();
  renderLottery();
  if (typeof s.playlist?.auto === "boolean" &&
      document.activeElement !== $("playlist-auto")) {
    playlist.auto = s.playlist.auto;
    $("playlist-auto").checked = playlist.auto;
  }
  updatePlaylistActiveState();
  if (reason === "lottery") refreshLottery(false).catch(() => {});
  if (reason === "restore" && slides.length) {
    populatePreviewOptions(previewId || s.slide?.id);
    sendPreview();
  }

  // 播放器
  const playing = s.song.status === "playing";
  $("player").classList.toggle("is-playing", playing);
  const btn = $("btn-play");
  btn.textContent = s.song.id ? (playing ? "暂停" : "播放") : "播放";
  btn.disabled = !s.song.id;
  const titleTxt = s.song.title || "未选择";
  const artistTxt = s.song.artist || "";
  if ($("now-title").textContent !== titleTxt) { // 仅歌名变化时弹入
    $("now-title").textContent = titleTxt;
    $("now-title").classList.remove("txt-pop");
    void $("now-title").offsetWidth;
    $("now-title").classList.add("txt-pop");
  }
  if ($("now-artist").textContent !== artistTxt) {
    $("now-artist").textContent = artistTxt;
    $("now-artist").classList.remove("txt-pop");
    void $("now-artist").offsetWidth;
    $("now-artist").classList.add("txt-pop");
  }
  $("now-t").textContent = fmt(s.song.position);
  $("total-t").textContent = fmt(s.song.duration);
  const d = s.song.duration || 0;
  $("seek-slider").classList.toggle("disabled", !(d > 0));
  if (!seekDrag && d > 0) seekSlider.set(s.song.position / d);
  if (!volDrag) volumeSlider.set(s.song.volume);

  // 歌曲列表当前项
  document.querySelectorAll(".song-row").forEach((r) =>
    r.classList.toggle("current", r.dataset.id === s.song.id));

  // 幻灯片：编辑与上屏解耦；上屏键（mode+id，播放音乐时不算上屏）变化时重建列表，避免频繁广播打断悬停
  const onAirKey = (s.mode === "slide" && s.slide && s.slide.id) || null;
  if (onAirKey !== lastOnAirId) renderSlideList();
  if (!autoOpened && s.slide && selectedId === null) {
    if (openEditor(s.slide.id) === true) {
      selectedId = s.slide.id;
      autoOpened = true;
      renderSlideList();
      updateEditorState();
    }
  } else {
    updateEditorState();
  }
}

function updateEditorState() {
  if (!selectedId) {
    $("editing-badge").classList.add("hidden");
    return;
  }
  const onAir = !!(st && st.mode === "slide" && st.slide && st.slide.id === selectedId);
  const badge = $("editing-badge");
  badge.classList.remove("hidden");
  badge.textContent = onAir ? "正在大屏 · 修改实时同步" : "未上屏 · 修改已保存";
  badge.classList.toggle("off", !onAir);
  if (editApplyBtn) {
    editApplyBtn.disabled = onAir;
    editApplyBtn.textContent = onAir ? "正在大屏" : "临时上屏";
  }
  if (editProgWrap) editProgWrap.classList.toggle("hidden", !onAir);
  updateProgHighlight();
}

function updateProgHighlight() {
  if (!progRowsRef || !selectedId || !(st && st.slide && st.slide.id === selectedId)) return;
  const hl = st.slide.highlight ?? -1;
  [...progRowsRef.children].forEach((r, i) => r.classList.toggle("current", i === hl));
}

// ---------- 事件 ----------
const tabButtons = [...document.querySelectorAll(".tab")];
const tabGlider = document.querySelector(".tab-glider");

function moveTabGlider(tab, animate = true, pulse = true) {
  if (!tab || !tabGlider) return;
  const bar = tab.parentElement.getBoundingClientRect();
  const hit = tab.getBoundingClientRect();
  if (!animate) tabGlider.classList.add("no-transition");
  tabGlider.style.width = `${hit.width}px`;
  tabGlider.style.transform = `translateX(${hit.left - bar.left}px)`;
  tabGlider.classList.add("ready");
  if (pulse) {
    tab.classList.add("switching");
    setTimeout(() => tab.classList.remove("switching"), 320);
  }
  if (!animate) {
    requestAnimationFrame(() => tabGlider.classList.remove("no-transition"));
  }
}

function activateTab(name) {
  const tab = tabButtons.find((b) => b.dataset.tab === name);
  if (!tab) return;
  tabButtons.forEach((x) => x.classList.toggle("active", x === tab));
  document.querySelectorAll(".tab-panel").forEach((p) =>
    p.classList.toggle("active", p.id === "tab-" + name));
  moveTabGlider(tab);
  if (name === "live") requestAnimationFrame(sendPreview);
}

tabButtons.forEach((b) => { b.onclick = () => activateTab(b.dataset.tab); });
moveTabGlider(document.querySelector(".tab.active"), false);
window.addEventListener("resize", () => moveTabGlider(document.querySelector(".tab.active"), false, false));

// ---------- 现场快捷键 ----------
$("stage-prev").onclick = () => ws.send({ type: "stage.prev" });
$("stage-next").onclick = () => ws.send({ type: "stage.next" });
$("stage-standby").onclick = () => ws.send({ type: "stage.standby" });
$("stage-blackout").onclick = () => {
  ws.send({ type: "stage.blackout", on: !st?.blackout });
};

document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.repeat) return;
  const target = e.target;
  const modalOpen = !$("song-modal-mask").classList.contains("hidden")
      || !$("ui-mask").classList.contains("hidden")
      || !$("insert-mask").classList.contains("hidden")
      || !$("temp-slide-mask").classList.contains("hidden");
  if (modalOpen) {
    if (e.key === "Escape") {
      if (!$("insert-mask").classList.contains("hidden")) closeInsertModal();
      if (!$("temp-slide-mask").classList.contains("hidden")) closeTempSlideModal();
      e.preventDefault();
    }
    return;
  }
  if (target instanceof HTMLElement &&
      (target.matches("input, textarea, select") || target.isContentEditable)) return;
  if (e.altKey && e.key === "ArrowLeft") {
    e.preventDefault();
    ws.send({ type: "stage.prev" });
  } else if (e.altKey && e.key === "ArrowRight") {
    e.preventDefault();
    ws.send({ type: "stage.next" });
  } else if (e.altKey && e.key.toLowerCase() === "b") {
    e.preventDefault();
    ws.send({ type: "stage.blackout", on: !st?.blackout });
  } else if (e.altKey && e.key.toLowerCase() === "r") {
    e.preventDefault();
    if (st?.playlist?.breakaway) ws.send({ type: "stage.resume" });
  } else if (e.altKey && e.key.toLowerCase() === "t") {
    e.preventDefault();
    openTempSlideModal();
  } else if (e.altKey && e.key.toLowerCase() === "l") {
    e.preventDefault();
    $("quick-lottery").click();
  } else if (e.key === "Escape") {
    e.preventDefault();
    ws.send({ type: "stage.standby" });
  }
});

// ---------- 计时 ----------
function setTimerDuration(seconds) {
  const value = Math.max(1, Math.min(86400, Math.round(Number(seconds) || 300)));
  $("timer-duration").value = String(value);
  ws.send({ type: "timer.set", duration: value });
}

document.querySelectorAll("[data-duration]").forEach((btn) => {
  btn.onclick = () => setTimerDuration(Number(btn.dataset.duration));
});
$("timer-set").onclick = () => setTimerDuration($("timer-duration").value);
$("timer-duration").addEventListener("keydown", (e) => {
  if (e.key === "Enter") setTimerDuration($("timer-duration").value);
});
$("timer-start").onclick = () => {
  if (st?.timer?.status === "paused") {
    ws.send({ type: "timer.start" });
  } else {
    ws.send({ type: "timer.start", duration: Math.max(1, Number($("timer-duration").value) || 300) });
  }
};
$("timer-pause").onclick = () => ws.send({ type: "timer.pause" });
$("timer-reset").onclick = () => ws.send({ type: "timer.reset" });
setInterval(renderTimer, 200);

// ---------- 抽签 ----------
$("lottery-save").onclick = () => saveLottery();
$("lottery-draw").onclick = handleLotteryDraw;
$("lottery-close").onclick = () => ws.send({ type: "lottery.close" });
$("lottery-reset").onclick = async () => {
  if (!(await uiDialog({
    title: "清空抽取记录",
    body: "名单会保留，但所有人都会重新进入待抽池。确定继续吗？",
    okText: "清空记录",
    danger: true,
  }))) return;
  const r = await fetch("/api/lottery/reset", { method: "POST" });
  if (r.ok) {
    lotteryData = await r.json();
    setLotteryMessage("已清空抽取记录", true);
    renderLottery();
  }
};

// ---------- 预演 ----------
$("preview-slide").onchange = () => setPreviewSlide($("preview-slide").value || null);
$("preview-apply").onclick = () => {
  if (previewId) ws.send({ type: "slide.apply", slideId: previewId });
};
$("preview-refresh").onclick = () => {
  previewReady = false;
  previewSentKey = "";
  $("preview-frame").src = `/display?preview=1&t=${Date.now()}`;
};

// ---------- 导播列表 ----------
$("playlist-start").onclick = () => {
  if (!playlist.items.length) return;
  ws.send({ type: "playlist.activate", itemId: playlist.items[0].id });
};
$("playlist-stop").onclick = () => ws.send({ type: "playlist.stop" });
$("playlist-resume").onclick = () => ws.send({ type: "stage.resume" });
$("playlist-insert").onclick = () => openInsertModal();
$("playlist-temp-slide").onclick = openTempSlideModal;
$("playlist-auto").onchange = () => {
  playlist.auto = $("playlist-auto").checked;
  persistPlaylist();
};
$("playlist-clear").onclick = async () => {
  if (!playlist.items.length) return;
  if (!(await uiDialog({
    title: "清空导播列表",
    body: "只会移除列表中的编排，不会删除歌曲或幻灯片。确定继续吗？",
    okText: "清空列表",
    danger: true,
  }))) return;
  playlist.items = [];
  renderPlaylist();
  persistPlaylist();
};

document.querySelectorAll("[data-insert-type]").forEach((button) => {
  button.onclick = () => setInsertType(button.dataset.insertType);
});
document.querySelectorAll("[data-slide-source]").forEach((button) => {
  button.onclick = () => setInsertSlideSource(button.dataset.slideSource);
});
$("insert-slide-auto").onchange = () => {
  $("insert-slide-duration").disabled = !$("insert-slide-auto").checked;
};
$("insert-close").onclick = closeInsertModal;
$("insert-cancel").onclick = closeInsertModal;
$("insert-mask").addEventListener("click", (e) => {
  if (e.target === $("insert-mask")) closeInsertModal();
});
$("insert-confirm").onclick = submitInsert;

$("temp-slide-close").onclick = closeTempSlideModal;
$("temp-slide-cancel").onclick = closeTempSlideModal;
$("temp-slide-mask").addEventListener("click", (e) => {
  if (e.target === $("temp-slide-mask")) closeTempSlideModal();
});
$("temp-slide-apply").onclick = () => sendTempSlide($("temp-slide-select").value);
$("temp-slide-create").onclick = async () => {
  const button = $("temp-slide-create");
  button.disabled = true;
  try {
    const response = await fetch("/api/slides", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ templateId: $("temp-slide-template").value }),
    });
    if (!response.ok) throw new Error(await response.text());
    const slide = await response.json();
    await refreshSlides();
    sendTempSlide(slide.id);
  } catch {
    showToast("临时页面创建失败");
  } finally {
    button.disabled = false;
  }
};

$("quick-prev").onclick = () => ws.send({ type: "stage.prev" });
$("quick-next").onclick = () => ws.send({ type: "stage.next" });
$("quick-resume").onclick = () => ws.send({ type: "stage.resume" });
$("quick-play").onclick = () => {
  if (!st?.song?.id) return;
  ws.send({ type: st.song.status === "playing" ? "song.pause" : "song.play" });
};
$("quick-temp-slide").onclick = openTempSlideModal;
$("quick-blackout").onclick = () => ws.send({ type: "stage.blackout", on: !st?.blackout });
$("quick-standby").onclick = () => ws.send({ type: "stage.standby" });
$("quick-timer").onclick = () => {
  activateTab("live");
  $("timer-clock").scrollIntoView({ behavior: "smooth", block: "center" });
};
$("quick-lottery").onclick = () => {
  activateTab("live");
  if (st?.mode === "lottery" && st.lottery?.status === "rolling") {
    ws.send({ type: "lottery.stop" });
    return;
  }
  if (lotteryData.remaining.length) {
    ws.send({ type: "lottery.start", keepAudio: true });
  } else {
    $("lottery-draw").scrollIntoView({ behavior: "smooth", block: "center" });
    showToast("没有可抽取的名单，请先保存名单");
  }
};

$("btn-new-slide").onclick = openTemplatePicker;

$("btn-play").onclick = () => {
  if (!st || !st.song.id) return;
  ws.send({ type: st.song.status === "playing" ? "song.pause" : "song.play" });
};

const seekSlider = bindSlider($("seek-slider"), {
  onInput: (p) => {
    seekDrag = true;
    // 拖动中分秒跟着走，不等服务端回传
    const d = (st && st.song.duration) || 0;
    if (d > 0) $("now-t").textContent = fmt(p * d);
  },
  onChange: (p) => {
    seekDrag = false;
    const d = (st && st.song.duration) || 0;
    if (!d) return;
    ws.send({ type: "song.seek", t: p * d });
  },
});

const volumeSlider = bindSlider($("volume-slider"), {
  onInput: (p) => {
    volDrag = true;
    const v = Math.min(1, Math.max(0, p));
    const now = performance.now();
    if (!volumeLastSend || now - volumeLastSend > 60) { // 节流：60ms 至多一条
      volumeLastSend = now;
      ws.send({ type: "song.volume", v });
    }
  },
  onChange: (p) => {
    volDrag = false;
    // 补发最终值：节流可能吞掉了最后一次移动
    ws.send({ type: "song.volume", v: Math.min(1, Math.max(0, p)) });
  },
});

// ---------- 幻灯片 ----------
async function init() {
  const [t, sl, so, lot, pl] = await Promise.all([
    fetch("/api/templates").then((r) => r.json()),
    fetch("/api/slides").then((r) => r.json()),
    fetch("/api/songs").then((r) => r.json()),
    fetch("/api/lottery").then((r) => r.json()),
    fetch("/api/playlist").then((r) => r.json()),
  ]);
  templates = t;
  slides = sl;
  songs = so;
  lotteryData = lot;
  playlist = pl;
  $("lottery-names").value = lotteryData.participants.join("\n");
  renderTemplatePicker();
  renderSlideList();
  renderSongList();
  populatePlaylistPickers();
  renderPlaylist();
  renderLottery();
  populatePreviewOptions(st?.slide?.id || selectedId);
  sendPreview();
  updateStageStatus();
  renderTimer();
  // 首次加载：跟随正在大屏的幻灯片打开编辑区（数据未就绪时可重试）
  if (!autoOpened && st && st.slide && selectedId === null) {
    if (openEditor(st.slide.id) === true) {
      selectedId = st.slide.id;
      autoOpened = true;
      renderSlideList();
      updateEditorState();
    }
  }
}

const ws = connectWs({
  role: "admin",
  onState,
  onStatus: (s) => {
    const c = $("conn");
    c.textContent = s === "connected" ? "已连接" : "重连中…";
    c.classList.toggle("ok", s === "connected");
  },
});

init();
