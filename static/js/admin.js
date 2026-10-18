// V3 单页导播工作台：本地选中与真实上屏严格分离。
import { connectWs } from "./ws.js";
import { buildSlideThumbnail, buildTemplateThumbnail } from "./slide-thumbs.js";

const $ = (id) => document.getElementById(id);
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

const icon = (name, style = "fa-solid") => {
  const node = el("i", `${style} ${name}`);
  node.setAttribute("aria-hidden", "true");
  return node;
};

const fmt = (seconds) => {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const fmtTimer = (seconds) => {
  const total = Math.max(0, Math.ceil(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const debounce = (fn, wait = 240) => {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
};

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    throw new Error(data?.detail || text || `请求失败（${response.status}）`);
  }
  return data;
}

function jsonOptions(method, body) {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

let st = null;
let templates = [];
let slides = [];
let songs = [];
let playlist = { version: 3, items: [] };
let lotteryData = { participants: [], drawn: [], remaining: [] };

let selectedItemId = null;
let initialSelectionDone = false;
let timerOffset = 0;
let previewReady = false;
let previewKey = "";
let playlistSignature = "";
let dragItemId = null;
let dragOverId = null;
let dragAfter = false;
let playlistRevision = 0;
let musicSeekDragging = false;
let programHighlightKey = "";

const overlayTimers = new WeakMap();
let uiResolve = null;
let toastTimer = 0;
let toastHideTimer = 0;

function openOverlay(node) {
  clearTimeout(overlayTimers.get(node));
  node.classList.remove("hidden", "closing");
}

function closeOverlay(node) {
  if (node.classList.contains("hidden") || node.classList.contains("closing")) return;
  clearTimeout(overlayTimers.get(node));
  node.classList.add("closing");
  const delay = reducedMotion.matches ? 0 : 180;
  overlayTimers.set(node, setTimeout(() => {
    node.classList.add("hidden");
    node.classList.remove("closing");
  }, delay));
}

function overlayOpen(node) {
  return !node.classList.contains("hidden") && !node.classList.contains("closing");
}

function showToast(text) {
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  const node = $("toast");
  node.textContent = text;
  node.classList.remove("hidden");
  requestAnimationFrame(() => node.classList.add("visible"));
  toastTimer = setTimeout(() => {
    node.classList.remove("visible");
    toastHideTimer = setTimeout(() => node.classList.add("hidden"), 220);
  }, 2200);
}

function uiDialog({
  title = "提示",
  body = "",
  okText = "确定",
  danger = false,
  cancel = true,
} = {}) {
  if (uiResolve) {
    uiResolve(false);
    uiResolve = null;
  }
  return new Promise((resolve) => {
    uiResolve = resolve;
    $("ui-title").textContent = title;
    $("ui-body").textContent = body;
    $("ui-ok").textContent = okText;
    $("ui-ok").classList.toggle("danger", danger);
    $("ui-cancel").classList.toggle("hidden", !cancel);
    $("ui-x").classList.toggle("hidden", !cancel);
    openOverlay($("ui-mask"));
  });
}

function resolveUi(value) {
  const resolve = uiResolve;
  uiResolve = null;
  closeOverlay($("ui-mask"));
  if (resolve) resolve(value);
}

$("ui-ok").onclick = () => resolveUi(true);
$("ui-cancel").onclick = () => resolveUi(false);
$("ui-x").onclick = () => resolveUi(false);
$("ui-mask").addEventListener("click", (event) => {
  if (event.target === $("ui-mask")) resolveUi(false);
});

function bindSlider(root, { onInput, onChange } = {}) {
  if (!root) return { set() {}, isDragging: () => false };
  const track = root.querySelector(".slider-track");
  const fill = root.querySelector(".slider-fill");
  const knob = root.querySelector(".slider-knob");
  let dragging = false;

  const set = (pct) => {
    const p = Math.max(0, Math.min(1, Number(pct) || 0));
    fill.style.transform = `scaleX(${p})`;
    knob.style.left = `${p * 100}%`;
    root.setAttribute("aria-valuenow", String(Math.round(p * 100)));
  };

  const point = (event) => {
    const rect = track.getBoundingClientRect();
    return rect.width ? (event.clientX - rect.left) / rect.width : 0;
  };

  root.addEventListener("pointerdown", (event) => {
    if (root.classList.contains("disabled")) return;
    dragging = true;
    root.classList.add("dragging");
    try {
      root.setPointerCapture(event.pointerId);
    } catch {
      // 键盘或无真实指针环境没有捕获能力。
    }
    const pct = point(event);
    set(pct);
    onInput?.(Math.max(0, Math.min(1, pct)));
  });

  root.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const pct = point(event);
    set(pct);
    onInput?.(Math.max(0, Math.min(1, pct)));
  });

  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove("dragging");
    onChange?.(Math.max(0, Math.min(1, point(event))));
  };
  root.addEventListener("pointerup", finish);
  root.addEventListener("pointercancel", finish);

  root.addEventListener("keydown", (event) => {
    if (root.classList.contains("disabled")) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = Number(root.getAttribute("aria-valuenow")) / 100;
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? 1
        : Math.max(0, Math.min(1, current + (event.key === "ArrowRight" ? .02 : -.02)));
    set(next);
    onChange?.(next);
  });

  return {
    set,
    isDragging: () => dragging,
  };
}

function playlistItemById(itemId) {
  return playlist.items.find((item) => item.id === itemId) || null;
}

function assetFor(item) {
  if (!item) return null;
  return item.type === "song"
    ? songs.find((songItem) => songItem.id === item.refId) || null
    : slides.find((slide) => slide.id === item.refId) || null;
}

function selectedItem() {
  return playlistItemById(selectedItemId);
}

function activeItem() {
  return playlistItemById(st?.playlist?.activeId || null);
}

function itemTitle(item) {
  const asset = assetFor(item);
  if (!asset) return "内容已删除";
  return item.type === "song" ? asset.title || "未命名音乐" : asset.name || "未命名幻灯片";
}

function templateName(templateId) {
  return templates.find((template) => template.id === templateId)?.name || "未知模板";
}

function itemMeta(item) {
  const asset = assetFor(item);
  if (!asset) return "引用已失效";
  if (item.type === "song") return asset.artist || "未填写歌手";
  const summary = asset.slots?.title || asset.slots?.text || "";
  return `${templateName(asset.templateId)}${summary ? ` · ${summary}` : ""}`;
}

function itemIndex(itemId) {
  return playlist.items.findIndex((item) => item.id === itemId);
}

function defaultInsertPosition() {
  const selectedIndex = itemIndex(selectedItemId);
  if (selectedIndex >= 0) return selectedIndex + 1;
  const activeIndex = itemIndex(st?.playlist?.activeId || null);
  return activeIndex >= 0 ? activeIndex + 1 : playlist.items.length;
}

function createSongThumbnail(song) {
  const root = el("div", "song-avatar");
  if (song?.cover) {
    const image = el("img");
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.src = `/media/covers/${song.cover}`;
    image.onerror = () => image.remove();
    root.append(image);
  }
  root.append(icon("fa-music"));
  return root;
}

function rowThumb(item) {
  const wrap = el("div", "row-thumb");
  const asset = assetFor(item);
  if (!asset) {
    wrap.append(icon("fa-triangle-exclamation"));
  } else if (item.type === "song") {
    wrap.append(createSongThumbnail(asset));
  } else {
    wrap.append(buildSlideThumbnail(asset));
  }
  return wrap;
}

