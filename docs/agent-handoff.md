# Agent 交接文档

> 面向接手本仓库的 AI Agent / 开发者。**先读根目录 `AGENTS.md`**（工程约定、WS 协议、已知坑的权威来源），本文只讲"怎么干活"和当前状态。
> 面向使用者的部署与操作说明见 `docs/deploy-and-usage.md`；模板作者的任务书与验收契约见 `agents/template-author/AGENTS.md`。

---

## 0. 当前状态

- `main` 与 `origin/main` 同步（最新提交见 `git log`）。最近一批改动：倒计时进度条、YRC 逐词歌词、自定义 HTML 模板、`/lyrics` 歌词翻译工作台。
- v3 形态：单页导播工作台（左列表 / 中预览 / 右编辑 / 底部现场控制）+ 手动导播 + 画面与音频解耦。
- 运行时状态不持久化；内容写盘 `data/*.json`，媒体落盘 `media/`（两者都 gitignore）。
- **没有测试框架、没有 lint、没有构建**。验证 = 语法检查 + 起服务 + 浏览器实测。
- 仓库**没有 LICENSE**；`HANDOFF.md`（根目录）是内部进度笔记，**未纳入 git**，不要提交。

### 跑起来

```bash
# 本机必须用带依赖的解释器（PATH 里的 python 可能没装 fastapi/aiohttp）
PY="C:/Users/William/AppData/Local/Programs/Python/Python312/python.exe"
$PY -m uvicorn app:app --host 127.0.0.1 --port 8000
# 管理台 http://127.0.0.1:8000/admin · 大屏 http://127.0.0.1:8000/display
```

```bash
# 语法检查（改完必跑）
node --check static/js/admin.js
node --check static/js/display.js
node --check static/js/templates.js
node --check static/js/slide-thumbs.js
node --check static/js/slides/registry.js
node --check static/js/slides/html.js
node --check static/js/lyrics.js
node --check static/js/lyrics-edit.js
node --check static/js/lyrics-tool.js
$PY -m py_compile app.py state.py store.py
```

- 8000 被旧进程占住会报 `[Errno 10048]`：`netstat -ano | findstr :8000` 找 PID 后关掉。
- `AGENTS.md` 里提到的 `.workbuddy/probes/*.py`（编辑竞态、歌词、拖拽等回归脚本）**在 `.gitignore` 里，新克隆的仓库没有**。要跑回归得从原机器拷，或按本文 §5 手工复现。

---

## 1. 先分清两种"加页面"

| 需求 | 做法 | 改代码 |
|---|---|---|
| 多一张内容页（欢迎页、致辞、节目单…） | 管理台插入点 → 幻灯片 → 按模板新建 / 已有页面 | 否 |
| 现有版式不够用，要新的**页面类型** | 新增模板（见 §2） | 是 |
| 临时要一页完全自定义的页面（自己写 HTML） | 用内置的 **自定义 HTML** 模板，右侧贴源码或导入 `.html` | 否 |

只有第二种需要动代码。**不要为了加一张内容页去改模板或后端。**

---

## 2. 新增一个模板（完整步骤）

### 2.1 改哪些文件

| 文件 | 改什么 |
|---|---|
| `store.py` | 在 `DEFAULT_TEMPLATES` 里加一条模板定义（id / name / desc / slots） |
| `static/js/slides/<id>.js` | 新建，导出 `{ build(slots), patch?(slide, els) }` |
| `static/js/slides/registry.js` | `import` 并登记到 `renderers` 和 `thumbnailKinds` |
| `static/css/display.css` | 加 `.tmpl-<id>` 作用域样式 |
| `README.md` | 公开模板才补名称和用途（可选） |

**不要手工改 `data/templates.json`**：启动时 `Store.__init__` 会用 `DEFAULT_TEMPLATES` 覆盖内置模板并增量合并（自定义 id 会被保留）。

### 2.2 模板定义（`store.py`）

```python
{"id": "example", "name": "示例模板", "desc": "一句话说明版式和适用场景", "slots": [
    {"key": "title", "label": "标题", "type": "text", "default": "默认标题"},
    {"key": "body", "label": "正文", "type": "textarea", "default": "默认正文"},
    {"key": "items", "label": "条目", "type": "list", "default": ["第一项", "第二项"]},
]}
```

