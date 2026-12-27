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

// mode：ceil 用于「还剩多久」，floor 用于「已经用了多久」
const fmtTimer = (seconds, mode = "ceil") => {
  const raw = Math.max(0, Number(seconds) || 0);
  const total = mode === "floor" ? Math.floor(raw) : Math.ceil(raw);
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

let selectedItemId = null;
let initialSelectionDone = false;
let timerOffset = 0;
let previewReady = false;
let previewKey = "";
let playlistSignature = "";
let dragItemId = null;
let dragMarkKey = "";
let playlistRevision = 0;
let musicSeekDragging = false;
let programHighlightKey = "";
let lotteryControlKey = "";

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

/** 指针落点 → 插入位。中点以上算「插到本行之前」，中点以下继续往后找，
 *  最后兜底「插到末尾」，这样间隙、列表内边距和末尾空白都不会吞掉落点。 */
function dropTargetAt(clientY) {
  const list = $("playlist-list");
  const rows = list ? [...list.querySelectorAll(".playlist-row")] : [];
  if (!rows.length) return null;
  for (let i = 0; i < rows.length; i += 1) {
    const rect = rows[i].getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) {
      return { row: rows[i], position: i, after: false };
    }
  }
  return { row: rows[rows.length - 1], position: rows.length, after: true };
}

function clearDropMarks() {
  dragMarkKey = "";
  $("playlist-list")?.querySelectorAll(".drop-before,.drop-after")
    .forEach((node) => node.classList.remove("drop-before", "drop-after"));
}

function endPlaylistDrag() {
  dragItemId = null;
  clearDropMarks();
  const list = $("playlist-list");
  list?.classList.remove("is-sorting");
  list?.querySelectorAll(".playlist-row.dragging")
    .forEach((node) => node.classList.remove("dragging"));
}

/** 拖放绑在列表容器上（一次性），行级不再各挂一套：行会被整体重建，
 *  而容器常在，间隙/边距也一样能接住 dragover 与 drop。 */
function bindPlaylistDrag() {
  const list = $("playlist-list");
  if (!list || list.dataset.dragBound === "1") return;
  list.dataset.dragBound = "1";

  list.addEventListener("dragover", (event) => {
    if (!dragItemId) return;
    const target = dropTargetAt(event.clientY);
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const markKey = `${target.row.dataset.itemId}:${target.after ? "after" : "before"}`;
    if (markKey === dragMarkKey) return;
    clearDropMarks();
    dragMarkKey = markKey;
    // 落点等于原位时不画金线：画了却插不进去比不画更糟
    const from = itemIndex(dragItemId);
    if (target.position === from || target.position === from + 1) return;
    target.row.classList.add(target.after ? "drop-after" : "drop-before");
  });

  list.addEventListener("drop", (event) => {
    if (!dragItemId) return;
    event.preventDefault();
    const movingId = dragItemId;
    const target = dropTargetAt(event.clientY);
    endPlaylistDrag();
    if (target) dropPlaylistItem(movingId, target.position);
  });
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
          (() => {
            const signal = el("span", "on-air-signal row-live-signal");
            signal.setAttribute("aria-hidden", "true");
            signal.append(el("i"), el("i"), el("i"));
            return signal;
          })(),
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
      list.classList.add("is-sorting");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    });
    row.addEventListener("dragend", endPlaylistDrag);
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
  document.querySelectorAll(".playlist-row").forEach((row) => {
    const live = !!active && st?.mode !== "idle" && row.dataset.itemId === active.id;
    row.classList.toggle("is-live", live);
  });
  const selected = selectedItem();
  const isActive = !!selected && !!active && selected.id === active.id && st?.mode !== "idle";
  $("selected-live").classList.toggle("hidden", !isActive);
  $("selected-live").title = "此节目正在大屏";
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
  $("stage-empty").classList.toggle("hidden", hasItem);
  $("preview-shell").classList.toggle("hidden", !hasItem || item?.type !== "slide");
  $("music-stage").classList.toggle("hidden", !hasItem || item?.type !== "song");

  if (!hasItem) {
    $("selected-kicker").textContent = "SELECTED";
    $("selected-title").textContent = "从播放列表选择一项";
    $("selected-type").textContent = "未选择";
    $("selected-type").className = "kind-pill neutral";
    $("selected-live").classList.add("hidden");
    $("stage-hint").textContent = "预览不影响大屏";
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
    ? "预览不影响大屏"
    : "双击装填";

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
  // 高亮是页面自身的属性，预览按原件画（未上屏也照此显示，上屏后大屏同样如此）。
  const key = JSON.stringify(asset);
  if (key === previewKey) return;
  previewKey = key;
  $("preview-frame").contentWindow?.postMessage(
    { type: "preview-slide", slide: asset },
    location.origin,
  );
}

const previewFrame = $("preview-frame");

function previewOpened() {
  previewReady = true;
  previewKey = ""; // 重新握手后必须重发，不能靠 key 去重
  sendPreviewNow();
}

previewFrame.addEventListener("load", previewOpened);
// iframe 可能在模块执行前就已经加载完（本地静态页极快），后续收不到 load 事件，
// previewReady 会永远是 false → 预览一直停在待命屏、点谁都不更新。补一次主动握手。
if (previewFrame.contentDocument?.readyState === "complete") previewOpened();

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

// 歌词文件后缀决定大屏怎么解析：.yrc 逐词、.ttml 逐词 XML、.lrc 逐行
function lyricKindLabel(file) {
  if (!file) return "无歌词";
  const ext = file.toLowerCase().split(".").pop();
  if (ext === "yrc") return "已关联 YRC（逐词）";
  if (ext === "ttml") return "已关联 TTML（逐词）";
  return "已关联 LRC（自动识别逐行/逐词）";
}