function playlistRenderKey() {
  return JSON.stringify(playlist.items.map((item) => {
    const asset = assetFor(item);
    return [
      item.id,
      item.type,
      item.refId,
      asset?.name || asset?.title || "",
      asset?.artist || "",
      asset?.cover || "",
      asset?.templateId || "",
      asset?.slots?.title || "",
      asset?.slots?.subtitle || "",
      asset?.slots?.text || "",
      asset?.slots?.source || "",
      (asset?.slots?.programs || []).join("\u0001"),
    ];
  }));
}

function createInsertGap(position) {
  const gap = el("div", "playlist-gap");
  gap.dataset.position = String(position);
  const button = el("button", "slot-add");
  button.type = "button";
  button.append(icon("fa-plus"));
  button.title = position === 0
    ? "在开头插入节目"
    : position === playlist.items.length
      ? "在末尾插入节目"
      : `在第 ${position} 项和第 ${position + 1} 项之间插入`;
  button.setAttribute("aria-label", button.title);
  button.onclick = (event) => {
    event.stopPropagation();
    openInsertDialog(position);
  };
  gap.append(button);
  return gap;
}

function updateRowTitle(item) {
  const row = $("playlist-list").querySelector(`.playlist-row[data-item-id="${CSS.escape(item.id)}"]`);
  if (!row) return;
  const title = row.querySelector(".row-title");
  const meta = row.querySelector(".row-meta-text");
  if (title) title.textContent = itemTitle(item);
  if (meta) meta.textContent = itemMeta(item);
}

function updateRowsForSlide(slideId) {
  playlist.items
    .filter((item) => item.type === "slide" && item.refId === slideId)
    .forEach(updateRowTitle);
}

function renderPlaylist() {
  const signature = playlistRenderKey();
  if (signature === playlistSignature) {
    updateLiveMarkers();
    return;
  }
  playlistSignature = signature;
  const list = $("playlist-list");
  const previousScroll = list.scrollTop;
  list.textContent = "";
  const fragment = document.createDocumentFragment();

  for (let i = 0; i <= playlist.items.length; i += 1) {
    fragment.append(createInsertGap(i));
    const item = playlist.items[i];
    if (!item) continue;
    const row = el("article", "playlist-row");
    row.dataset.itemId = item.id;
    row.dataset.refId = item.refId;
    row.tabIndex = 0;
    row.draggable = true;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(item.id === selectedItemId));
    row.style.setProperty("--row-index", String(Math.min(i, 12)));

    const main = el("div", "row-main");
    main.append(
      el("strong", "row-title", itemTitle(item)),
      (() => {
        const meta = el("span", "row-meta");
        meta.append(
          el("span", "row-number", `${String(i + 1).padStart(2, "0")}`),
          icon(item.type === "song" ? "fa-music" : "fa-rectangle-ad"),
          el("span", "row-meta-text", itemMeta(item)),
        );
        return meta;
      })(),
    );

    const tools = el("div", "row-tools");
    const drag = el("button", "row-tool drag");
    drag.type = "button";
    drag.title = "拖动排序";
    drag.setAttribute("aria-label", "拖动排序");
    drag.append(icon("fa-grip-vertical"));
    const remove = el("button", "row-tool remove");
    remove.type = "button";
    remove.title = "从播放列表移除";
    remove.setAttribute("aria-label", "从播放列表移除");
    remove.append(icon("fa-xmark"));
    remove.onclick = (event) => {
      event.stopPropagation();
      removePlaylistItem(item.id);
    };
    tools.append(drag, remove);

    row.append(rowThumb(item), main, tools);
    row.onclick = () => selectItem(item.id);
    row.ondblclick = (event) => {
      if (event.target.closest("button")) return;
      selectItem(item.id);
      activateItem(item.id);
    };
    row.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        selectItem(item.id);
        activateItem(item.id);
      }
    };

    row.addEventListener("dragstart", (event) => {
      dragItemId = item.id;
      row.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    });
    row.addEventListener("dragend", () => {
      dragItemId = null;
      dragOverId = null;
      row.classList.remove("dragging");
      list.querySelectorAll(".drop-before,.drop-after").forEach((node) => {
        node.classList.remove("drop-before", "drop-after");
      });
    });
    row.addEventListener("dragover", (event) => {
      if (!dragItemId || dragItemId === item.id) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const after = event.clientY >= rect.top + rect.height / 2;
      if (dragOverId !== item.id || dragAfter !== after) {
        list.querySelectorAll(".drop-before,.drop-after").forEach((node) => {
          node.classList.remove("drop-before", "drop-after");
        });
        dragOverId = item.id;
        dragAfter = after;
        row.classList.add(after ? "drop-after" : "drop-before");
      }
    });
    row.addEventListener("drop", (event) => {
      if (!dragItemId || dragItemId === item.id) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const after = event.clientY >= rect.top + rect.height / 2;
      dropPlaylistItem(dragItemId, i + (after ? 1 : 0));
    });
    fragment.append(row);
  }

  list.append(fragment);
  list.scrollTop = previousScroll;
  $("playlist-count").textContent = String(playlist.items.length);
  $("playlist-empty").classList.toggle("hidden", playlist.items.length > 0);
  updateLiveMarkers();
}

function updateLiveMarkers() {
  const active = activeItem();
  const breaking = !!st?.playlist?.breakaway;
  document.querySelectorAll(".playlist-row").forEach((row) => {
    const live = !!active && row.dataset.itemId === active.id;
    row.classList.toggle("is-live", live);
    row.classList.toggle("is-breakaway", live && breaking);
  });
  const selected = selectedItem();
  const isActive = !!selected && !!active && selected.id === active.id;
  $("selected-live").classList.toggle("hidden", !isActive);
  $("selected-live").title = breaking ? "当前处于抽签或待命跳出状态" : "此节目正在大屏";
  $("preview-duty").textContent = isActive ? "大屏同步预览" : "本机预览";
}

function updateSelectionClasses() {
  document.querySelectorAll(".playlist-row").forEach((row) => {
    const selected = row.dataset.itemId === selectedItemId;
    row.classList.toggle("is-selected", selected);
    row.setAttribute("aria-selected", String(selected));
  });
}

function ensureSelection() {
  if (selectedItemId && playlistItemById(selectedItemId)) return;
  selectedItemId = playlistItemById(st?.playlist?.activeId || null)?.id
    || playlist.items[0]?.id
    || null;
}

function selectItem(itemId, { scroll = false, focus = false } = {}) {
  if (!playlistItemById(itemId)) return;
  selectedItemId = itemId;
  updateSelectionClasses();
  renderSelectedPanel();
  if (scroll) {
    const row = document.querySelector(`.playlist-row[data-item-id="${CSS.escape(itemId)}"]`);
    row?.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
  }
  if (focus) {
    document.querySelector(`.playlist-row[data-item-id="${CSS.escape(itemId)}"]`)?.focus({ preventScroll: true });
  }
}

function selectAdjacent(step) {
  if (!playlist.items.length) return;
  let index = itemIndex(selectedItemId);
  if (index < 0) index = 0;
  else index = Math.max(0, Math.min(playlist.items.length - 1, index + step));
  selectItem(playlist.items[index].id, { scroll: true, focus: true });
}

function applyPlaylist(next, { select = null, keepSelection = true } = {}) {
  playlist = next || { version: 3, items: [] };
  if (select && playlistItemById(select)) selectedItemId = select;
  else if (!keepSelection || !playlistItemById(selectedItemId)) ensureSelection();
  playlistSignature = "";
  renderPlaylist();
  updateSelectionClasses();
  renderSelectedPanel();
  updateStageStatus();
}

