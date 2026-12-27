// 歌词翻译工作台：选歌 → 逐行填翻译 → 写回服务器（正在播这首歌的大屏立刻重排）。
// 解析 / 写回格式全在 lyrics-edit.js（纯函数），这里只管界面与请求。
import { decodeLyricText } from "./lyrics.js";
import { formatTag, parseEditable, serializeEditable, transStats } from "./lyrics-edit.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

const KIND_LABEL = { yrc: "逐词 YRC", lrc: "逐行 LRC", ttml: "逐词 TTML", plain: "纯文本" };

let songs = [];
let current = null; // { song, rows, kind, ext, dirty, encoding }
let pasteOpen = false;

const lyricExt = (file) => {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(file || ""));
  return m ? `.${m[1].toLowerCase()}` : "";
};

async function api(path, options = {}) {
  const res = await fetch(path, options);
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).detail || ""; } catch { /* 忽略 */ }
    throw new Error(detail || `请求失败（${res.status}）`);
  }
  return res.json();
}

function toast(message, isError = false) {
  const node = $("toast");
  node.textContent = message;
  node.classList.toggle("error", isError);
  node.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 2600);
}

// 中文歌词常见 UTF-8 / GBK 两种编码：这里顺便识别出来，保存时统一转成 UTF-8
function decodeWithEncoding(buffer) {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buffer), encoding: "utf-8" };
  } catch {
    return { text: decodeLyricText(buffer), encoding: "gbk" };
  }
}