- `id`：小写英文 + 连字符，**必须与模块文件名、注册表键一致**。
- `slots[].type` 支持 `text` / `textarea` / `list` / `code`（管理台表单按这四类生成；`code` = 等宽不换行代码框 + 「从 .html 文件导入」，目前只有 `html` 模板用）。
- `slots[].editor: "hidden"`：该槽位不在右侧表单里出现（`lottery` 的 `winner` / `drawn` 就靠这个，由专用控件维护）。
- 每个槽位都要有 `label` 和合理 `default`，新建后立刻能预览。
- **给已有模板加槽位时**：老页面没有这个 key，渲染器必须写 `slots.x ?? ""`，否则上屏会显示 `undefined`。

### 2.3 渲染器契约（`static/js/slides/<id>.js`）

```js
import { el } from "./shared.js";

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-example");
    const title = el("div", "e-title", slots.title ?? "");
    root.append(title);
    return { root, els: { title } };   // els 的键 = 可编辑槽位 key
  },
};
```

硬性要求：

- `root` 顶层带 `tmpl tmpl-<id>`；返回 `{root, els}`。
- 动态文本只用 `el()` / `textContent`，**禁止 `innerHTML`**。
- 每次 `build()` 都能独立重建，不依赖上次遗留 DOM 或模块级变量。
- 用了定时器 / rAF / 观察器 → 必须返回 `destroy()`，由 `templates.js` 的 `cleanupTemplate()` 统一调用（参考 `slides/clock.js`）。**不要自己维护全局计时器。**
- 不发网络请求、不改 `window` 全局、不引第三方 JS。
- `patch(slide, els)` 可选；**列表 / 卡片组 / 复合状态必须提供**（见下一个坑）。

### 2.4 ⚠️ 最容易踩的坑：列表槽位必须自己 `patch()`

`display.js` 的 `patchSlide()` 对普通模板走通用路径：

```js
for (const [k, v] of Object.entries(s.slide.slots)) {
  const target = slideEls[k];
  if (target) { ...; target.textContent = text; target.classList.remove("txt-pop"); ... }
}
```

如果某个 slot key 在 `els` 里对应的是**数组**（例如 `els.rows`），这里会对数组调 `target.classList.remove` → `TypeError`，直接打断这次状态应用。

所以：

- 列表 / 复合模板 → 提供 `patch(slide, els)`（参考 `slides/lottery.js`），**或**不要用 slot key 在 `els` 里暴露数组节点。
- **槽位内容不是纯文本**（如 `html` 模板的整页源码）也必须自带 `patch()`：通用路径会 `textContent = 文本`，把源码当字面量显示出来。
- `program` 模板在 `patchSlide()` 里被单独特判（标题 + 节目列表 key 变了就整页重建），`els.rows` 是高亮依赖的字段，别改这个约定。

### 2.5 缩略图

管理台左侧缩略图**不能**调模板 `build()`、不能建 iframe、不能起定时器，只读 `registry.js` 的 `thumbnailKinds`：

`title` / `title-body` / `quote` / `card` / `program` / `clock` / `lottery` / `html`（`html` 只画一个 `</>` 骨架，绝不执行源码）

优先复用。`slide-thumbs.js` 对未知 kind 会 fallback 到 `title` 形态（读 `title` / `subtitle` / `date`），所以新模板不登记也不会崩，只是缩略图不像。确实需要新形态才扩展 `slide-thumbs.js` + `admin.css`，且必须保持纯静态 DOM、无外链图片、兼容 `content-visibility`。

### 2.6 样式

- 所有选择器以 `.tmpl-<id>` 顶层作用域，**不许影响其他模板**。
- 用 `base.css` 的 token 和 `--u`（`min(1vw, 1.77778vh)`，16:9 时等于 1vw；超宽屏按高度、4:3 按宽度收缩）。
- 当前真实 token（`AGENTS.md` 里那一行旧值已过期，以这里为准）：

  ```text
  --bg #FAF5EC   --bg-soft #F3EBDD   --card #FFFDF8
  --ink #342D26  --ink-2 #867A6C     --ink-3 #6A6055
  --red #C23A26  --red-deep #9E2B1B  --red-soft #F7E1D9
  --gold #C99A1E --gold-deep #9C7A14 --gold-soft #F5E9C4
  --line #E6DCC8  --serif / --sans
  --ease / --ease-out / --ease-soft / --spring / --spring-soft
  ```

- 动效不得阻塞内容出现，必须兼容 `prefers-reduced-motion`。
- 避免固定像素宽度，优先 `clamp()` / `min()` / `vh` `vw`；验证长标题、空槽位、超长正文不撑破屏幕。