async function refreshPlaylistFromServer() {
  const revision = ++playlistRevision;
  try {
    const next = await api("/api/playlist");
    if (revision !== playlistRevision) return;
    applyPlaylist(next);
  } catch (error) {
    showToast(error.message || "播放列表刷新失败");
  }
}

async function removePlaylistItem(itemId) {
  const item = playlistItemById(itemId);
  if (!item) return;
  const ok = await uiDialog({
    title: "移出播放列表",
    body: `将「${itemTitle(item)}」移出节目顺序。\n素材本身仍会保留。`,
    okText: "移出",
    danger: true,
  });
  if (!ok) return;
  const removingIndex = itemIndex(itemId);
  const fallback = playlist.items[removingIndex + 1]?.id
    || playlist.items[removingIndex - 1]?.id
    || null;
  try {
    const next = await api(`/api/playlist/items/${encodeURIComponent(itemId)}`, { method: "DELETE" });
    applyPlaylist(next, { select: fallback, keepSelection: false });
  } catch (error) {
    showToast(error.message || "移除失败");
  }
}

async function reorderPlaylist(ids) {
  const before = playlist.items.map((item) => item.id).join("\u0001");
  if (before === ids.join("\u0001")) return;
  try {
    const next = await api("/api/playlist/order", jsonOptions("PUT", { itemIds: ids }));
    applyPlaylist(next);
  } catch (error) {
    showToast(error.message || "排序失败");
    await refreshPlaylistFromServer();
  }
}

function dropPlaylistItem(itemId, targetPosition) {
  const from = itemIndex(itemId);
  if (from < 0) return;
  const items = [...playlist.items];
  const [moving] = items.splice(from, 1);
  let insertAt = targetPosition;
  if (from < insertAt) insertAt -= 1;
  items.splice(Math.max(0, Math.min(items.length, insertAt)), 0, moving);
  playlist.items = items;
  playlistSignature = "";
  renderPlaylist();
  updateSelectionClasses();
  reorderPlaylist(items.map((item) => item.id));
}

function moveSelected(step) {
  const index = itemIndex(selectedItemId);
  if (index < 0) return;
  const target = index + step;
  if (target < 0 || target >= playlist.items.length) return;
  const items = [...playlist.items];
  [items[index], items[target]] = [items[target], items[index]];
  playlist.items = items;
  playlistSignature = "";
  renderPlaylist();
  updateSelectionClasses();
  reorderPlaylist(items.map((item) => item.id));
}

function activateItem(itemId) {
  if (!playlistItemById(itemId)) return;
  ws.send({ type: "playlist.activate", itemId });
}

function renderSelectedPanel() {
  const item = selectedItem();
  const asset = assetFor(item);
  const hasItem = !!item && !!asset;
  $("btn-activate-selected").disabled = !hasItem;
  $("stage-empty").classList.toggle("hidden", hasItem);
  $("preview-shell").classList.toggle("hidden", !hasItem || item?.type !== "slide");
  $("music-stage").classList.toggle("hidden", !hasItem || item?.type !== "song");

  if (!hasItem) {
    $("selected-kicker").textContent = "SELECTED";
    $("selected-title").textContent = "从播放列表选择一项";
    $("selected-type").textContent = "未选择";
    $("selected-type").className = "kind-pill neutral";
    $("selected-live").classList.add("hidden");
    $("stage-hint").textContent = "编辑预览与大屏相互独立";
    $("inspector-title").textContent = "内容与属性";
    renderInspector();
    clearPreview();
    return;
  }

  const position = itemIndex(item.id) + 1;
  $("selected-kicker").textContent = `${item.type === "slide" ? "SLIDE" : "AUDIO"} · 第 ${position} 项`;
  $("selected-title").textContent = itemTitle(item);
  $("selected-type").textContent = item.type === "slide" ? templateName(asset.templateId) : "音乐";
  $("selected-type").className = `kind-pill ${item.type}`;
  $("stage-hint").textContent = item.type === "slide"
    ? "选中只影响预览；双击或 Enter 才会改变大屏"
    : "音乐装填后由播放按钮显式开始，不会自动播放";

  if (item.type === "slide") {
    $("preview-template").textContent = `${asset.name} · ${templateName(asset.templateId)}`;
    $("preview-empty").classList.add("hidden");
    sendPreview(true);
  } else {
    clearPreview();
  }
  updateMusicStage();
  renderInspector();
  updateLiveMarkers();
}

function clearPreview() {
  if (previewReady) {
    $("preview-frame").contentWindow?.postMessage({ type: "preview-clear" }, location.origin);
  }
  previewKey = "";
  $("preview-empty").classList.remove("hidden");
}

const previewSend = debounce(() => sendPreviewNow(), 70);

function sendPreview(force = false) {
  if (force) {
    previewKey = "";
    sendPreviewNow();
  } else {
    previewSend();
  }
}

function sendPreviewNow() {
  const item = selectedItem();
  const asset = item?.type === "slide" ? assetFor(item) : null;
  if (!previewReady || !asset) {
    if (!asset) clearPreview();
    return;
  }
  const key = JSON.stringify(asset);
  if (key === previewKey) return;
  previewKey = key;
  $("preview-frame").contentWindow?.postMessage(
    { type: "preview-slide", slide: asset },
    location.origin,
  );
}

$("preview-frame").addEventListener("load", () => {
  previewReady = true;
  previewKey = "";
  sendPreviewNow();
});

function renderInspector() {
  const item = selectedItem();
  const asset = assetFor(item);
  const box = $("inspector");
  box.textContent = "";

  if (!item || !asset) {
    $("inspector-title").textContent = "内容与属性";
    const empty = el("div", "inspector-empty");
    empty.append(
      icon("fa-wand-magic-sparkles"),
      el("p", null, "选中幻灯片后在这里修改标题和内容；音乐会在中央显示播放控制。"),
    );
    box.append(empty);
    return;
  }
  $("inspector-title").textContent = item.type === "song" ? "音乐信息" : "页面内容";
  if (item.type === "song") {
    renderSongInspector(box, item, asset);
  } else {
    renderSlideInspector(box, item, asset);
  }
}

function addInfoBlock(parent, label, value) {
  const block = el("div", "info-block");
  block.append(el("span", null, label), el("strong", null, value || "—"));
  parent.append(block);
}

function renderSongInspector(box, item, song) {
  const grid = el("div", "music-info-grid");
  addInfoBlock(grid, "曲名", song.title);
  addInfoBlock(grid, "歌手", song.artist || "未填写");
  addInfoBlock(grid, "音频文件", song.file);
  addInfoBlock(grid, "歌词", song.lyrics_file ? "已关联 LRC" : "无 LRC");
  box.append(grid);

  if (st?.playlist?.activeId !== item.id) {
    const note = el("p", "field-note");
    note.style.marginTop = "12px";
    note.textContent = "当前条目尚未装填。双击列表项或按 Enter 后，才会成为当前音乐。";
    box.append(note);
  }

  const actions = el("div", "inspector-actions");
  const load = el("button", "btn btn-ghost btn-sm", "装填到播放器");
  load.type = "button";
  load.prepend(icon("fa-arrow-up-from-bracket"));
  load.onclick = () => activateItem(item.id);
  load.disabled = st?.playlist?.activeId === item.id;
  const remove = el("button", "btn btn-ghost btn-sm danger", "移出列表");
  remove.type = "button";
  remove.prepend(icon("fa-xmark"));
  remove.onclick = () => removePlaylistItem(item.id);
  actions.append(load, remove);
  box.append(actions);
}

