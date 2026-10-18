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
    ? (asset.artist || "未知歌手")
    : tmplName(asset.templateId);
}

function populatePlaylistSource() {
  const select = $("playlist-source");
  const previous = select.value;
  select.textContent = "";
  const slideGroup = el("optgroup");
  slideGroup.label = "幻灯片";
  for (const s of slides) {
    slideGroup.append(new Option(`${s.name} · ${tmplName(s.templateId)}`, `slide:${s.id}`));
  }
  const songGroup = el("optgroup");
  songGroup.label = "音乐";
  for (const s of songs) {
    songGroup.append(new Option(`${s.title}${s.artist ? " · " + s.artist : ""}`, `song:${s.id}`));
  }
  if (slides.length) select.append(slideGroup);
  if (songs.length) select.append(songGroup);
  if (!slides.length && !songs.length) select.append(new Option("暂无可加入的内容", ""));
  if ([...select.options].some((o) => o.value === previous)) select.value = previous;
  updatePlaylistSourceState();
}

async function refreshPlaylist() {
  playlist = await (await fetch("/api/playlist")).json();
  populatePlaylistSource();
  renderPlaylist();
}

function updatePlaylistSourceState() {
  const isSong = $("playlist-source").value.startsWith("song:");
  $("playlist-slide-duration").disabled = isSong;
  $("playlist-slide-duration").parentElement.classList.toggle("disabled", isSong);
  $("playlist-add").disabled = !$("playlist-source").value;
}

function renderPlaylist() {
  const list = $("playlist-list");
  list.textContent = "";
  playlist.items.forEach((item, i) => {
    const row = el("li", "playlist-row");
    row.dataset.id = item.id;
    row.style.setProperty("--i", Math.min(i, 10));
    const asset = playlistAsset(item);
    row.append(el("span", "pl-num", String(i + 1).padStart(2, "0")));
    row.append(el("span", "pl-kind " + item.type, item.type === "song" ? "音乐" : "幻灯片"));
    const main = el("div", "pl-main");
    main.append(el("div", "pl-title", playlistTitle(item)),
                el("div", "pl-meta", playlistMeta(item)));
    row.append(main);
    if (item.type === "slide") {
      const wrap = el("label", "pl-duration");
      wrap.append(el("span", null, "停留"));
      const input = el("input", "input");
      input.type = "number";
      input.min = "1";
      input.max = "3600";
      input.value = String(Math.round(item.duration || 10));
      input.onchange = () => {
        item.duration = Math.max(1, Math.min(3600, Number(input.value) || 10));
        input.value = String(Math.round(item.duration));
        persistPlaylist();
      };
      wrap.append(input, el("span", null, "秒"));
      row.append(wrap);
    }
    const actions = el("div", "pl-actions");
    const play = el("button", "btn btn-ghost btn-sm pl-play", item.type === "song" ? "播放" : "上屏");
    play.disabled = !asset;
    play.onclick = () => activatePlaylistItem(item.id);
    const up = el("button", "btn btn-ghost btn-sm", "↑");
    up.title = "上移";
    up.disabled = i === 0;
    up.onclick = () => movePlaylistItem(i, -1);
    const down = el("button", "btn btn-ghost btn-sm", "↓");
    down.title = "下移";
    down.disabled = i === playlist.items.length - 1;
    down.onclick = () => movePlaylistItem(i, 1);
    const remove = el("button", "btn btn-ghost btn-sm danger", "移除");
    remove.onclick = () => {
      playlist.items.splice(i, 1);
      renderPlaylist();
      persistPlaylist();
    };
    actions.append(play, up, down, remove);
    row.append(actions);
    list.append(row);
  });
  $("playlist-empty").classList.toggle("hidden", playlist.items.length > 0);
  $("playlist-auto").checked = playlist.auto;
  updatePlaylistActiveState();
}

function updatePlaylistActiveState() {
  const activeId = st?.playlist?.activeId || null;
  document.querySelectorAll(".playlist-row").forEach((row) => {
    row.classList.toggle("current", row.dataset.id === activeId);
    row.classList.toggle("playing", row.dataset.id === activeId
      && st?.mode === "song" && st.song.status === "playing");
  });
  $("playlist-start").disabled = !playlist.items.length;
  $("playlist-clear").disabled = !playlist.items.length;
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
        playlist = saved;
        populatePlaylistSource();
        renderPlaylist();
      }
    } catch {
      showToast("导播列表保存失败，请检查连接");
    }
  });
  return playlistSaveChain;
}