function renderSongInspector(box, item, song) {
  const grid = el("div", "music-info-grid");
  addInfoBlock(grid, "曲名", song.title);
  addInfoBlock(grid, "歌手", song.artist || "未填写");
  addInfoBlock(grid, "音频文件", song.file);
  addInfoBlock(grid, "歌词", lyricKindLabel(song.lyrics_file));
  box.append(grid);

  const note = el("p", "field-note music-inspector-note");
  note.textContent = "双击左侧条目装填；播放控制位于中央。";
  box.append(note);

  const actions = [["fa-file-lines", song.lyrics_file ? "换歌词" : "加歌词", "",
                    () => pickLyrics(song)]];
  if (song.lyrics_file) {
    actions.push(["fa-eraser", "清歌词", "", () => clearLyrics(song)]);
  }
  actions.push(["fa-trash-can", "删除歌曲", "danger", () => deleteSongAsset(song)]);
  box.append(buildAssetActions("这首歌", actions, buildLyricOffset(song)));
}

function updateSlideName(slide, value) {
  slide.name = value;
  markLocalEdit(slide.id);
  const item = playlist.items.find((candidate) => candidate.type === "slide" && candidate.refId === slide.id);
  if (item) {
    updateRowsForSlide(slide.id);
    if (selectedItemId === item.id) $("selected-title").textContent = value || "未命名幻灯片";
  }
  sendPreview();
  ws.send({ type: "slide.update", slideId: slide.id, name: value });
}

const slotCommitTimers = new Map();

// 本地有尚未被服务端确认的编辑。编辑「已上屏」的页面时，progress/timer 等广播会带着
// 防抖之前的旧快照回来；syncSlideFromState 若照单全收，debounce 到期就会把旧内容提交上去——
// 输入框显示新值、磁盘和大屏却还是旧值，看起来像"打进去的字丢了"。
const localEdits = new Map();
const LOCAL_EDIT_GRACE_MS = 1500;

function markLocalEdit(slideId) {
  localEdits.set(slideId, Date.now());
}

function hasPendingEdit(slideId) {
  const at = localEdits.get(slideId);
  if (!at) return false;
  if (Date.now() - at > LOCAL_EDIT_GRACE_MS) {
    localEdits.delete(slideId); // 保险阀：迟迟没有回显就别永久挡住远程更新
    return false;
  }
  return true;
}

function updateSlideSlots(slide, { immediate = false } = {}) {
  markLocalEdit(slide.id);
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
    if (slot.editor === "hidden") continue;
    if (slot.type === "list") {
      box.append(buildListField(slide, slot));
      continue;
    }
    const isCode = slot.type === "code";
    const control = isCode || slot.type === "textarea"
      ? el("textarea", isCode ? "input code" : "input")
      : el("input", "input");
    if (isCode) {
      control.rows = 18;
      control.wrap = "off"; // 代码不自动换行，横向滚动更好读
      control.spellcheck = false;
    }
    control.value = slide.slots?.[slot.key] ?? "";
    control.placeholder = slot.label;
    const commit = () => {
      slide.slots[slot.key] = control.value;
      if (slot.key === "title") updateRowTitle(item);
      updateSlideSlots(slide);
      if (slot.key === "programs") updateProgramHighlightControls();
      updateLotteryControls();
    };
    control.oninput = commit;
    box.append(createField(
      slot.label,
      control,
      isCode
        ? "整页 HTML，在沙盒 iframe 里渲染：脚本可用，但访问不到本系统的页面与接口；样式请写进 <style>，别依赖外网。"
        : "",
    ));
    if (isCode) box.append(buildCodeImport(control, commit));
  }

  if (!template?.slots?.length) {
    box.append(el("p", "editor-hint", "此模板没有可编辑文字；它的内容由模板自身呈现。"));
  }

  if (slide.templateId === "program") {
    box.append(buildProgramHighlightSection(item, slide));
  }
  if (slide.templateId === "lottery") {
    box.append(buildLotterySection(slide));
  }

  box.append(buildAssetActions("这一页", [
    ["fa-clone", "复制此页", "", () => duplicateSlide(item, slide)],
    ["fa-trash-can", "删除此页", "danger", () => deleteSlideAsset(slide)],
  ]));
}

// ---------- 素材操作：复制 / 删除页面，换 / 清歌词，删除歌曲 ----------
function buildAssetActions(title, buttons, extra = null) {
  const section = el("div", "inspector-section");
  const head = el("div", "inspector-section-head");
  head.append(el("strong", null, title), el("span", null, "素材操作"));
  const row = el("div", "asset-actions");
  for (const [iconName, label, cls, onClick] of buttons) {
    const button = el("button", `btn btn-ghost btn-sm ${cls}`.trim());
    button.type = "button";
    button.append(icon(iconName), document.createTextNode(label));
    button.onclick = onClick;
    row.append(button);
  }
  section.append(head);
  if (extra) section.append(extra);
  section.append(row);
  return section;
}