function updateSlideName(slide, value) {
  slide.name = value;
  const item = playlist.items.find((candidate) => candidate.type === "slide" && candidate.refId === slide.id);
  if (item) {
    updateRowsForSlide(slide.id);
    if (selectedItemId === item.id) $("selected-title").textContent = value || "未命名幻灯片";
  }
  sendPreview();
  ws.send({ type: "slide.update", slideId: slide.id, name: value });
}

const slotCommitTimers = new Map();

function updateSlideSlots(slide, { immediate = false } = {}) {
  sendPreview();
  updateRowsForSlide(slide.id);
  clearTimeout(slotCommitTimers.get(slide.id));
  const send = () => {
    slotCommitTimers.delete(slide.id);
    ws.send({
      type: "slide.update",
      slideId: slide.id,
      slots: slide.slots,
    });
  };
  if (immediate) send();
  else slotCommitTimers.set(slide.id, setTimeout(send, 220));
}

function createField(labelText, control, note = "") {
  const field = el("div", "field");
  field.append(el("label", "field-label", labelText), control);
  if (note) field.append(el("p", "field-note", note));
  return field;
}

function renderSlideInspector(box, item, slide) {
  const template = templates.find((candidate) => candidate.id === slide.templateId);
  const nameInput = el("input", "input");
  nameInput.value = slide.name || "";
  nameInput.placeholder = "页面名称";
  const commitName = debounce((value) => updateSlideName(slide, value), 220);
  nameInput.oninput = () => commitName(nameInput.value);
  box.append(createField("页面名称", nameInput));

  for (const slot of template?.slots || []) {
    if (slot.type === "list") {
      box.append(buildListField(slide, slot));
      continue;
    }
    const control = slot.type === "textarea" ? el("textarea", "input") : el("input", "input");
    control.value = slide.slots?.[slot.key] ?? "";
    control.placeholder = slot.label;
    control.oninput = () => {
      slide.slots[slot.key] = control.value;
      if (slot.key === "title") updateRowTitle(item);
      updateSlideSlots(slide);
      if (slot.key === "programs") updateProgramHighlightControls();
    };
    box.append(createField(slot.label, control));
  }

  if (!template?.slots?.length) {
    box.append(el("p", "editor-hint", "此模板没有可编辑文字；它的内容由模板自身呈现。"));
  }

  if (slide.templateId === "program") {
    box.append(buildProgramHighlightSection(item, slide));
  }

  const actions = el("div", "inspector-actions");
  const duplicate = el("button", "btn btn-ghost btn-sm", "复制为新页");
  duplicate.type = "button";
  duplicate.prepend(icon("fa-copy"));
  duplicate.onclick = () => duplicateSelectedSlide(item, slide);
  const remove = el("button", "btn btn-ghost btn-sm danger", "移出列表");
  remove.type = "button";
  remove.prepend(icon("fa-xmark"));
  remove.onclick = () => removePlaylistItem(item.id);
  actions.append(duplicate, remove);
  box.append(actions);
}

function buildListField(slide, slot) {
  const field = el("div", "field");
  field.append(el("label", "field-label", slot.label));
  const rows = el("div", "list-rows");

  const renderRows = () => {
    rows.textContent = "";
    const items = Array.isArray(slide.slots[slot.key]) ? slide.slots[slot.key] : [];
    items.forEach((value, index) => {
      const row = el("div", "list-row");
      const input = el("input", "input");
      input.value = value;
      input.oninput = () => {
        items[index] = input.value;
        slide.slots[slot.key] = items;
        updateSlideSlots(slide);
        updateProgramHighlightControls();
      };
      const remove = el("button", "mini-action");
      remove.type = "button";
      remove.title = "删除此行";
      remove.setAttribute("aria-label", "删除此行");
      remove.append(icon("fa-minus"));
      remove.onclick = () => {
        items.splice(index, 1);
        slide.slots[slot.key] = items;
        renderRows();
        updateSlideSlots(slide, { immediate: true });
        updateProgramHighlightControls();
      };
      row.append(input, remove);
      rows.append(row);
    });
  };

  renderRows();
  const add = el("button", "mini-action");
  add.type = "button";
  add.title = "添加一行";
  add.setAttribute("aria-label", "添加一行");
  add.append(icon("fa-plus"));
  add.onclick = () => {
    if (!Array.isArray(slide.slots[slot.key])) slide.slots[slot.key] = [];
    slide.slots[slot.key].push("");
    renderRows();
    updateSlideSlots(slide, { immediate: true });
    updateProgramHighlightControls();
    rows.lastElementChild?.querySelector("input")?.focus();
  };
  const addLine = el("div", "list-row list-add-row");
  addLine.append(add);
  field.append(rows, addLine);
  return field;
}

function buildProgramHighlightSection(item, slide) {
  programHighlightKey = "";
  const section = el("section", "inspector-section");
  const head = el("div", "inspector-section-head");
  head.append(el("strong", null, "节目高亮"), el("span", null, "仅在页面已上屏时生效"));
  const list = el("div", "program-highlight-list");
  list.id = "program-highlight-list";
  section.append(head, list);
  requestAnimationFrame(() => updateProgramHighlightControls());
  return section;
}

function updateProgramHighlightControls() {
  const list = $("program-highlight-list");
  if (!list) return;
  const item = selectedItem();
  const slide = item?.type === "slide" ? assetFor(item) : null;
  if (!slide || slide.templateId !== "program") return;
  const active = st?.playlist?.activeId === item.id && st?.slide?.id === slide.id;
  const current = active ? st?.slide?.highlight ?? -1 : slide.highlight ?? -1;
  const programs = slide.slots?.programs || [];
  const key = JSON.stringify([item.id, active, current, programs]);
  if (key === programHighlightKey) return;
  programHighlightKey = key;
  const head = list.parentElement?.querySelector(".inspector-section-head");
  head?.querySelector(".mini-action")?.remove();
  list.textContent = "";
  if (!programs.length) {
    list.append(el("p", "editor-hint", "先在节目列表中加入节目。"));
    return;
  }
  programs.forEach((program, index) => {
    const row = el("button", "program-highlight-row");
    row.type = "button";
    row.disabled = !active;
    row.classList.toggle("current", index === current);
    row.append(icon("fa-crosshairs"), el("span", null, program || "未命名节目"));
    row.onclick = () => ws.send({ type: "slide.highlight", index });
    list.append(row);
  });
  const clear = el("button", "mini-action");
  clear.type = "button";
  clear.title = "清除高亮";
  clear.setAttribute("aria-label", "清除高亮");
  clear.disabled = !active;
  clear.append(icon("fa-ban"));
  clear.onclick = () => ws.send({ type: "slide.highlight", index: -1 });
  head?.append(clear);
}

async function duplicateSelectedSlide(item, slide) {
  try {
    const duplicate = await api(`/api/slides/${encodeURIComponent(slide.id)}/duplicate`, { method: "POST" });
    slides.push(duplicate);
    const position = itemIndex(item.id) + 1;
    const next = await api("/api/playlist/items", jsonOptions("POST", {
      type: "slide",
      refId: duplicate.id,
      position,
    }));
    const inserted = next.items[position];
    applyPlaylist(next, { select: inserted?.id || null });
    showToast("已复制并插入到当前项之后");
  } catch (error) {
    showToast(error.message || "复制失败");
  }
}