### 2.7 边界：什么时候必须动主工程

模板作者**只改上面 5 个文件**。以下情况属于主工程改动，需要单独讨论：

- 需要**节目高亮**：`slide.highlight` 与 `normalize_highlight()` 只认 `templateId === "program"`，其他模板恒为 `-1`。
- 需要**专用右侧控件**（像节目高亮、抽取控制）：`admin.js` 的 `renderSlideInspector()` 对 `program` / `lottery` 是硬编码分支，新模板要么走通用表单，要么改 `admin.js`。
- 需要新的 WS 消息、新的运行时状态字段：改 `app.py handle()` + `state.py`，并同步 `AGENTS.md`。

---

## 3. 架构速查

```text
admin (REST: CRUD / 上传 / 播放列表) ──► app.py ──► store.py（data/*.json + media/）
admin (WS: 控制消息)                ──► ShowState（内存事实源）──► Hub.broadcast
display (WS: 只收)                  ◄── {type:"state", reason, state} 全量快照
display (WS: song.progress)         ──► 回传播放进度（500ms）
admin 预览 iframe                    ◄── postMessage（不进入 ShowState）
```

- **状态流**：就地改 `ShowState` → `bump()`（seq++）→ `emit(reason)` 广播全量快照。`GET /api/state` 只拉取、不广播。
- **选中 ≠ 上屏**：管理台 `selectedItemId` 只属于当前浏览器；服务端 `playlist.activeId` 才是真上屏/当前音乐。单击只切预览，双击才 `playlist.activate`。
- **手动导播**：没有 `autoPlay`、自动切歌、自动翻页。`song.progress ended` 只把歌标成 `stopped`，当前条目不变。
- **画面与音频解耦**：切幻灯片不清空歌曲；待命和"上屏条目被删"只把音乐压成 `paused` 并保留槽位，只有歌曲文件已从曲库删除才清槽。
- **协议权威定义在 `app.py handle()`**，改协议必须同步 `AGENTS.md`。

### REST 一览

```text
GET    /api/state | /api/templates | /api/slides | /api/songs | /api/songs/{id} | /api/playlist
POST   /api/slides                       新建页面（不入播放列表）
PUT    /api/slides/{id}                  改 name / slots（仅上屏时广播）
POST   /api/slides/{id}/duplicate        复制页面
DELETE /api/slides/{id} | /api/songs/{id} 连带移除播放列表引用
POST   /api/songs/upload                 音频 + 可选 cover / lyric / title / artist
POST   /api/songs/{id}/lyrics             换歌词（上传 .lrc / .yrc 文件）
WS     song.lyricsOffset{songId,offset}   歌词延迟微调（±10s / 0.05s，写 songs.json，emit("lyrics-offset")）
PUT    /api/songs/{id}/lyrics             直接写歌词文本（{text, ext?}，歌词工作台用）
DELETE /api/songs/{id}/lyrics             清歌词
GET    /lyrics                            歌词翻译工作台页面（静态）
PUT    /api/playlist                     整体替换
POST   /api/playlist/items               插入已有条目
POST   /api/playlist/pages               原子：按模板新建页面并插入
DELETE /api/playlist/items/{item_id}     移出列表（素材保留）
PUT    /api/playlist/order               重排
WS     /ws                              首条必须 {"type":"hello","role":"admin"|"display"}
```

`GET /api/slides/{sid}` **不存在**（405），单条读取用列表 + find。
歌词三条写路径（上传 / 文本 / 清除）在歌词属于当前槽位时都会 `emit("lyrics")`，大屏据此重拉歌词并原地重排；
延迟微调走 `song.lyricsOffset` → `emit("lyrics-offset")`，只重算焦点和扫色，不重拉文件。`songs.json` 的 `lyricsOffset` 是歌曲属性，
大屏 `lyricTime() = audio.currentTime - lyricsOffset`，正值延后歌词、负值提前歌词。

---

## 4. 改动时的红线