// 歌词延迟微调：±5s、0.05s 一档，拖动时实时发 WS，大屏原地重排不打断音乐。
// 约定与服务端一致：正值 = 歌词延后（唱慢），负值 = 歌词提前（唱快）。
function buildLyricOffset(song) {
  const wrap = el("div", "lyric-offset");
  const head = el("div", "lyric-offset-head");
  const label = el("span", null, "歌词延迟微调");
  const value = el("strong", "lyric-offset-value");
  const reset = el("button", "mini-action");
  reset.type = "button";
  reset.textContent = "归零";
  head.append(label, value, reset);

  const slider = el("div", "slider slim");
  slider.setAttribute("role", "slider");
  slider.setAttribute("tabindex", "0");
  slider.setAttribute("aria-label", "歌词延迟微调");
  slider.setAttribute("aria-valuemin", "0");
  slider.setAttribute("aria-valuemax", "100");
  const track = el("div", "slider-track");
  track.append(el("div", "slider-fill"));
  slider.append(track, el("div", "slider-knob"));

  const toOffset = (pct) => Math.round((pct * 10 - 5) * 20) / 20;
  const toPct = (offset) => (Math.max(-5, Math.min(5, Number(offset) || 0)) + 5) / 10;
  const fmt = (offset) => offset === 0
    ? "0.00s（同步）"
    : `${offset > 0 ? "+" : ""}${offset.toFixed(2)}s（歌词${offset > 0 ? "延后" : "提前"}）`;

  let pending = 0, lastSent = 0;
  const sendOffset = (offset) => {
    song.lyricsOffset = offset;
    value.textContent = fmt(offset);
    slider.setAttribute("aria-valuetext", fmt(offset));
    const doSend = () => {
      lastSent = Date.now();
      pending = 0;
      ws.send({ type: "song.lyricsOffset", songId: song.id, offset });
    };
    clearTimeout(pending);
    const elapsed = Date.now() - lastSent;
    if (elapsed >= 60) doSend();
    else pending = setTimeout(doSend, 60 - elapsed);
  };

  const control = bindSlider(slider, {
    onInput: (pct) => sendOffset(toOffset(pct)),
    onChange: (pct) => sendOffset(toOffset(pct)),
  });
  const initial = toOffset(toPct(song.lyricsOffset));
  control.set(toPct(initial));
  value.textContent = fmt(initial);
  slider.setAttribute("aria-valuetext", fmt(initial));
  reset.onclick = () => {
    clearTimeout(pending);
    lastSent = 0;
    control.set(0.5);
    sendOffset(0);
  };
  wrap.append(head, slider, el("p", "field-note", "向左拖动歌词提前，向右拖动歌词延后；大屏实时生效。"));
  return wrap;
}

// ---------- 播放器模式与 AMLL 歌词样式 ----------
// 滑块只有两档：左=经典播放器，右=AMLL 播放器；样式设置仅影响 AMLL 模式。
const AMLL_FONTS = [
  { value: 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
    label: "系统默认（无衬线）" },
  { value: '"Microsoft YaHei", "PingFang SC", sans-serif', label: "微软雅黑" },
  { value: '"SimHei", "Heiti SC", sans-serif', label: "黑体" },
  { value: '"Songti SC", "SimSun", serif', label: "宋体" },
  { value: '"Kaiti SC", "KaiTi", serif', label: "楷体" },
  { value: 'Georgia, "Times New Roman", serif', label: "Georgia 衬线" },
];
const DEFAULT_AMLL = {
  fontFamily: AMLL_FONTS[0].value,
  fontSize: 48,
  fontWeight: 600,
  width: 720,
  alignPos: 50,
  infoFontFamily: AMLL_FONTS[0].value,
  infoFontSize: 40,
  infoFontWeight: 700,
  renderScale: 50,
  fps: 30,
  blurIntensity: 70,
};
let playerConfig = { mode: "classic", amll: { ...DEFAULT_AMLL } };
let playerControlsReady = false;
let pendingPlayerPatch = null, playerSendTimer = 0, lastPlayerSend = 0;
let modeControl = null;
const amllControls = {};
let fontCatalog = [], localFonts = [], fontTarget = "lyric";
let fontOptionsSignature = "";

function queuePlayerConfig(patch, immediate = false) {
  playerConfig = {
    mode: patch.mode ?? playerConfig.mode,
    amll: { ...playerConfig.amll, ...(patch.amll || {}) },
  };
  applyPlayerConfig(playerConfig);
  pendingPlayerPatch = {
    ...(pendingPlayerPatch || {}),
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    amll: { ...(pendingPlayerPatch?.amll || {}), ...(patch.amll || {}) },
  };
  const flush = () => {
    const config = pendingPlayerPatch;
    pendingPlayerPatch = null;
    lastPlayerSend = Date.now();
    ws.send({ type: "player.config", config });
  };
  clearTimeout(playerSendTimer);
  const wait = 60 - (Date.now() - lastPlayerSend);
  if (immediate || wait <= 0) flush();
  else playerSendTimer = setTimeout(flush, wait);
}

// 字体下拉：预设 + 已上传/已从本机安装的字体（统一以 @font-face 下发给大屏）
function syncFontSelect(id, value) {
  const select = $(id);
  if (!select || select.value === value) return;
  if (![...select.options].some((o) => o.value === value)) {
    const custom = el("option", null, "自定义字体");
    custom.value = value;
    select.append(custom);
  }
  select.value = value;
}

function fillFontOptions() {
  const sig = JSON.stringify(fontCatalog.map((f) => [f.family, f.label, f.source]));
  if (sig !== fontOptionsSignature) {
    fontOptionsSignature = sig;
    for (const id of ["amll-font", "amll-info-font"]) {
      const select = $(id);
      if (!select) continue;
      select.replaceChildren();
      for (const f of AMLL_FONTS) {
        const opt = el("option", null, f.label);
        opt.value = f.value;
        select.append(opt);
      }
      const group = el("optgroup");
      group.label = "已上传 / 本机字体";
      for (const f of fontCatalog) {
        const opt = el("option", null, `${f.label}（${f.source === "local" ? "本机" : "上传"}）`);
        opt.value = `"${f.family}", sans-serif`;
        group.append(opt);
      }
      select.append(group);
    }
  }
  syncFontSelect("amll-font", playerConfig.amll.fontFamily);
  syncFontSelect("amll-info-font", playerConfig.amll.infoFontFamily);
}

async function refreshFontOptions() {
  try {
    const data = await api("/api/fonts");
    fontCatalog = Array.isArray(data.uploaded) ? data.uploaded : [];
    localFonts = Array.isArray(data.local) ? data.local : [];
  } catch {
    fontCatalog = [];
  }
  fillFontOptions();
  renderLocalFontList();
}