function updateMusicStage() {
  const item = selectedItem();
  const song = item?.type === "song" ? assetFor(item) : null;
  if (!song) return;
  $("music-title").textContent = song.title || "未命名音乐";
  $("music-artist").textContent = song.artist || "未填写歌手";

  const cover = $("music-cover");
  if (song.cover) {
    cover.src = `/media/covers/${song.cover}`;
    cover.classList.remove("hidden");
    $("music-cover-fallback").classList.add("hidden");
  } else {
    cover.removeAttribute("src");
    cover.classList.add("hidden");
    $("music-cover-fallback").classList.remove("hidden");
  }

  const active = st?.playlist?.activeId === item.id && st?.song?.id === song.id;
  const status = st?.song?.status || "stopped";
  let stateLabel = "未装填";
  if (active) {
    stateLabel = status === "playing"
      ? "播放中"
      : status === "paused"
        ? "已暂停"
        : status === "stopped"
          ? "已结束"
          : "已装填";
  }
  $("music-state-chip").textContent = stateLabel;
  $("music-load").classList.toggle("hidden", active);
  $("music-play").disabled = !active;
  $("music-note").textContent = active
    ? "播放与切歌完全手动；切到幻灯片不会打断当前音乐。"
    : "双击左侧条目装填，音乐不会自动播放。";

  const duration = active ? Number(st?.song?.duration) || 0 : 0;
  const position = active ? Math.min(Number(st?.song?.position) || 0, duration || Infinity) : 0;
  if (!musicSeekDragging) {
    musicSeek.set(duration > 0 ? position / duration : 0);
  }
  $("music-seek").classList.toggle("disabled", !active || duration <= 0);
  $("music-seek").setAttribute("aria-valuemax", String(Math.round(duration)));
  $("music-seek").setAttribute("aria-valuenow", String(Math.round(position)));
  $("music-now").textContent = fmt(position);
  $("music-total").textContent = fmt(duration);

  $("volume-slider").classList.toggle("disabled", !active);
  volumeSlider.set(Number(st?.song?.volume ?? .8));
  const playing = active && status === "playing";
  $("music-play-icon").className = `fa-solid ${playing ? "fa-pause" : "fa-play"}`;
  $("music-play").setAttribute("aria-label", playing ? "暂停" : "播放");
}

function setPlaybackIcon() {
  const playing = st?.song?.status === "playing" && !!st?.song?.id;
  $("transport-play-icon").className = `fa-solid ${playing ? "fa-pause" : "fa-play"}`;
  $("transport-play").disabled = !st?.song?.id;
  $("transport-play").setAttribute("aria-label", playing ? "暂停当前音乐" : "播放当前音乐");
}

function togglePlayback() {
  if (!st?.song?.id) return;
  ws.send({ type: st.song.status === "playing" ? "song.pause" : "song.play" });
}

const musicSeek = bindSlider($("music-seek"), {
  onInput: () => {
    musicSeekDragging = true;
  },
  onChange: (pct) => {
    musicSeekDragging = false;
    const duration = Number(st?.song?.duration) || 0;
    if (duration > 0) ws.send({ type: "song.seek", t: pct * duration });
  },
});

const volumeSlider = bindSlider($("volume-slider"), {
  onInput: (pct) => {
    if (st?.song?.id) {
      st.song.volume = pct;
      volumeSlider.set(pct);
    }
  },
  onChange: (pct) => {
    if (st?.song?.id) ws.send({ type: "song.volume", v: pct });
  },
});

function updateStageStatus() {
  const active = activeItem();
  const breaking = st?.playlist?.breakaway || null;
  let status = "待命";
  let meta = "尚未上屏";
  let live = false;

  if (st?.blackout) {
    status = "已熄屏";
    meta = active ? `队列 ${st.playlist.index + 1}/${st.playlist.total} · 画面隐藏` : "大屏画面已隐藏";
    live = !!active;
  } else if (breaking) {
    status = `跳出：${breaking.label || "临时画面"}`;
    meta = active ? `队列 ${st.playlist.index + 1}/${st.playlist.total} · 原位置已保留` : "原队列位置已保留";
    live = true;
  } else if (active) {
    status = itemTitle(active);
    meta = `队列 ${st.playlist.index + 1}/${st.playlist.total} · ${active.type === "song" ? "音乐" : templateName(assetFor(active)?.templateId)}`;
    live = true;
  } else if (st?.mode === "lottery") {
    status = st.lottery.status === "winner" ? `抽中：${st.lottery.winner || "—"}` : "抽签进行中";
    meta = "临时现场画面";
    live = true;
  }

  const top = $("top-live");
  $("stage-status").textContent = status;
  $("stage-status-meta").textContent = meta;
  top.classList.toggle("live", live);
  top.classList.toggle("breakaway", !!breaking);
  top.classList.toggle("black", !!st?.blackout);

  const now = $("transport-now-dot").parentElement;
  $("transport-now-title").textContent = status;
  $("transport-now-meta").textContent = active
    ? `第 ${st.playlist.index + 1} / ${st.playlist.total} 项 · ${itemMeta(active)}`
    : meta;
  now.classList.toggle("live", live && !breaking);
  now.classList.toggle("breakaway", !!breaking);
  now.classList.toggle("black", !!st?.blackout);

  $("transport-prev").disabled = !playlist.items.length;
  $("transport-next").disabled = !playlist.items.length;
  $("transport-resume").classList.toggle("hidden", !breaking);
  $("tool-blackout").classList.toggle("active", !!st?.blackout);
  $("blackout-icon").className = `fa-solid ${st?.blackout ? "fa-eye" : "fa-eye-slash"}`;
  setPlaybackIcon();
  updateLiveMarkers();
  updateProgramHighlightControls();
}

function timerRemainingSeconds() {
  const timer = st?.timer;
  if (!timer) return 300;
  if (timer.status === "running" && timer.endsAt) {
    return Math.max(0, (timer.endsAt - (Date.now() - timerOffset)) / 1000);
  }
  return Math.max(0, timer.remaining || 0);
}

function syncTimerState(timer) {
  timerOffset = Date.now() - (timer?.now || Date.now());
  if (document.activeElement !== $("timer-duration")) {
    $("timer-duration").value = String(Math.max(1, Math.round(timer?.duration || 300)));
  }
  renderTimer();
}

function renderTimer() {
  const timer = st?.timer || { status: "idle", duration: 300, remaining: 300 };
  const remaining = timerRemainingSeconds();
  const shown = timer.status === "ended" ? 0 : remaining;
  $("timer-clock").textContent = timer.status === "idle" && !remaining
    ? fmtTimer(timer.duration || 300)
    : fmtTimer(shown);
  const labels = { idle: "未开始", running: "进行中", paused: "已暂停", ended: "时间到" };
  $("timer-status").textContent = labels[timer.status] || "未开始";
  $("timer-status").className = `status-pill ${timer.status === "running" || timer.status === "ended" ? "live" : "neutral"}`;
  const urgent = timer.status === "ended" || (timer.status === "running" && shown <= 10);
  $("timer-clock").classList.toggle("urgent", urgent);
  $("timer-start").querySelector("span").textContent = timer.status === "paused"
    ? "继续"
    : timer.status === "running"
      ? "计时中"
      : "开始";
  $("timer-start").disabled = timer.status === "running";
  $("timer-pause").disabled = timer.status !== "running";

  const chip = $("timer-chip");
  chip.classList.toggle("hidden", timer.status === "idle");
  if (timer.status === "paused") chip.textContent = `暂停 ${fmtTimer(shown)}`;
  else if (timer.status === "ended") chip.textContent = "时间到";
  else chip.textContent = fmtTimer(shown);
}

function setTimerDuration(seconds) {
  const value = Math.max(1, Math.min(86400, Math.round(Number(seconds) || 300)));
  ws.send({ type: "timer.set", duration: value });
}

