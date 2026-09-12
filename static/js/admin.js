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
let seekDrag = false;
let volDrag = false;
let volumeLastSend = 0;
let editApplyBtn = null;
let editProgWrap = null;
let progRowsRef = null;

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
  renderSlideList();
  updateEditorState();
}

async function refreshSongs() {
  songs = await (await fetch("/api/songs")).json();
  renderSongList();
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
  const delBtn = el("button", "btn btn-ghost btn-sm danger song-del", "删除");
  playBtn.onclick = () => ws.send({ type: "song.select", id: song.id }); // 点歌只替换到播放槽位，不直接开播
  delBtn.onclick = async () => {
    if (!(await uiDialog({ title: "删除歌曲", body: `确定删除「${song.title}」吗？\n删除后不可恢复。`, okText: "删除", danger: true }))) return;
    li.classList.add("row-leave"); // 先滑出，再真删
    setTimeout(async () => {
      await fetch(`/api/songs/${song.id}`, { method: "DELETE" });
      await refreshSongs();
    }, 270);
  };
  act.append(playBtn);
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
  picker.classList.toggle("hidden");
  $("btn-new-slide").textContent = picker.classList.contains("hidden") ? "＋ 新建" : "收起";
}

function closeTemplatePicker() {
  $("template-picker").classList.add("hidden");
  $("btn-new-slide").textContent = "＋ 新建";
}

function renderSlideList() {
  const ul = $("slide-list");
  ul.textContent = "";
  slides.forEach((s, i) => {
    const li = el("li", "slide-row");
    li.style.setProperty("--i", Math.min(i, 10)); // 逐行弹入延迟
    li.dataset.id = s.id;
    li.classList.toggle("selected", s.id === selectedId); // 选中项淡金底 + 金描边
    const left = el("div", "slide-left");
    const pv = slotPreview(s.templateId, s.slots);
    const meta = `${tmplName(s.templateId)}${pv ? " · " + pv : ""}`;
    left.append(el("div", "slide-name", s.name),
                el("div", "slide-meta", meta));
    const onAir = !!(st && st.mode === "slide" && st.slide && st.slide.id === s.id);
    const right = el("div", "slide-row-actions");
    if (onAir) {
      right.append(el("span", "on-air-tag", "装填"));
    } else {
      const goBtn = el("button", "btn btn-ghost btn-sm slide-go", "装填");
      goBtn.onclick = (e) => {
        e.stopPropagation();
        ws.send({ type: "slide.apply", slideId: s.id });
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
    li.append(left, right, delBtn);
    li.onclick = () => selectSlide(s.id);
    ul.append(li);
  });
  lastOnAirId = (st && st.mode === "slide" && st.slide && st.slide.id) || null;
  $("slide-empty").classList.toggle("hidden", slides.length > 0);
}

function selectSlide(id) {
  selectedId = id;
  renderSlideList(); // 立即应用选中高亮（金色标识）
  openEditor(id);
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
    if (cur) { cur.name = v; renderSlideList(); }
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
  applyBtn.onclick = () => ws.send({ type: "slide.apply", slideId: id });
  editApplyBtn = applyBtn;
  actions.append(applyBtn);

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

  // 播放器
  const playing = s.song.status === "playing";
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
document.querySelectorAll(".tab").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tab-panel").forEach((p) =>
      p.classList.toggle("active", p.id === "tab-" + b.dataset.tab));
  };
});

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
  const [t, sl, so] = await Promise.all([
    fetch("/api/templates").then((r) => r.json()),
    fetch("/api/slides").then((r) => r.json()),
    fetch("/api/songs").then((r) => r.json()),
  ]);
  templates = t;
  slides = sl;
  songs = so;
  renderTemplatePicker();
  renderSlideList();
  renderSongList();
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