function renderLocalFontList() {
  const list = $("amll-local-font-list");
  if (!list) return;
  const q = ($("amll-local-font-search")?.value || "").trim().toLowerCase();
  const hits = localFonts.filter((f) => !q || f.toLowerCase().includes(q));
  list.replaceChildren();
  if (!hits.length) {
    list.append(el("p", "field-note", q ? "没有匹配的字体" : "未探测到本机字体"));
    return;
  }
  for (const family of hits.slice(0, 60)) {
    const btn = el("button", "local-font-item", family);
    btn.type = "button";
    btn.onclick = () => applyLocalFont(family);
    list.append(btn);
  }
  if (hits.length > 60) {
    list.append(el("p", "field-note", `仅显示前 60 项，输入关键字缩小范围（共 ${hits.length} 项）`));
  }
}

function fontTargetKey() {
  return fontTarget === "info" ? "infoFontFamily" : "fontFamily";
}

function fontMsg(text, isError = false) {
  const p = $("amll-font-msg");
  if (!p) return;
  p.textContent = text;
  p.classList.toggle("error", isError);
}

async function applyLocalFont(family) {
  try {
    fontMsg(`正在下发字体「${family}」…`);
    const font = await api("/api/fonts/local", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family }),
    });
    await refreshFontOptions();
    queuePlayerConfig({ amll: { [fontTargetKey()]: `"${font.family}", sans-serif` } }, true);
    fontMsg(`已启用本机字体「${family}」并同步到大屏`);
  } catch (err) {
    fontMsg(err.message || "字体下发失败", true);
  }
}

async function uploadFontFile(file) {
  if (!file) return;
  try {
    fontMsg(`正在上传字体「${file.name}」…`);
    const form = new FormData();
    form.append("file", file);
    const font = await api("/api/fonts/upload", { method: "POST", body: form });
    await refreshFontOptions();
    queuePlayerConfig({ amll: { [fontTargetKey()]: `"${font.family}", sans-serif` } }, true);
    fontMsg(`已上传并启用「${font.label}」，大屏自动加载`);
  } catch (err) {
    fontMsg(err.message || "字体上传失败", true);
  }
}

function openLocalFontPicker(target) {
  fontTarget = target;
  $("amll-local-font-target").textContent =
    target === "info" ? "本机字体（应用到左侧歌曲信息）" : "本机字体（应用到歌词）";
  $("amll-local-font-panel").classList.remove("hidden");
  $("amll-local-font-search").value = "";
  fontMsg("");
  renderLocalFontList();
  $("amll-local-font-search").focus();
}

function applyPlayerConfig(cfg) {
  if (!cfg) return;
  playerConfig = {
    mode: cfg.mode === "amll" ? "amll" : "classic",
    amll: { ...DEFAULT_AMLL, ...(cfg.amll || {}) },
  };
  const a = playerConfig.amll;
  fillFontOptions();
  if (!playerControlsReady) return;
  const amll = playerConfig.mode === "amll";
  const label = amll ? "AMLL 歌词播放器" : "经典播放器";
  $("player-mode-label").textContent = label;
  $("player-mode-slider").setAttribute("aria-valuenow", amll ? "1" : "0");
  $("player-mode-slider").setAttribute("aria-valuetext", label);
  modeControl.set(amll ? 1 : 0);

  const set = (key, value, pct) => {
    amllControls[key].set(pct);
    $(`amll-${key}-value`).textContent = value;
  };
  set("font-size", `${a.fontSize} px`, (a.fontSize - 24) / 72);
  set("font-weight", `${a.fontWeight}`, (a.fontWeight - 100) / 800);
  set("width", `${a.width} px`, (a.width - 300) / 3700);
  set("align-pos", `${a.alignPos}%`, a.alignPos / 100);
  set("info-font-size", `${a.infoFontSize} px`, (a.infoFontSize - 20) / 60);
  set("info-font-weight", `${a.infoFontWeight}`, (a.infoFontWeight - 100) / 800);
  set("render-scale", `${a.renderScale}%`, (a.renderScale - 25) / 125);
  set("fps", `${a.fps} FPS`, (a.fps - 15) / 105);
  set("blur-intensity", `${a.blurIntensity}%`, a.blurIntensity / 100);
}

function initPlayerControls() {
  fillFontOptions();
  const setMode = (pct) => {
    const mode = pct >= 0.5 ? "amll" : "classic";
    if (mode === playerConfig.mode) {
      modeControl.set(mode === "amll" ? 1 : 0);
      return;
    }
    queuePlayerConfig({ mode }, true);
  };
  modeControl = bindSlider($("player-mode-slider"), {
    onInput: setMode,
    onChange: setMode,
  });
  // 滑块：pct ∈ [0,1] → 配置值
  const sliderSpecs = [
    ["font-size", "fontSize", (p) => Math.round((24 + p * 72) / 2) * 2],
    ["font-weight", "fontWeight", (p) => Math.round((100 + p * 800) / 25) * 25],
    ["width", "width", (p) => Math.round((300 + p * 3700) / 10) * 10],
    ["align-pos", "alignPos", (p) => Math.round(p * 100)],
    ["info-font-size", "infoFontSize", (p) => Math.round(20 + p * 60)],
    ["info-font-weight", "infoFontWeight", (p) => Math.round((100 + p * 800) / 25) * 25],
    ["render-scale", "renderScale", (p) => Math.round(25 + p * 125)],
    ["fps", "fps", (p) => Math.round(15 + p * 105)],
    ["blur-intensity", "blurIntensity", (p) => Math.round(p * 100)],
  ];
  for (const [id, key, convert] of sliderSpecs) {
    amllControls[id] = bindSlider($(`amll-${id}-slider`), {
      onInput: (pct) => queuePlayerConfig({ amll: { [key]: convert(pct) } }),
      onChange: (pct) => queuePlayerConfig({ amll: { [key]: convert(pct) } }),
    });
  }
  $("amll-font").onchange = (e) => queuePlayerConfig(
    { amll: { fontFamily: e.target.value } }, true,
  );
  $("amll-info-font").onchange = (e) => queuePlayerConfig(
    { amll: { infoFontFamily: e.target.value } }, true,
  );
  const uploadInput = $("amll-font-upload-input");
  for (const [btnId, target] of [["amll-upload-lyric-font", "lyric"],
                                 ["amll-upload-info-font", "info"]]) {
    $(btnId).onclick = () => {
      fontTarget = target;
      fontMsg("");
      uploadInput.value = "";
      uploadInput.click();
    };
  }
  uploadInput.onchange = () => uploadFontFile(uploadInput.files?.[0]);
  $("amll-local-lyric-font").onclick = () => openLocalFontPicker("lyric");
  $("amll-local-info-font").onclick = () => openLocalFontPicker("info");
  $("amll-local-font-close").onclick = () => $("amll-local-font-panel").classList.add("hidden");
  $("amll-local-font-search").oninput = renderLocalFontList;
  $("amll-reset").onclick = () => {
    queuePlayerConfig({ amll: { ...DEFAULT_AMLL } }, true);
    fontMsg("");
  };
  $("btn-player-style").onclick = () => openDrawer("player");
  $("player-close").onclick = () => closeOverlay($("player-mask"));
  $("player-mask").addEventListener("click", (event) => {
    if (event.target === $("player-mask")) closeOverlay($("player-mask"));
  });
  playerControlsReady = true;
  applyPlayerConfig(playerConfig);
  refreshFontOptions();
}