function parsedLotteryNames() {
  return $("lottery-names").value
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function renderLottery() {
  const lottery = st?.lottery || { status: "idle", winner: null };
  const rolling = lottery.status === "rolling";
  const winner = lottery.winner || lotteryData.drawn.at(-1) || null;
  const remaining = lotteryData.remaining.length;
  $("lottery-count").textContent = `${remaining} 人待抽`;
  $("lottery-count").className = `status-pill ${rolling ? "live" : remaining ? "gold" : "neutral"}`;
  $("lottery-remaining").textContent = `待抽 ${remaining} 人 · 已抽 ${lotteryData.drawn.length} 人`;
  $("lottery-last").textContent = `最近：${winner || "—"}`;
  $("lottery-names").disabled = rolling;
  $("lottery-save").disabled = rolling;
  $("lottery-reset").disabled = rolling || !lotteryData.drawn.length;
  $("lottery-draw").querySelector("span").textContent = rolling
    ? "停止并揭晓"
    : winner && remaining
      ? "再抽一次"
      : "开始抽取";
  $("lottery-draw").disabled = !rolling && remaining === 0;
  $("lottery-close").classList.toggle("hidden", st?.mode !== "lottery");
}

async function refreshLottery({ fillText = false } = {}) {
  lotteryData = await api("/api/lottery");
  if (fillText) $("lottery-names").value = lotteryData.participants.join("\n");
  renderLottery();
}

async function saveLottery({ quiet = false } = {}) {
  const names = parsedLotteryNames();
  $("lottery-save").disabled = true;
  try {
    lotteryData = await api("/api/lottery", jsonOptions("PUT", { participants: names }));
    $("lottery-names").value = lotteryData.participants.join("\n");
    $("lottery-msg").textContent = quiet ? "" : `已保存 ${lotteryData.participants.length} 个名字`;
    $("lottery-msg").classList.toggle("ok", !quiet);
    renderLottery();
    return true;
  } catch (error) {
    $("lottery-msg").textContent = error.message || "保存失败";
    $("lottery-msg").classList.remove("ok");
    return false;
  } finally {
    $("lottery-save").disabled = false;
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
    $("lottery-msg").textContent = "没有待抽名字，请先补充名单或清空记录";
    return;
  }
  $("lottery-msg").textContent = "";
  ws.send({ type: "lottery.start" });
}

function openDrawer(name) {
  closeAllDrawers();
  openOverlay($(`${name}-mask`));
  if (name === "timer") renderTimer();
  if (name === "lottery") renderLottery();
}

function closeAllDrawers() {
  closeOverlay($("timer-mask"));
  closeOverlay($("lottery-mask"));
}

function resetInsertState(position) {
  insertState = {
    position,
    type: null,
    songSource: "existing",
    slideSource: "new",
    songId: songs[0]?.id || null,
    slideId: slides[0]?.id || null,
    templateId: templates[0]?.id || null,
    busy: false,
  };
}

let insertState = {
  position: 0,
  type: null,
  songSource: "existing",
  slideSource: "new",
  songId: null,
  slideId: null,
  templateId: null,
  busy: false,
};

function insertContextText(position) {
  if (!playlist.items.length) return "播放列表为空，插入到开头";
  if (position <= 0) return `插入到第 1 项「${itemTitle(playlist.items[0])}」之前`;
  if (position >= playlist.items.length) return `插入到第 ${playlist.items.length} 项「${itemTitle(playlist.items.at(-1))}」之后`;
  return `插入到「${itemTitle(playlist.items[position - 1])}」与「${itemTitle(playlist.items[position])}」之间`;
}

function openInsertDialog(position = defaultInsertPosition()) {
  resetInsertState(Math.max(0, Math.min(playlist.items.length, Number(position) || 0)));
  $("insert-context").textContent = insertContextText(insertState.position);
  $("insert-msg").textContent = "";
  $("insert-confirm").disabled = true;
  renderInsertBody();
  openOverlay($("insert-mask"));
}

function closeInsertDialog() {
  if (insertState.busy) return;
  closeOverlay($("insert-mask"));
}

function makeTypeCard(type, title, copy, iconName) {
  const card = el("button", "type-card");
  card.type = "button";
  card.dataset.insertType = type;
  card.classList.toggle("active", insertState.type === type);
  const iconWrap = el("span", "type-icon");
  iconWrap.append(icon(iconName));
  const text = el("span");
  text.append(el("strong", null, title), el("span", null, copy));
  card.append(iconWrap, text);
  card.onclick = () => {
    insertState.type = type;
    renderInsertBody();
  };
  return card;
}

function sourceSegment(options, current, onSelect) {
  const group = el("div", "segmented");
  for (const [value, label] of options) {
    const button = el("button", null, label);
    button.type = "button";
    button.classList.toggle("active", current === value);
    button.onclick = () => onSelect(value);
    group.append(button);
  }
  return group;
}

function assetOption({ id, title, meta, thumb, active, onSelect }) {
  const button = el("button", "asset-option");
  button.type = "button";
  button.classList.toggle("active", active);
  const copy = el("span");
  copy.append(el("strong", null, title), el("span", null, meta));
  button.append(thumb, copy);
  button.onclick = onSelect;
  button.dataset.assetId = id;
  return button;
}

function renderInsertBody() {
  const body = $("insert-body");
  body.textContent = "";
  $("insert-context").textContent = insertContextText(insertState.position);
  const confirm = $("insert-confirm");
  confirm.querySelector("span").textContent = insertState.type === "song" ? "插入音乐" : insertState.type === "slide" ? "插入幻灯片" : "插入";
  confirm.disabled = true;

  if (!insertState.type) {
    const choice = el("div", "type-choice");
    choice.append(
      makeTypeCard("slide", "幻灯片", "按模板新建，或使用已有页面", "fa-rectangle-ad"),
      makeTypeCard("song", "音乐", "选择曲库歌曲，或直接上传", "fa-music"),
    );
    body.append(choice);
    return;
  }

  const toolbar = el("div", "insert-toolbar");
  const back = el("button", "insert-back");
  back.type = "button";
  back.append(icon("fa-arrow-left"), document.createTextNode(" 重新选择类型"));
  back.onclick = () => {
    insertState.type = null;
    renderInsertBody();
  };
  const tabs = insertState.type === "song"
    ? sourceSegment([["existing", "已有音乐"], ["upload", "上传音乐"]], insertState.songSource, (value) => {
      insertState.songSource = value;
      renderInsertBody();
    })
    : sourceSegment([["new", "按模板新建"], ["existing", "已有页面"]], insertState.slideSource, (value) => {
      insertState.slideSource = value;
      renderInsertBody();
    });
  toolbar.append(back, tabs);
  body.append(toolbar);

  if (insertState.type === "song" && insertState.songSource === "existing") {
    renderExistingSongs(body);
  } else if (insertState.type === "song") {
    renderSongUpload(body);
  } else if (insertState.slideSource === "new") {
    renderTemplateOptions(body);
  } else {
    renderExistingSlides(body);
  }
  updateInsertConfirm();
}

function renderExistingSongs(body) {
  if (!songs.length) {
    body.append(el("p", "editor-hint", "曲库还是空的。切换到「上传音乐」添加第一首歌。"));
    return;
  }
  if (!songs.some((song) => song.id === insertState.songId)) insertState.songId = songs[0].id;
  const grid = el("div", "asset-grid");
  for (const song of songs) {
    grid.append(assetOption({
      id: song.id,
      title: song.title || "未命名音乐",
      meta: song.artist || "未填写歌手",
      thumb: createSongThumbnail(song),
      active: song.id === insertState.songId,
      onSelect: () => {
        insertState.songId = song.id;
        renderInsertBody();
      },
    }));
  }
  body.append(grid);
}

function renderExistingSlides(body) {
  if (!slides.length) {
    body.append(el("p", "editor-hint", "还没有已有页面。切换回「按模板新建」创建第一张。"));
    return;
  }
  if (!slides.some((slide) => slide.id === insertState.slideId)) insertState.slideId = slides[0].id;
  const grid = el("div", "asset-grid");
  for (const slide of slides) {
    grid.append(assetOption({
      id: slide.id,
      title: slide.name || "未命名幻灯片",
      meta: templateName(slide.templateId),
      thumb: buildSlideThumbnail(slide),
      active: slide.id === insertState.slideId,
      onSelect: () => {
        insertState.slideId = slide.id;
        renderInsertBody();
      },
    }));
  }
  body.append(grid);
}

function renderTemplateOptions(body) {
  if (!templates.length) {
    body.append(el("p", "editor-hint", "暂无可用模板。"));
    return;
  }
  if (!templates.some((template) => template.id === insertState.templateId)) {
    insertState.templateId = templates[0].id;
  }
  const grid = el("div", "template-grid");
  for (const template of templates) {
    const card = el("button", "template-option");
    card.type = "button";
    card.classList.toggle("active", template.id === insertState.templateId);
    card.append(
      buildTemplateThumbnail(template.id),
      el("strong", null, template.name),
      el("span", null, template.desc || ""),
    );
    card.onclick = () => {
      insertState.templateId = template.id;
      renderInsertBody();
    };
    grid.append(card);
  }
  body.append(grid);
}

function fileField(id, label, accept) {
  const field = el("div", "field");
  field.append(el("label", "field-label", label));
  const pick = el("label", "file-pick");
  const input = el("input");
  input.type = "file";
  input.id = id;
  input.accept = accept;
  const labelNode = el("span", "file-label");
  labelNode.append(icon("fa-folder-open"), document.createTextNode("选择"));
  const filename = el("span", "file-name", "未选择");
  input.onchange = () => {
    filename.textContent = input.files?.[0]?.name || "未选择";
    updateInsertConfirm();
  };
  pick.append(input, labelNode, filename);
  field.append(pick);
  return field;
}

function renderSongUpload(body) {
  const form = el("div", "upload-form");
  const audio = fileField("insert-audio", "音频文件（必填）", ".mp3,.m4a,.aac,.ogg,.wav");
  audio.classList.add("wide");
  form.append(audio);

  const title = el("div", "field");
  title.append(el("label", "field-label", "标题"));
  const titleInput = el("input", "input");
  titleInput.id = "insert-song-title";
  titleInput.placeholder = "留空则使用文件名";
  title.append(titleInput);

  const artist = el("div", "field");
  artist.append(el("label", "field-label", "歌手"));
  const artistInput = el("input", "input");
  artistInput.id = "insert-song-artist";
  artistInput.placeholder = "可选";
  artist.append(artistInput);
  form.append(title, artist, fileField("insert-cover", "封面图片", "image/*"), fileField("insert-lyric", "LRC 歌词", ".lrc"));
  body.append(form);
}

function updateInsertConfirm() {
  const confirm = $("insert-confirm");
  if (!insertState.type) {
    confirm.disabled = true;
    return;
  }
  if (insertState.type === "song") {
    confirm.disabled = insertState.busy || (
      insertState.songSource === "existing"
        ? !insertState.songId
        : !$("insert-audio")?.files?.length
    );
  } else {
    confirm.disabled = insertState.busy || (
      insertState.slideSource === "new"
        ? !insertState.templateId
        : !insertState.slideId
    );
  }
}

async function uploadSongFromInsert() {
  const audioInput = $("insert-audio");
  const file = audioInput?.files?.[0];
  if (!file) throw new Error("请选择音频文件");
  const form = new FormData();
  form.append("file", file);
  const cover = $("insert-cover")?.files?.[0];
  const lyric = $("insert-lyric")?.files?.[0];
  if (cover) form.append("cover", cover);
  if (lyric) form.append("lyric", lyric);
  const title = $("insert-song-title")?.value.trim();
  const artist = $("insert-song-artist")?.value.trim();
  if (title) form.append("title", title);
  if (artist) form.append("artist", artist);
  return api("/api/songs/upload", { method: "POST", body: form });
}

async function submitInsert() {
  if (insertState.busy) return;
  insertState.busy = true;
  $("insert-confirm").disabled = true;
  $("insert-msg").textContent = "";
  $("insert-msg").classList.remove("ok");
  const confirmLabel = $("insert-confirm").querySelector("span");
  confirmLabel.textContent = "处理中…";
  try {
    let next = null;
    let insertedId = null;
    const position = insertState.position;

    if (insertState.type === "slide") {
      if (insertState.slideSource === "new") {
        const result = await api("/api/playlist/pages", jsonOptions("POST", {
          templateId: insertState.templateId,
          position,
        }));
        slides.push(result.slide);
        next = result.playlist;
      } else {
        next = await api("/api/playlist/items", jsonOptions("POST", {
          type: "slide",
          refId: insertState.slideId,
          position,
        }));
      }
    } else if (insertState.songSource === "existing") {
      next = await api("/api/playlist/items", jsonOptions("POST", {
        type: "song",
        refId: insertState.songId,
        position,
      }));
    } else {
      const song = await uploadSongFromInsert();
      songs.push(song);
      next = await api("/api/playlist/items", jsonOptions("POST", {
        type: "song",
        refId: song.id,
        position,
      }));
    }

    insertedId = next?.items?.[position]?.id || null;
    insertState.busy = false;
    closeOverlay($("insert-mask"));
    applyPlaylist(next, { select: insertedId });
    showToast("已插入并选中，双击或按 Enter 才会改变大屏");
  } catch (error) {
    insertState.busy = false;
    $("insert-msg").textContent = error.message || "插入失败";
  } finally {
    confirmLabel.textContent = insertState.type === "song"
      ? "插入音乐"
      : insertState.type === "slide"
        ? "插入幻灯片"
        : "插入";
    updateInsertConfirm();
  }
}

async function refreshResources() {
  const [nextTemplates, nextSlides, nextSongs, nextPlaylist, nextLottery] = await Promise.all([
    api("/api/templates"),
    api("/api/slides"),
    api("/api/songs"),
    api("/api/playlist"),
    api("/api/lottery"),
  ]);
  templates = nextTemplates;
  slides = nextSlides;
  songs = nextSongs;
  playlist = nextPlaylist;
  lotteryData = nextLottery;
  if (!selectedItemId || !playlistItemById(selectedItemId)) {
    selectedItemId = playlistItemById(st?.playlist?.activeId || null)?.id
      || playlist.items[0]?.id
      || null;
  }
  playlistSignature = "";
  renderPlaylist();
  updateSelectionClasses();
  renderSelectedPanel();
  $("lottery-names").value = lotteryData.participants.join("\n");
  renderLottery();
  updateStageStatus();
}

function syncSlideFromState(state) {
  if (!state?.slide) return;
  const local = slides.find((slide) => slide.id === state.slide.id);
  if (!local) return;
  local.name = state.slide.name;
  if (JSON.stringify(local.slots) !== JSON.stringify(state.slide.slots)) {
    local.slots = state.slide.slots;
  }
  local.highlight = state.slide.highlight;
  updateRowsForSlide(local.id);
  if (selectedItem()?.refId === local.id) {
    $("selected-title").textContent = local.name || "未命名幻灯片";
    sendPreview();
  }
}

function onState(reason, state) {
  st = state;
  timerOffset = Date.now() - (state.timer?.now || Date.now());
  if (!initialSelectionDone) {
    initialSelectionDone = true;
    if (!selectedItemId) {
      selectedItemId = playlistItemById(state.playlist?.activeId || null)?.id
        || playlist.items[0]?.id
        || null;
      updateSelectionClasses();
      renderSelectedPanel();
    }
  }
  syncSlideFromState(state);
  renderTimer();
  renderLottery();
  updateStageStatus();
  updateMusicStage();
  updateProgramHighlightControls();
  if (reason === "playlist-config") {
    refreshPlaylistFromServer();
  }
}

function isTypingTarget(target) {
  return target instanceof HTMLElement && (
    target.matches("input, textarea, select") || target.isContentEditable
  );
}

function closeTopOverlay() {
  for (const mask of [$("help-mask"), $("insert-mask"), $("lottery-mask"), $("timer-mask")]) {
    if (overlayOpen(mask)) {
      closeOverlay(mask);
      return true;
    }
  }
  if (overlayOpen($("ui-mask"))) {
    resolveUi(false);
    return true;
  }
  return false;
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (closeTopOverlay()) {
      event.preventDefault();
      return;
    }
    if (!isTypingTarget(event.target)) {
      ws.send({ type: "stage.standby" });
      event.preventDefault();
    }
    return;
  }

  if (isTypingTarget(event.target) || overlayOpen($("insert-mask")) || overlayOpen($("help-mask")) || overlayOpen($("ui-mask"))) {
    return;
  }

  if (event.altKey && event.key === "ArrowLeft") {
    event.preventDefault();
    ws.send({ type: "stage.prev" });
    return;
  }
  if (event.altKey && event.key === "ArrowRight") {
    event.preventDefault();
    ws.send({ type: "stage.next" });
    return;
  }
  if (event.altKey && event.key === "ArrowUp") {
    event.preventDefault();
    moveSelected(-1);
    return;
  }
  if (event.altKey && event.key === "ArrowDown") {
    event.preventDefault();
    moveSelected(1);
    return;
  }
  if (event.altKey && event.key.toLowerCase() === "r") {
    event.preventDefault();
    if (st?.playlist?.breakaway) ws.send({ type: "stage.resume" });
    return;
  }
  if (event.altKey && event.key.toLowerCase() === "b") {
    event.preventDefault();
    ws.send({ type: "stage.blackout", on: !st?.blackout });
    return;
  }
  if (event.altKey && event.key.toLowerCase() === "t") {
    event.preventDefault();
    openDrawer("timer");
    return;
  }
  if (event.altKey && event.key.toLowerCase() === "l") {
    event.preventDefault();
    openDrawer("lottery");
    return;
  }
  if (event.altKey && event.key.toLowerCase() === "n") {
    event.preventDefault();
    openInsertDialog();
    return;
  }
  if (event.key === "?" && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    openOverlay($("help-mask"));
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    selectAdjacent(-1);
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    selectAdjacent(1);
    return;
  }
  if (event.key === "Enter" && selectedItemId) {
    event.preventDefault();
    activateItem(selectedItemId);
    return;
  }
  if (event.key === " " && !event.target.closest("button,a")) {
    event.preventDefault();
    togglePlayback();
  }
});