1. **不要动 `data/slides.json`、`data/playlist.json`** —— 那是用户真实内容。测试改动必须还原（先备份，跑完 diff 校验）。
2. **不要为了"顺手"重构**：本仓库按里程碑小步提交，改动面越小越好。用户偏好：**大改先讨论方案，小修直接做**。
3. **UI 观感必须真机确认**：无头浏览器只能验几何、运行错误、像素，不能替代人眼看投影。
4. `state.song` 字典必须始终带 `id` 键（`snapshot()` 和 `sync_playlist_runtime()` 都直接索引）。
5. `sync_playlist_runtime()` 只改内存、不广播；调用方自己 `bump()` + `emit()`。它执行后 `state.slide` 已清空，**别再用它判断是否上屏**。
6. 缩略图侧**绝不能**调模板 `build()`；`.slide-thumb` 是 `height:100%` + `contain:strict`，只能放进高度确定的容器。
7. `/display?preview=1` 不连 WS，靠 admin `postMessage` 推单张幻灯片，**不要接回广播**。
8. 无鉴权、无 CORS：班级内网自用，别暴露公网。
9. 注释、文档、UI 文案全中文；Python `snake_case`，JSON/WS/JS `camelCase`。

---

## 5. 验证清单

### 必跑

```bash
node --check static/js/admin.js && node --check static/js/display.js
node --check static/js/templates.js && node --check static/js/slide-thumbs.js
node --check static/js/slides/registry.js
node --check static/js/slides/html.js
node --check static/js/lyrics.js
node --check static/js/lyrics-edit.js
node --check static/js/lyrics-tool.js
$PY -m py_compile app.py state.py store.py
```

### 纯函数回归（不需要起服务）

```bash
node .workbuddy/probes/lyrics_unit.mjs        # LRC / YRC / QRC 解析 + 扫色 + 编码
node .workbuddy/probes/lyrics_edit_unit.mjs  # 工作台：解析 → 改翻译 → 写回 → 大屏仍能读
```

### 歌词版式回归（隔离副本，不碰正在跑的服务）

```bash
$PY .workbuddy/probes/trans_layout.py after   # 量几何 + 断言 + 截图（标签写进文件名）
```

它把代码拷到临时目录、在 **8010** 端口起一份独立服务，上传「用户真实 LRC + 两份示例歌词」后逐个上屏、seek、量几何并截图；全程只读真实仓库的 `data/` 与 `media/`，也不会打断你正在用的 8000 端口那份服务。断言覆盖：每行翻译都显示、当前行翻译更醒目、翻译字号小于下一句歌词、翻译与原文的间隔小于与下一句的间隔。

### 浏览器至少覆盖

1. 任意插入点都能打开同一插入流程；插入后自动选中但**不上屏**；移除后顺序恢复。
2. 单击不改变 `playlist.activeId`；双击幻灯片才上屏、双击音乐才装填（`loaded`），按播放才 `playing`。
3. 未上屏页面编辑只改预览；上屏中的编辑才实时广播且不整页重建。
4. 音乐结束不回退当前队列项；待命后双击原条目能恢复。
5. 切到其他模板 / 音乐 / 待命后，模板的定时器、动画循环已通过 `destroy()` 停掉。
6. 1920×1080、1366×768（必要时 1024 宽）管理台无横向溢出；大屏 16:9 / 4:3 不破版。
7. 控制台无报错。

### 新增/改动模板时额外确认

- 列表或复合模板：上屏后改列表项，页面正确增量更新（没有 `TypeError`、没有整页闪烁）。
- 缩略图显示该模板的关键结构，长列表滚动不卡。

### 已知回归点（改相关代码前先复现）