// 代码槽位（自定义 HTML 页）：从本地 .html 文件读入，省得手贴一大段
function buildCodeImport(control, onLoaded) {
  const wrap = el("div", "code-import");
  const input = el("input");
  input.type = "file";
  input.accept = ".html,.htm,text/html";
  input.hidden = true;
  const button = el("button", "btn btn-ghost btn-sm");
  button.type = "button";
  button.append(icon("fa-file-arrow-up"), document.createTextNode("从 .html 文件导入"));
  button.onclick = () => input.click();
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      control.value = await file.text();
      onLoaded(); // 走和手打一样的提交路径：预览、列表、防抖广播都一致
      showToast(`已导入 ${file.name}，内容已同步`);
    } catch {
      showToast("读取文件失败");
    }
    input.value = "";
  };
  wrap.append(input, button);
  return wrap;
}

function pickLyrics(song) {
  const input = el("input");
  input.type = "file";
  input.accept = ".lrc,.yrc,.ttml";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append("lyric", file);
    try {
      const updated = await api(`/api/songs/${encodeURIComponent(song.id)}/lyrics`,
                                { method: "POST", body: form });
      Object.assign(song, updated);
      renderInspector();
      showToast("歌词已更新，大屏会按新歌词重新定位");
    } catch (error) {
      showToast(error.message || "歌词更新失败");
    }
  };
  input.click();
}