$("btn-add-item").onclick = () => openInsertDialog();
$("btn-shortcuts").onclick = () => openOverlay($("help-mask"));
$("help-close").onclick = () => closeOverlay($("help-mask"));
$("help-ok").onclick = () => closeOverlay($("help-mask"));
$("help-mask").addEventListener("click", (event) => {
  if (event.target === $("help-mask")) closeOverlay($("help-mask"));
});

$("btn-activate-selected").onclick = () => {
  if (selectedItemId) activateItem(selectedItemId);
};
$("btn-toggle-inspector").onclick = () => $("inspector-pane").classList.toggle("open");
$("btn-close-inspector").onclick = () => $("inspector-pane").classList.remove("open");

$("transport-prev").onclick = () => ws.send({ type: "stage.prev" });
$("transport-next").onclick = () => ws.send({ type: "stage.next" });
$("transport-resume").onclick = () => ws.send({ type: "stage.resume" });
$("transport-play").onclick = togglePlayback;
$("music-play").onclick = togglePlayback;
$("music-load").onclick = () => {
  if (selectedItem()?.type === "song") activateItem(selectedItem().id);
};
$("playlist-stop").onclick = async () => {
  if (!playlist.items.length) return;
  const ok = await uiDialog({
    title: "停止队列",
    body: "大屏会回到待命，当前音乐也会卸载。播放列表本身会保留。",
    okText: "停止",
    danger: true,
  });
  if (ok) ws.send({ type: "playlist.stop" });
};