async function addPlaylistItem(type, refId) {
  const asset = type === "song"
    ? songs.find((s) => s.id === refId)
    : slides.find((s) => s.id === refId);
  if (!asset) return;
  const suffix = crypto.randomUUID?.().replace(/-/g, "").slice(0, 12)
    || `${Date.now()}${Math.random().toString(16).slice(2, 8)}`;
  playlist.items.push({
    id: `pl_${suffix}`,
    type,
    refId,
    duration: type === "slide"
      ? Math.max(1, Math.min(3600, Number($("playlist-slide-duration").value) || 10))
      : null,
  });
  renderPlaylist();
  await persistPlaylist();
  showToast(`已加入导播列表：${type === "song" ? asset.title : asset.name}`);
}

function movePlaylistItem(index, step) {
  const target = index + step;
  if (target < 0 || target >= playlist.items.length) return;
  [playlist.items[index], playlist.items[target]] = [playlist.items[target], playlist.items[index]];
  renderPlaylist();
  persistPlaylist();
}

async function activatePlaylistItem(itemId) {
  await persistPlaylist();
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
  const playBtn = el("button", "btn btn-ghost btn-sm", "装填");
  const queueBtn = el("button", "btn btn-ghost btn-sm", "＋ 列表");
  const delBtn = el("button", "btn btn-ghost btn-sm danger song-del", "删除");
  playBtn.onclick = () => ws.send({ type: "song.select", id: song.id }); // 点歌只替换到播放槽位，不直接开播
  queueBtn.onclick = () => addPlaylistItem("song", song.id);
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
    if (onAir) head.append(el("span", "on-air-tag", "装填"));
    const right = el("div", "slide-row-actions");
    const queueBtn = el("button", "btn btn-ghost btn-sm slide-go", "＋ 队列");
    queueBtn.title = "加入导播播放列表";
    queueBtn.onclick = (e) => {
      e.stopPropagation();
      addPlaylistItem("slide", s.id);
    };
    right.append(queueBtn);
    if (!onAir) {
      const goBtn = el("button", "btn btn-ghost btn-sm slide-go", "装填");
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
  if (selectedId !== id) selectSlide(id); // 行内「装填」也同步选中项，避免停在上一张
  ws.send({ type: "slide.apply", slideId: id });
}

function showEditorEmpty() {
  const box = $("editor");
  box.classList.add("empty");
  box.textContent = "";
  box.append(el("p", "empty-hint", "点击左侧幻灯片开始编辑（不会改变大屏）；编辑好后点「装填」。"));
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
  const applyBtn = el("button", "btn btn-red", onAir ? "正在大屏" : "装填");
  applyBtn.disabled = onAir;
  applyBtn.onclick = () => applySlide(id);
  editApplyBtn = applyBtn;
  actions.append(applyBtn);

  const previewBtn = el("button", "btn btn-ghost", "彩排预演");
  previewBtn.onclick = () => setPreviewSlide(id, true);
  actions.append(previewBtn);

  const queueBtn = el("button", "btn btn-ghost", "加入导播列表");
  queueBtn.onclick = () => addPlaylistItem("slide", id);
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
  badge.textContent = onAir ? "正在大屏 · 修改实时同步" : "未装填 · 修改已保存";
  badge.classList.toggle("off", !onAir);
  if (editApplyBtn) {
    editApplyBtn.disabled = onAir;
    editApplyBtn.textContent = onAir ? "正在大屏" : "装填";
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

function moveTabGlider(tab, animate = true) {
  if (!tab || !tabGlider) return;
  const bar = tab.parentElement.getBoundingClientRect();
  const hit = tab.getBoundingClientRect();
  if (!animate) tabGlider.classList.add("no-transition");
  tabGlider.style.width = `${hit.width}px`;
  tabGlider.style.transform = `translateX(${hit.left - bar.left}px)`;
  tabGlider.classList.add("ready");
  tab.classList.add("switching");
  setTimeout(() => tab.classList.remove("switching"), 320);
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
window.addEventListener("resize", () => moveTabGlider(document.querySelector(".tab.active"), false));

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
  if (target instanceof HTMLElement &&
      (target.matches("input, textarea, select") || target.isContentEditable)) return;
  if (!$("song-modal-mask").classList.contains("hidden") ||
      !$("ui-mask").classList.contains("hidden")) return;
  if (e.altKey && e.key === "ArrowLeft") {
    e.preventDefault();
    ws.send({ type: "stage.prev" });
  } else if (e.altKey && e.key === "ArrowRight") {
    e.preventDefault();
    ws.send({ type: "stage.next" });
  } else if (e.altKey && e.key.toLowerCase() === "b") {
    e.preventDefault();
    ws.send({ type: "stage.blackout", on: !st?.blackout });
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
$("playlist-source").onchange = updatePlaylistSourceState;
$("playlist-add").onclick = () => {
  const [type, refId] = $("playlist-source").value.split(":");
  if (type && refId) addPlaylistItem(type, refId);
};
$("playlist-start").onclick = async () => {
  if (!playlist.items.length) return;
  await persistPlaylist();
  ws.send({ type: "playlist.activate", itemId: playlist.items[0].id });
};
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
  populatePlaylistSource();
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