async function clearLyrics(song) {
  const ok = await uiDialog({
    title: "清除歌词",
    body: `「${song.title || "这首歌"}」的歌词文件会被删除，大屏改为纯文本歌词或不再显示歌词。`,
    okText: "清除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/songs/${encodeURIComponent(song.id)}/lyrics`, { method: "DELETE" });
    song.lyrics_file = null;
    renderInspector();
    showToast("歌词已清除");
  } catch (error) {
    showToast(error.message || "清除失败");
  }
}

async function deleteSongAsset(song) {
  const ok = await uiDialog({
    title: "删除歌曲",
    body: `将从曲库彻底删除「${song.title || song.file}」，音频、封面、歌词文件一并移除，导播列表里引用它的条目也会一起消失。\n此操作不可恢复。`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/songs/${encodeURIComponent(song.id)}`, { method: "DELETE" });
    songs = songs.filter((candidate) => candidate.id !== song.id);
    await refreshResources();
    showToast("已从曲库删除");
  } catch (error) {
    showToast(error.message || "删除失败");
  }
}

async function duplicateSlide(item, slide) {
  try {
    const copy = await api(`/api/slides/${encodeURIComponent(slide.id)}/duplicate`,
                           { method: "POST" });
    slides.push(copy);
    // 复制出来的页面立刻插到当前页之后：列表里只有顺序，看不见的页面等于不存在
    const position = Math.max(0, itemIndex(item.id)) + 1;
    const next = await api("/api/playlist/items", jsonOptions("POST", {
      type: "slide", refId: copy.id, position,
    }));
    const insertedId = next?.items?.[position]?.id || null;
    applyPlaylist(next, { select: insertedId, keepSelection: false });
    showToast("已复制并插到当前页之后，双击后才会改变大屏");
  } catch (error) {
    showToast(error.message || "复制失败");
  }
}

async function deleteSlideAsset(slide) {
  const refs = playlist.items.filter(
    (candidate) => candidate.type === "slide" && candidate.refId === slide.id,
  ).length;
  const onAir = activeItem()?.refId === slide.id && activeItem()?.type === "slide";
  const where = refs
    ? `导播列表里引用它的 ${refs} 个条目也会一起移除`
    : "它当前不在导播列表里";
  const ok = await uiDialog({
    title: "删除页面",
    body: `将从内容库彻底删除「${slide.name || "未命名幻灯片"}」，${where}${onAir ? "，大屏会退回待命屏" : ""}。\n此操作不可恢复。`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/slides/${encodeURIComponent(slide.id)}`, { method: "DELETE" });
    slides = slides.filter((candidate) => candidate.id !== slide.id);
    await refreshResources();
    showToast("页面已删除");
  } catch (error) {
    showToast(error.message || "删除失败");
  }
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
        updateLotteryControls();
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
        updateLotteryControls();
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
    updateLotteryControls();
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
  head.append(el("strong", null, "节目高亮"), el("span", null, "可随时切换，上屏即生效"));
  const list = el("div", "program-highlight-list");
  list.id = "program-highlight-list";
  section.append(head, list);
  requestAnimationFrame(() => updateProgramHighlightControls());
  return section;
}

function setSlideHighlight(slide, index) {
  // 高亮是这页自己的属性：本地先改，预览/缩略图立刻跟上，再让服务端写盘；
  // 上屏中的页面服务端会额外广播，大屏无需等回显。
  slide.highlight = index;
  programHighlightKey = "";
  updateProgramHighlightControls();
  if (selectedItem()?.type === "slide" && selectedItem()?.refId === slide.id) {
    sendPreview();
  }
  ws.send({ type: "slide.highlight", slideId: slide.id, index });
}

function updateProgramHighlightControls() {
  const list = $("program-highlight-list");
  if (!list) return;
  const item = selectedItem();
  const slide = item?.type === "slide" ? assetFor(item) : null;
  if (!slide || slide.templateId !== "program") return;
  // 高亮是持久化属性：未上屏也能选，会跟着页面上屏；上屏中则取运行时真值。
  const onScreen = st?.mode === "slide" && st?.slide?.id === slide.id;
  const current = onScreen ? st?.slide?.highlight ?? -1 : slide.highlight ?? -1;
  const programs = slide.slots?.programs || [];
  const key = JSON.stringify([item.id, onScreen, current, programs]);
  if (key === programHighlightKey) return;
  programHighlightKey = key;
  const head = list.parentElement?.querySelector(".inspector-section-head");
  head?.querySelector(".mini-action")?.remove();
  head?.querySelector("span")?.replaceChildren(
    document.createTextNode(onScreen ? "点击切换，立即同步大屏" : "上屏时按此高亮播放"),
  );
  list.textContent = "";
  if (!programs.length) {
    list.append(el("p", "editor-hint", "先在节目列表中加入节目。"));
    return;
  }
  programs.forEach((program, index) => {
    const row = el("button", "program-highlight-row");
    row.type = "button";
    row.classList.toggle("current", index === current);
    row.append(icon("fa-crosshairs"), el("span", null, program || "未命名节目"));
    row.onclick = () => setSlideHighlight(slide, index);
    list.append(row);
  });
  const clear = el("button", "mini-action");
  clear.type = "button";
  clear.title = "清除高亮";
  clear.setAttribute("aria-label", "清除高亮");
  clear.append(icon("fa-ban"));
  clear.onclick = () => setSlideHighlight(slide, -1);
  head?.append(clear);
}

function cleanLotteryNames(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  return values
    .map((value) => String(value ?? "").trim())
    .filter((value) => value && !seen.has(value) && seen.add(value));
}

function buildLotterySection(slide) {
  lotteryControlKey = "";
  const section = el("section", "inspector-section lottery-controls");
  section.id = "lottery-controls";
  const head = el("div", "inspector-section-head");
  head.append(el("strong", null, "抽取控制"), el("span", null, "结果实时写入当前页面"));
  const hint = el("p", "lottery-control-hint");
  hint.id = "lottery-control-hint";
  const actions = el("div", "lottery-control-actions");
  const draw = el("button", "btn btn-primary btn-sm");
  draw.type = "button";
  draw.id = "lottery-draw-button";
  draw.append(icon("fa-dice"), el("span", null, "抽取一位"));
  draw.onclick = () => drawLotteryWinner(slide);
  const reset = el("button", "btn btn-ghost btn-sm");
  reset.type = "button";
  reset.id = "lottery-reset-button";
  reset.append(icon("fa-rotate-left"), el("span", null, "重置抽取"));
  reset.onclick = () => resetLottery(slide);
  actions.append(draw, reset);
  section.append(head, hint, actions);
  requestAnimationFrame(updateLotteryControls);
  return section;
}

function updateLotteryControls() {
  const hint = $("lottery-control-hint");
  const draw = $("lottery-draw-button");
  const reset = $("lottery-reset-button");
  if (!hint || !draw || !reset) return;
  const item = selectedItem();
  const slide = item?.type === "slide" ? assetFor(item) : null;
  if (!slide || slide.templateId !== "lottery") return;
  const participants = cleanLotteryNames(slide.slots?.participants);
  const drawnSet = new Set(cleanLotteryNames(slide.slots?.drawn));
  const remaining = participants.filter((name) => !drawnSet.has(name));
  const key = JSON.stringify([slide.id, participants, [...drawnSet], slide.slots?.winner || ""]);
  if (key === lotteryControlKey) return;
  lotteryControlKey = key;
  hint.textContent = participants.length
    ? `共 ${participants.length} 人，已抽 ${participants.length - remaining.length} 人，剩余 ${remaining.length} 人。`
    : "先在左侧「参与名单」中加入名字。";
  draw.disabled = !remaining.length;
  reset.disabled = !drawnSet.size && !String(slide.slots?.winner || "").trim();
}

function commitLotterySlots(slide) {
  updateRowsForSlide(slide.id);
  sendPreview();
  clearTimeout(slotCommitTimers.get(slide.id));
  slotCommitTimers.delete(slide.id);
  ws.send({ type: "slide.update", slideId: slide.id, slots: slide.slots });
  updateLotteryControls();
}

function drawLotteryWinner(slide) {
  const participants = cleanLotteryNames(slide.slots?.participants);
  const drawn = cleanLotteryNames(slide.slots?.drawn);
  const drawnSet = new Set(drawn);
  const remaining = participants.filter((name) => !drawnSet.has(name));
  if (!remaining.length) return;
  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  const winner = remaining[random[0] % remaining.length];
  slide.slots.winner = winner;
  slide.slots.drawn = [...drawn, winner];
  commitLotterySlots(slide);
  showToast(`抽中「${winner}」`);
}

function resetLottery(slide) {
  slide.slots.winner = "";
  slide.slots.drawn = [];
  commitLotterySlots(slide);
  showToast("抽取记录已重置");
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
  $("music-play").disabled = !active;
  $("stage-hint").textContent = active ? "播放与切歌手动" : "双击装填";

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
  $("music-play").setAttribute("aria-label", playing ? "暂停当前音乐" : "播放当前音乐");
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
  const standby = !!active && st?.mode === "idle";
  let status = "待命";
  let meta = "尚未上屏";
  let live = false;

  if (standby) {
    status = "待命";
    meta = `队列 ${st.playlist.index + 1}/${st.playlist.total} 已保留`;
  } else if (active) {
    status = itemTitle(active);
    meta = `队列 ${st.playlist.index + 1}/${st.playlist.total} · ${active.type === "song" ? "音乐" : templateName(assetFor(active)?.templateId)}`;
    live = true;
  }

  const now = $("transport-now-dot").parentElement;
  $("transport-now-title").textContent = status;
  $("transport-now-meta").textContent = active
    ? standby
      ? `第 ${st.playlist.index + 1} / ${st.playlist.total} 项 · 双击恢复`
      : `第 ${st.playlist.index + 1} / ${st.playlist.total} 项 · ${itemMeta(active)}`
    : meta;
  now.classList.toggle("live", live);

  $("transport-prev").disabled = !playlist.items.length;
  $("transport-next").disabled = !playlist.items.length;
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

function markTimerPreset(duration) {
  document.querySelectorAll(".timer-presets [data-duration]").forEach((button) => {
    button.classList.toggle("active", Number(button.dataset.duration) === Math.round(duration));
  });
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
  // 进度条 = 剩余占比（从右往左收缩），与大屏悬浮层同语义
  const duration = timer.duration || 0;
  const ratio = duration > 0 ? Math.min(1, Math.max(0, shown / duration)) : 0;
  $("timer-bar-fill").style.transform = `scaleX(${ratio.toFixed(4)})`;
  $("timer-elapsed").textContent = fmtTimer(Math.max(0, duration - shown), "floor");
  $("timer-total").textContent = fmtTimer(duration, "floor");
  $("timer-foot").classList.toggle("urgent", urgent);

  $("timer-start").querySelector("span").textContent = timer.status === "paused"
    ? "继续"
    : timer.status === "running"
      ? "计时中"
      : "开始";
  $("timer-start").disabled = timer.status === "running";
  $("timer-pause").disabled = timer.status !== "running";
  markTimerPreset(Number(timer.duration) || 300);

  const chip = $("timer-chip");
  chip.classList.toggle("hidden", timer.status === "idle");
  if (timer.status === "paused") chip.textContent = `暂停 ${fmtTimer(shown)}`;
  else if (timer.status === "ended") chip.textContent = "时间到";
  else chip.textContent = fmtTimer(shown);
}

function setTimerDuration(seconds) {
  const value = Math.max(1, Math.min(86400, Math.round(Number(seconds) || 300)));
  $("timer-duration").value = String(value);
  markTimerPreset(value);
  ws.send({ type: "timer.set", duration: value });
}

function openDrawer(name) {
  closeAllDrawers();
  openOverlay($(`${name}-mask`));
  if (name === "timer") renderTimer();
  if (name === "player") applyPlayerConfig(playerConfig);
}

function closeAllDrawers() {
  closeOverlay($("timer-mask"));
  closeOverlay($("player-mask"));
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
    titleTouched: false,
    artistTouched: false,
    coverTouched: false,
    detectedCover: null,
    probeSeq: 0,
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
  titleTouched: false,
  artistTouched: false,
  coverTouched: false,
  detectedCover: null,
  probeSeq: 0,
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

function dataUrlToFile(dataUrl, name) {
  const [head, b64] = String(dataUrl).split(",");
  const mime = /data:([^;]+)/.exec(head)?.[1] || "image/jpeg";
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], name, { type: mime });
}

// 选择音频后预读 ID3 / MP4 / FLAC / Ogg / WAV 标签并自动填表。
// 每个字段用 touched 标记守住「用户手动改过就不覆盖」。
async function probeAudioFile(file) {
  const seq = ++insertState.probeSeq;
  insertState.detectedCover = null;
  const titleInput = $("insert-song-title");
  const artistInput = $("insert-song-artist");
  const hint = $("insert-meta-hint");
  const coverRow = $("insert-cover-row");
  const thumb = $("insert-cover-thumb");
  const note = $("insert-cover-note");
  if (titleInput && !insertState.titleTouched) titleInput.value = "";
  if (artistInput && !insertState.artistTouched) artistInput.value = "";
  if (coverRow) coverRow.classList.add("hidden");
  if (hint) hint.textContent = "选择音频后自动读取歌名、歌手和内嵌封面；手动修改后以手动填写为准。";
  if (!file) return;
  if (hint) hint.textContent = "正在读取音频标签…";
  try {
    const form = new FormData();
    form.append("file", file);
    const meta = await api("/api/songs/probe", { method: "POST", body: form });
    if (insertState.probeSeq !== seq) return; // 期间换了音频，丢弃旧结果
    if (titleInput && !insertState.titleTouched && meta.title) titleInput.value = meta.title;
    if (artistInput && !insertState.artistTouched && meta.artist) artistInput.value = meta.artist;
    if (meta.cover && !insertState.coverTouched) {
      insertState.detectedCover = { dataUrl: meta.cover, ext: meta.coverExt || ".jpg" };
      if (thumb) thumb.src = meta.cover;
      if (note) note.textContent = "已从音频读取内嵌封面";
      if (coverRow) coverRow.classList.remove("hidden");
    }
    const found = [meta.title && "歌名", meta.artist && "歌手", meta.cover && "封面"].filter(Boolean);
    if (hint) hint.textContent = found.length
      ? `已从音频标签自动填充${found.join("、")}；手动修改后以你的填写为准。`
      : "音频中未找到歌名、歌手或内嵌封面，可手动填写。";
  } catch {
    if (insertState.probeSeq === seq && hint) hint.textContent = "读取音频标签失败，可直接手动填写。";
  }
}

function onManualCover(file) {
  insertState.coverTouched = true;
  insertState.detectedCover = null;
  const coverRow = $("insert-cover-row");
  const thumb = $("insert-cover-thumb");
  const note = $("insert-cover-note");
  if (!file) {
    if (coverRow) coverRow.classList.add("hidden");
    return;
  }
  if (thumb) thumb.src = URL.createObjectURL(file);
  if (note) note.textContent = "使用手动选择的封面";
  if (coverRow) coverRow.classList.remove("hidden");
}

function renderSongUpload(body) {
  const form = el("div", "upload-form");
  const audio = fileField("insert-audio", "音频文件（必填）", ".mp3,.m4a,.aac,.ogg,.wav,.flac");
  audio.classList.add("wide");
  form.append(audio);

  const title = el("div", "field");
  title.append(el("label", "field-label", "标题"));
  const titleInput = el("input", "input");
  titleInput.id = "insert-song-title";
  titleInput.placeholder = "留空则读取音频标签，否则用文件名";
  titleInput.oninput = () => { insertState.titleTouched = true; };
  title.append(titleInput);

  const artist = el("div", "field");
  artist.append(el("label", "field-label", "歌手"));
  const artistInput = el("input", "input");
  artistInput.id = "insert-song-artist";
  artistInput.placeholder = "留空则读取音频标签";
  artistInput.oninput = () => { insertState.artistTouched = true; };
  artist.append(artistInput);
  const coverField = fileField("insert-cover", "封面图片（留空读内嵌封面）", "image/*");
  form.append(title, artist, coverField,
    fileField("insert-lyric", "歌词（LRC / YRC / TTML）", ".lrc,.yrc,.ttml"));

  const coverRow = el("div", "upload-cover-row hidden");
  coverRow.id = "insert-cover-row";
  const thumb = el("img", "upload-cover-thumb");
  thumb.id = "insert-cover-thumb";
  thumb.alt = "封面预览";
  const note = el("span", "upload-cover-note");
  note.id = "insert-cover-note";
  coverRow.append(thumb, note);
  form.append(coverRow);

  const hint = el("p", "field-note upload-hint");
  hint.id = "insert-meta-hint";
  hint.textContent = "选择音频后自动读取歌名、歌手和内嵌封面；手动修改后以手动填写为准。";
  form.append(hint);

  audio.querySelector("input").addEventListener("change", () => probeAudioFile($("insert-audio").files?.[0]));
  coverField.querySelector("input").addEventListener("change", () => onManualCover($("insert-cover").files?.[0]));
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
  if (cover) {
    form.append("cover", cover);
  } else if (insertState.detectedCover) {
    form.append("cover", dataUrlToFile(insertState.detectedCover.dataUrl,
      `cover${insertState.detectedCover.ext}`));
  }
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
    showToast("已插入并选中，双击后才会改变大屏");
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
  const [nextTemplates, nextSlides, nextSongs, nextPlaylist] = await Promise.all([
    api("/api/templates"),
    api("/api/slides"),
    api("/api/songs"),
    api("/api/playlist"),
  ]);
  templates = nextTemplates;
  slides = nextSlides;
  songs = nextSongs;
  playlist = nextPlaylist;
  if (!selectedItemId || !playlistItemById(selectedItemId)) {
    selectedItemId = playlistItemById(st?.playlist?.activeId || null)?.id
      || playlist.items[0]?.id
      || null;
  }
  playlistSignature = "";
  renderPlaylist();
  updateSelectionClasses();
  renderSelectedPanel();
  updateStageStatus();
}

function syncSlideFromState(state) {
  if (!state?.slide) return;
  const local = slides.find((slide) => slide.id === state.slide.id);
  if (!local) return;
  const sameSlots = JSON.stringify(local.slots) === JSON.stringify(state.slide.slots);
  const sameName = local.name === state.slide.name;
  // 服务端已经追上本地编辑：解除保护，照常同步
  if (sameSlots && sameName) localEdits.delete(local.id);
  if (hasPendingEdit(local.id)) {
    // 这份快照是防抖之前的旧值，不能覆盖本地输入（否则 debounce 到期会把旧内容提交上去）。
    // 只同步与文本无关的独立属性：高亮是即时发送的，不存在"未提交"状态。
    local.highlight = state.slide.highlight;
    return;
  }
  local.name = state.slide.name;
  if (!sameSlots) local.slots = state.slide.slots;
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
  // 上屏/待命都会改变预览该不该画高亮，这里无条件走一次（内部按内容去重）
  sendPreview();
  syncTimerState(state.timer);
  applyPlayerConfig(state.player);
  updateStageStatus();
  updateMusicStage();
  updateProgramHighlightControls();
  updateLotteryControls();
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
  for (const mask of [$("help-mask"), $("insert-mask"), $("timer-mask"), $("player-mask")]) {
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

  if (isTypingTarget(event.target) || overlayOpen($("insert-mask")) || overlayOpen($("help-mask"))
      || overlayOpen($("ui-mask")) || overlayOpen($("player-mask"))
      || event.target instanceof HTMLElement && event.target.closest(".slider")) {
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
  if (event.altKey && event.key.toLowerCase() === "t") {
    event.preventDefault();
    openDrawer("timer");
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

$("btn-shortcuts").onclick = () => openOverlay($("help-mask"));
$("help-close").onclick = () => closeOverlay($("help-mask"));
$("help-ok").onclick = () => closeOverlay($("help-mask"));
$("help-mask").addEventListener("click", (event) => {
  if (event.target === $("help-mask")) closeOverlay($("help-mask"));
});

$("btn-toggle-inspector").onclick = () => $("inspector-pane").classList.toggle("open");
$("btn-close-inspector").onclick = () => $("inspector-pane").classList.remove("open");

$("transport-prev").onclick = () => ws.send({ type: "stage.prev" });
$("transport-next").onclick = () => ws.send({ type: "stage.next" });
$("music-play").onclick = togglePlayback;

$("tool-timer").onclick = () => openDrawer("timer");
// 歌词翻译工作台是独立页面：新标签打开，免得打断正在排的导播台
$("tool-lyrics").onclick = () => window.open("/lyrics", "_blank", "noopener");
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
    bindPlaylistDrag();
    initPlayerControls();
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