- **编辑已上屏页面被回弹**：`localEdits` / `markLocalEdit` / `hasPendingEdit` 脏标记机制（`admin.js`）。原理：编辑已上屏页面时，大屏每 500ms 回传 progress 会让管理台收到全量 state，`syncSlideFromState` 若照单全收会用旧快照覆盖本地输入；`updateSlideSlots` 的 debounce 回调读的是 `slide.slots` **引用**，窗口内被覆盖就会把旧内容提交上去。服务端追上本地前不覆盖文本字段，只同步独立的高亮属性，1.5s 保险阀防永久阻塞。
- **歌词**：前奏期 `lyricIdx = -1` 时第 0 行不能被标成 `near`；逐字扫色用 `background-clip:text` + `--sweep` / `--seg-from` / `--seg-to`，不要叠两层文字、不要加 `-webkit-text-stroke`；`reason="seek"` 刻意瞬时落位。
- **歌词解析分两层**：`lyrics.js`（大屏渲染，丢原始行）和 `lyrics-edit.js`（工作台编辑，保留原始行）都是纯函数。改其中一层要确认另一层仍能读回对方写出的内容（`lyrics_edit_unit.mjs` 做的就是这件事）。
- **翻译行是「原文的附属」**：每一行都显示翻译，字号 40px（原文 52px 的约七成七，随 `.lyric-body` 档位一起缩放；26px 嫌小，30px 后用户要求再放大到 40px），紧贴原文；组间距离靠 `.lyric-line` 的 `padding-block`（.5u）拉开——组内约 10px、组间约 40px。行盒高度由 JS 按当前档锁定、内边距对所有档位一致，所以切句时各行原文不会跳动。**别把翻译调回 34px**，也别把字色调浅（大屏有游走光斑）：当前深墨 #3B3229 / 当前行深鎏金 #6E4F08，不加底色块。
- **逐词 LRC / QRC + 内联翻译**：网易云导出的 `.lrc` 常是 QRC（时间标记在词前 `(起点,时长,0)词`），行尾内联 `（翻译：…）`；`lyrics.js` 与 `lyrics-edit.js` 都要能解析并按原格式写回。
- **自定义 HTML 页**：`slides/html.js` 必须自带 `patch()`；iframe 是 `sandbox="allow-scripts"`（无同源权限），`destroy()` 延后 400ms 清空 `srcdoc`，让旧根淡出动画走完再停掉页面脚本。

---

## 6. 已知坑（速查）

- `app.on_event("startup")` 已改 lifespan，关闭时取消计时任务；别改回去。
- 计时后台任务必须先取消旧任务再起新的，否则重复结束广播。
- `ended` 用"服务端是否仍在 playing"的语义守卫，**不要**用 `seq`（一次性事件丢一次就永远停在播放中）。
- `song.progress` / `song.error` 必须带 `id`，服务端按 `state.song["id"]` 校验。
- REST `PUT /api/slides/{sid}` 与 WS `slide.update` 是两条并行写路径；REST 仅上屏时广播。
- 大屏音频"停止"以快照 `song.status` 兜底（`onState` 末尾），新增 reason 不必逐个补 `audio.pause()`。
- 预览握手要 `load` 事件 + `contentDocument.readyState === "complete"` 双保险，只留 `load` 会在冷启动时永久 false。
- 拖拽 `dragover` / `drop` 只绑在 `#playlist-list` 容器上，落点统一走 `dropTargetAt(clientY)`；落点等于原位时不画金线。
- Font Awesome 必须保留 `static/vendor/fontawesome/webfonts/`，否则图标变空按钮。
- 旧 uvicorn 进程占 8000 → `[Errno 10048]`。

---

## 7. 尚未验证 / 待办（诚实交代）

1. **真机观感未确认**：配色升级、歌词动画、倒计时进度条、素材操作区块位置只做过无头 Chrome 的几何/像素/控制台检查，投影观感需要人眼。
2. **真实音频未实测**：无头环境放不出声，播放/暂停/切歌/`ended`、歌词滚动、**断线重连后的歌词位置**只验证了协议层状态机。
3. **4:3 真机**未确认（只做了 16:9 与视口宽度档位）。
4. `data/` 仍是测试内容（`slides.json` 有占位文案、节目单里有 `111/111111`、同一张节目单被引用两次）——**交付前需用户决定是否清库**。
5. `display` 多开时 `song.progress` 会互相覆盖 position（单屏场景可忽略）。
6. **YRC 只用构造样本验证过**：解析（相对偏移 / QRC 绝对毫秒 / 翻译行挂载）和扫色都在探针里覆盖，但没拿真实网易云 / QQ 歌词文件跑过；遇到怪格式先看 `media/lrcs/` 里的原文。
7. **自定义 HTML 页的沙盒限制**（无同源、无 `localStorage`、无外网）只做了「同源访问被拒」的断言，没有逐项验证页面内脚本的各种失败方式。
6. 上传无大小上限（1MB 分块流式，不爆内存但会写满磁盘）。
7. 大屏锁屏只在歌曲模式出现（既定设计，非疏漏）。
8. 仓库缺 LICENSE，公开前需决定授权。

---

## 8. 提交与推送

```bash
git add -A && git commit -m "feat: ..."     # 小步、按里程碑
git push origin main
```

本机推送需要代理时（PowerShell 里 `proxy` / `unproxy` 别名，指向 `http://127.0.0.1:10808`）：

```powershell
proxy; git push origin main; unproxy
```

不要提交：`data/`、`media/`、`.workbuddy/`、根目录的 `HANDOFF.md`。