$("tool-timer").onclick = () => openDrawer("timer");
$("tool-lottery").onclick = () => openDrawer("lottery");
$("tool-blackout").onclick = () => ws.send({ type: "stage.blackout", on: !st?.blackout });
$("tool-standby").onclick = () => ws.send({ type: "stage.standby" });

$("timer-close").onclick = () => closeOverlay($("timer-mask"));
$("timer-mask").addEventListener("click", (event) => {
  if (event.target === $("timer-mask")) closeOverlay($("timer-mask"));
});
document.querySelectorAll(".timer-presets [data-duration]").forEach((button) => {
  button.onclick = () => setTimerDuration(Number(button.dataset.duration));
});
$("timer-set").onclick = () => setTimerDuration($("timer-duration").value);
$("timer-duration").addEventListener("keydown", (event) => {
  if (event.key === "Enter") setTimerDuration($("timer-duration").value);
});
$("timer-start").onclick = () => {
  const timer = st?.timer || {};
  if (timer.status === "paused") ws.send({ type: "timer.start" });
  else ws.send({ type: "timer.start", duration: Math.max(1, Number($("timer-duration").value) || 300) });
};
$("timer-pause").onclick = () => ws.send({ type: "timer.pause" });
$("timer-reset").onclick = () => ws.send({ type: "timer.reset" });
setInterval(renderTimer, 250);

$("lottery-close-drawer").onclick = () => closeOverlay($("lottery-mask"));
$("lottery-mask").addEventListener("click", (event) => {
  if (event.target === $("lottery-mask")) closeOverlay($("lottery-mask"));
});
$("lottery-save").onclick = () => saveLottery();
$("lottery-draw").onclick = handleLotteryDraw;
$("lottery-close").onclick = () => {
  ws.send({ type: "lottery.close" });
  if (st?.playlist?.breakaway) ws.send({ type: "stage.resume" });
};
$("lottery-reset").onclick = async () => {
  const ok = await uiDialog({
    title: "清空抽签记录",
    body: "所有已抽中的人会重新回到抽取池，名单本身不会改变。",
    okText: "清空",
    danger: true,
  });
  if (!ok) return;
  try {
    lotteryData = await api("/api/lottery/reset", { method: "POST" });
    renderLottery();
  } catch (error) {
    showToast(error.message || "清空失败");
  }
};

$("insert-close").onclick = closeInsertDialog;
$("insert-cancel").onclick = closeInsertDialog;
$("insert-confirm").onclick = submitInsert;
$("insert-mask").addEventListener("click", (event) => {
  if (event.target === $("insert-mask")) closeInsertDialog();
});

const ws = connectWs({
  role: "admin",
  onState,
  onStatus(status) {
    const node = $("conn");
    node.classList.toggle("ok", status === "connected");
    node.textContent = status === "connected" ? "已连接" : "重连中";
  },
});

async function init() {
  try {
    await refreshResources();
    initialSelectionDone = true;
    updateSelectionClasses();
    renderSelectedPanel();
    renderTimer();
  } catch (error) {
    showToast(error.message || "加载失败，请确认服务已启动");
  }
}

init();