function icon(name) {
  const node = el("i", `fa-solid ${name}`);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function button(iconName, label, cls, onClick, id = "") {
  const node = el("button", cls);
  node.type = "button";
  if (id) node.id = id;
  node.append(icon(iconName), document.createTextNode(label));
  node.onclick = onClick;
  return node;
}

// ---------- 曲库 ----------
function renderSongs() {
  const list = $("song-list");
  list.textContent = "";
  if (!songs.length) {
    list.append(el("p", "lyr-empty", "曲库还是空的。先去导播台「插入 → 音乐 → 上传」加一首歌。"));
    return;
  }
  for (const song of songs) {
    const node = el("button", "song-item");
    node.type = "button";
    node.classList.toggle("active", current?.song.id === song.id);
    const copy = el("span", "song-copy");
    copy.append(
      el("strong", null, song.title || "未命名音乐"),
      el("span", null, song.artist || "未填写歌手"),
    );
    const ext = lyricExt(song.lyrics_file);
    node.append(copy, el("span", `badge ${song.lyrics_file ? "on" : ""}`,
      song.lyrics_file ? ext.replace(".", "").toUpperCase() : "无歌词"));
    node.onclick = () => selectSong(song.id);
    list.append(node);
  }
}

async function selectSong(id, { force = false } = {}) {
  const song = songs.find((s) => s.id === id);
  if (!song) return;
  if (!force && current?.dirty
      && !confirm("当前歌词有未保存的修改，切换会丢弃。确定切换？")) return;
  current = {
    song,
    rows: [],
    kind: "plain",
    ext: lyricExt(song.lyrics_file) || ".lrc",
    dirty: false,
    encoding: "utf-8",
  };
  pasteOpen = !song.lyrics_file; // 没有歌词文件：直接把粘贴面板展开
  renderSongs();
  renderEditor();
  if (!song.lyrics_file) return;
  try {
    const res = await fetch(`/media/lrcs/${song.lyrics_file}?t=${Date.now()}`);
    if (!res.ok) throw new Error("歌词文件读取失败");
    const { text, encoding } = decodeWithEncoding(await res.arrayBuffer());
    if (current?.song.id !== id) return; // 期间已换歌
    const parsed = parseEditable(text);
    current.rows = parsed.rows;
    current.kind = parsed.kind;
    if (lyricExt(song.lyrics_file) === ".ttml") {
      // TTML 无损转成逐词 YRC / 逐行 LRC 后再编辑保存
      current.ext = parsed.kind === "yrc" ? ".yrc" : ".lrc";
      toast("TTML 已转为可编辑格式，保存后按新格式播放");
    }
    current.encoding = encoding;
    renderEditor();
  } catch (error) {
    toast(error.message || "读取歌词失败", true);
  }
}

// ---------- 编辑器 ----------
function metaText(stats) {
  const base = `共 ${current.rows.length} 行 · 可填翻译 ${stats.total} 行 · 已填 ${stats.filled} 行`;
  return current.dirty ? `${base} · 有未保存的修改` : base;
}

function refreshHead() {
  if (!current) return;
  const stats = transStats(current.rows);
  const meta = $("editor-meta");
  if (meta) {
    meta.textContent = metaText(stats);
    meta.classList.toggle("dirty", current.dirty);
  }
  const save = $("save-btn");
  if (save) save.disabled = !current.dirty;
  const clear = $("clear-btn");
  if (clear) clear.disabled = !stats.filled;
}

function markDirty() {
  if (!current) return;
  current.dirty = true;
  refreshHead();
}

function transInput(row) {
  const input = el("input", "input lyr-trans");
  input.type = "text";
  input.value = row.trans ?? "";
  input.placeholder = "填翻译（留空则不写）";
  input.oninput = () => {
    row.trans = input.value;
    markDirty();
  };
  return input;
}

function textInput(row) {
  const input = el("input", "input lyr-text");
  input.type = "text";
  input.value = row.text ?? "";
  input.placeholder = "原文";
  input.oninput = () => {
    row.text = input.value;
    markDirty();
  };
  return input;
}

function renderRows(body) {
  if (!current.rows.length) {
    body.append(el("p", "lyr-empty",
      "这首歌还没有歌词。用上面的「粘贴歌词文本」贴一份 LRC / YRC，保存后会写到服务器。"));
    return;
  }
  const grid = el("div", "lyr-rows");
  current.rows.forEach((row, i) => {
    if (row.kind === "trans") return; // 已并入所属逐词行的翻译框，不重复显示
    const line = el("div", `lyr-row kind-${row.kind}`);
    line.append(
      el("span", "lyr-idx", String(i + 1)),
      el("span", "lyr-time", row.time === null ? "—" : formatTag(row.time).slice(1, -1)),
    );
    if (row.kind === "meta") {
      line.append(el("code", "lyr-meta", row.raw), el("span", "lyr-note", "标签行，原样保留"));
      grid.append(line);
      return;
    }
    line.append(row.canEditText ? textInput(row) : el("span", "lyr-text readonly", row.text));
    if (row.canTrans) {
      line.append(transInput(row));
    } else {
      line.append(el("span", "lyr-note", row.kind === "plain"
        ? "纯文本行没有时间轴，不加翻译"
        : "这一行没有逐词时间，原文与翻译都不改"));
    }
    grid.append(line);
  });
  body.append(grid);
}

function buildPastePanel() {
  const panel = el("div", "paste-panel");
  const area = el("textarea", "input");
  area.id = "paste-area";
  area.placeholder = "把 LRC / YRC / TTML 整份贴进来，例如：\n[00:12.30]第一句\n[00:16.80]第二句";
  const foot = el("div", "paste-foot");
  foot.append(el("span", "hint", "载入后会替换编辑器里的内容（不会立刻写服务器，记得再点保存）。"));
  foot.append(button("fa-check", "载入到编辑器", "btn btn-ghost btn-sm", () => {
    const text = area.value;
    if (!text.trim()) {
      toast("先贴一份歌词文本", true);
      return;
    }
    const parsed = parseEditable(text);
    current.rows = parsed.rows;
    current.kind = parsed.kind;
    if (parsed.kind === "yrc") current.ext = ".yrc";
    else if (parsed.kind === "lrc") current.ext = ".lrc";
    current.dirty = true;
    pasteOpen = false;
    renderEditor();
    toast(`已载入 ${parsed.rows.length} 行，点「保存到服务器」生效`);
  }));
  panel.append(area, foot);
  return panel;
}

function renderEditor() {
  const head = $("editor-head");
  const body = $("editor-body");
  head.textContent = "";
  body.textContent = "";
  if (!current) {
    body.append(el("p", "lyr-empty", "从左侧选一首歌开始。"));
    return;
  }
  const { song } = current;
  const stats = transStats(current.rows);

  const title = el("div", "editor-title");
  title.append(
    el("h2", null, song.title || "未命名音乐"),
    el("span", "badge on", KIND_LABEL[current.kind] || "纯文本"),
    el("span", "badge", current.ext),
  );
  if (current.encoding === "gbk") {
    title.append(el("span", "badge warn", "原文件是 GBK，保存后转成 UTF-8"));
  }
  const meta = el("p", "editor-meta");
  meta.id = "editor-meta";
  meta.textContent = metaText(stats);
  meta.classList.toggle("dirty", current.dirty);

  const actions = el("div", "editor-actions");
  const save = button("fa-floppy-disk", "保存到服务器", "btn btn-primary", saveLyrics, "save-btn");
  save.disabled = !current.dirty;
  const clear = button("fa-eraser", "清空翻译", "btn btn-ghost", clearTranslations, "clear-btn");
  clear.disabled = !stats.filled;
  actions.append(
    save,
    button("fa-rotate-left", "重新载入", "btn btn-ghost", () => selectSong(song.id, { force: true })),
    button("fa-download", "导出文件", "btn btn-ghost", exportLyrics),
    clear,
    button("fa-paste", pasteOpen ? "收起粘贴" : "粘贴歌词文本", "btn btn-ghost", () => {
      pasteOpen = !pasteOpen;
      renderEditor();
    }),
  );

  head.append(title, meta, actions);
  if (pasteOpen) head.append(buildPastePanel());
  renderRows(body);
}

async function saveLyrics() {
  if (!current || !current.dirty) return;
  const text = serializeEditable(current.rows);
  const save = $("save-btn");
  if (save) save.disabled = true;
  try {
    const updated = await api(`/api/songs/${encodeURIComponent(current.song.id)}/lyrics`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, ext: current.ext }),
    });
    Object.assign(current.song, updated);
    const index = songs.findIndex((s) => s.id === updated.id);
    if (index >= 0) songs[index] = current.song;
    // 写回后的文本才是「真身」：重新解析一遍，编辑器显示的和磁盘完全一致
    const parsed = parseEditable(text);
    current.rows = parsed.rows;
    current.kind = parsed.kind;
    current.ext = lyricExt(updated.lyrics_file) || current.ext;
    current.encoding = "utf-8";
    current.dirty = false;
    pasteOpen = false;
    renderSongs();
    renderEditor();
    toast("已保存，正在播这首歌的大屏会立刻重排");
  } catch (error) {
    if (save) save.disabled = false;
    toast(error.message || "保存失败", true);
  }
}

function clearTranslations() {
  if (!current) return;
  if (!confirm("清空这份歌词里所有已填的翻译？（保存后才会写回服务器）")) return;
  for (const row of current.rows) row.trans = "";
  current.dirty = true;
  renderEditor();
}

function exportLyrics() {
  if (!current) return;
  const text = serializeEditable(current.rows);
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const link = el("a");
  link.href = URL.createObjectURL(blob);
  const safe = (current.song.title || "lyrics").replace(/[\\/:*?"<>|]/g, "_");
  link.download = `${safe}${current.ext}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// ---------- 启动 ----------
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    saveLyrics();
  }
});

window.addEventListener("beforeunload", (event) => {
  if (!current?.dirty) return;
  event.preventDefault();
  event.returnValue = "";
});

async function init() {
  try {
    songs = await api("/api/songs");
  } catch (error) {
    toast(error.message || "读取曲库失败", true);
    songs = [];
  }
  renderSongs();
  renderEditor();
  const first = songs.find((s) => s.lyrics_file) || songs[0];
  if (first) await selectSong(first.id, { force: true });
}

init();
