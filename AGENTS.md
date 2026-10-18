# Repository Guidelines

元旦班会（New Year's class party）大屏展示系统：FastAPI 后端 + 两个原生 ES Module 前端页面（单页工作台 `/admin`、大屏 `/display`），通过单条 WebSocket 通道同步全量状态。无数据库、无构建系统、无测试框架。图标资源固定在本地，前端运行时不依赖外网。git 仓库按里程碑提交维护（`data/`、`media/` 已 gitignore）。代码注释与 UI 均为中文。

## Project Overview

- 管理台（`static/admin.html` + `admin.js`）：单页导播工作台。左侧唯一播放列表，中间选中项预览/音乐控制，右侧内容编辑，底部常驻现场控制。
- 大屏（`static/display.html` + `display.js`）：只渲染状态；本地播放音频 + LRC 歌词滚动；渲染幻灯片模板、倒计时、抽签结果和熄屏遮罩。
- 后端：REST（内容 CRUD + 上传 + 播放列表编排）+ WebSocket（运行时控制与状态广播）。
- 运行时状态不持久化；内容（幻灯片/歌曲/版式/抽签/播放列表）变更即写盘 `data/*.json`，媒体落盘 `media/`。

## Architecture & Data Flow

```
admin (REST: CRUD/upload/playlist) ──► FastAPI app.py ──► store.py（data/*.json + media/）
admin (WS: 控制消息)               ──► ShowState（内存事实源）──► Hub.broadcast
display (WS: 只收)                 ◄── {type:"state", reason, state} 全量快照
display (WS: song.progress)        ──► 回传播放进度（500ms 轮询）
admin preview iframe               ◄── postMessage（本机选中项预览，不进入 ShowState）
```

- **状态流**：每次变更 → 就地改 `ShowState` → `bump()`（seq++）→ `emit(reason)` 广播全量快照。REST `/api/state` 是纯拉取，不广播。
- **选中与上屏解耦**：管理台 `selectedItemId` 只属于当前浏览器页面，单击列表项仅切换中央预览和右侧编辑器；服务端 `playlist.activeId` 才代表真实上屏/当前音乐。双击幻灯片才 `playlist.activate`，双击音乐只装填为 `loaded`，不自动播放。
- **手动播放**：v3 没有 `autoPlay`、自动切歌或幻灯片自动推进。`song.progress ended` 只把歌曲标成 `stopped`，当前条目保持不变。
- **画面与音频解耦**：`mode` 只描述当前屏幕；`song` 可以独立继续播放。激活幻灯片不会清空当前歌曲；播放、暂停、进度和音量由底部/音乐控制台显式操作。
- **唯一导播列表**：`playlist.items` 是唯一顺序，v3 条目仅为 `{id,type:"song"|"slide",refId}`。管理台在头尾和每两项之间提供插入点，插入后只选中、不上屏。
- **临时跳出**：`lottery.start` 或 `stage.standby` 时保留 `activeId` 并设置 `playlist.breakaway`；`stage.resume` 恢复当前条目和必要音频状态。`playlist.stop` 才真正清空当前队列位置。
- **WS 协议**（`app.py handle()`）：
  - 客户端首条必须 `{"type":"hello","role":"admin"|"display"}`，默认 display；服务端回 restore 全量快照。
  - 客户端→服务端：`song.play`、`song.pause`、`song.seek{t}`、`song.volume{v}`、`slide.update{slideId,name?,slots?}`、`slide.highlight{index}`、`stage.prev`、`stage.next`、`stage.standby`、`stage.resume`、`stage.blackout{on}`、`playlist.activate{itemId}`、`playlist.stop`、`timer.*`、`lottery.start{keepAudio?}`、`lottery.stop`、`lottery.close`、`song.progress{...}`、`song.error`。
  - v2 的 `song.select`、`slide.apply`、`stage.tempSlide`、`playlist.auto` 已移除；未知 type 静默忽略。
  - 服务端→客户端：`state`（reason: restore|select|play|pause|seek|volume|apply|resume|update|highlight|standby|breakaway|blackout|playlist|playlist-config|playlist-end|timer|lottery|ended|error）+ `progress`/`ended`。
- 视图模型（snapshot）：`{seq, mode:"song"|"slide"|"lottery"|"idle", blackout, timer:{…}, lottery:{…}, playlist:{activeId,index,total,running,breakaway}, song:{…}, slide:{…}|null}`。倒计时用 `endsAt` 与服务端 `now` 校正本地时钟，不逐秒广播。snapshot 的 `highlight` 来自 `state.highlight`，store 中的 slide 另存持久化副本。
- 播放列表 v3 在 `data/playlist.json`；整体 GET/PUT 之外支持 `/api/playlist/items` 插入/删除、`/api/playlist/pages` 原子新建页面并插入、`/api/playlist/order` 重排。v2 的 `autoPlay`/`duration` 在启动迁移时丢弃，但保留 item id、引用与顺序。
- 抽签名单和已抽记录在 `data/lottery.json`；`PUT /api/lottery` 更新名单，`POST /api/lottery/reset` 清空已抽记录。

## Key Directories

| 路径 | 职责 |
|---|---|
| `app.py` | FastAPI 入口：REST 路由、WS handler、静态挂载、计时任务 |
| `state.py` | `ShowState`（内存事实源）+ `Hub`（WS 连接/定向广播）+ `emit()` |
| `store.py` | `Store`：JSON 原子读写、id 生成、上传落盘、内置版式、播放列表 v3 |
| `data/` | `slides.json`、`songs.json`、`templates.json`、`lottery.json`、`playlist.json` |
| `media/` | `songs/`、`covers/`、`lrcs/`，文件名 = 歌曲 id + 扩展名 |
| `static/` | `admin.html` / `display.html` + `css/` + `js/` |
| `static/js/slides/` | 模板注册表与单模板模块；clock 自带 `destroy()` |
| `static/js/templates.js` | 模板运行时：`renderTemplate()` 建页、`cleanupTemplate()` 清理 |
| `static/js/slide-thumbs.js` | 管理台静态缩略图，只读 `thumbnailKinds`，不执行模板 `build()` |
| `static/vendor/fontawesome/` | 从 npmmirror 固定的 Font Awesome 6.7.2 CSS/字体 |
| `agents/template-author/AGENTS.md` | 后续模板作者 Agent 的固定任务书与验收契约 |

## Development Commands

```bash
# 启动（端口 8000；app.py __main__ 等效）
uvicorn app:app --host 0.0.0.0 --port 8000

# 语法检查（无 lint/test/构建）
node --check static/js/admin.js
node --check static/js/display.js
node --check static/js/templates.js
node --check static/js/slide-thumbs.js
node --check static/js/slides/registry.js
python -m py_compile app.py state.py store.py
```

- 无包管理器、无构建步骤：ES Modules 静态直出，`/static/*` 带 `Cache-Control: no-cache`。
- Python 依赖仅 `fastapi>=0.110`、`uvicorn[standard]>=0.29`、`python-multipart>=0.0.9`。
- Font Awesome 是唯一第三方前端资源，使用 CSS/字体，不引入第三方 JS 运行时。
- 排障：旧 uvicorn 进程可能占住 8000 导致 `[Errno 10048]`；用 `netstat -ano | findstr :8000` 找 PID 后关闭。

## Code Conventions & Common Patterns

- **命名**：Python `snake_case`；JSON/WS 字段 `camelCase`；JS `camelCase`。注释、文档、UI 全中文。logger 统一 `logging.getLogger("party")`。
- **JS DOM 构建**：一律 `el(tag, cls, text)` 工厂，**禁用 innerHTML 拼动态内容**；状态用 `classList.toggle`；`$ = getElementById`。
- **列表与上屏**：单击 `selectItem()` 只改本地状态；`activateItem()` 才发送 `playlist.activate`。底部控制始终针对 `activeId`，不跟随左侧选中项。
- **播放列表性能**：`renderPlaylist()` 用签名缓存，WS 的进度/状态广播只更新类名，不重建列表；缩略图不建 iframe、不启动模板定时器，行使用 `content-visibility:auto`。
- **编辑防抖**：页面名 220ms 合并；槽位提交按 slide id 保存单个计时器，避免每次输入创建新 debounce。编辑器不随每次 state 重建，防止焦点丢失。
- **滑块**：`bindSlider(root,{onInput,onChange})` 使用 pointer events；拖动只改本地视觉，松手才发 WS，支持方向键。
- **错误处理**：非关键 `try/catch` 静默；上传/插入错误显示在插入弹窗；删除或停止走 `uiDialog` 确认。
- **大屏 diff**：`buildSlide` 全量重建，`patchSlide` 增量更新；program 模板用标题 + 节目列表 key 决定是否重建；其余模板按 slot key 改 `textContent`；高亮只动 `.current/.dim`。
- **歌词**：全部歌词行常驻一条 `.lyric-track`，每行按最大字号预排版，仅用 `transform: scale()` 换档，避免换行跳动；窗口缩放先无过渡重排再定位。
- **模板清理**：模板 `build()` 如需定时器，返回 `{root,els,destroy}`；`templates.js` 的 `cleanupTemplate()` 调用当前 `destroy`。不要让 clock 这类模板自己维护全局计时器。
- **动效**：管理台选中用金色、上屏用朱红、跳出用鎏金；进入/强调用 `--spring-soft`，位移/淡出用 `--ease-out`。尊重 `prefers-reduced-motion`。
- **UI 文案**：队列外没有“临时幻灯片”；需要临时内容就直接插入播放列表并选中。抽签/待命仍可“返回队列”。

## Important Files

- `app.py` — REST 路由 + WS `handle()`（协议权威定义）+ `timer_task`。
- `state.py` — `ShowState` 字段、`snapshot()`、`Hub.broadcast`、`emit()`。
- `store.py` — `Store` 方法、`DEFAULT_TEMPLATES`、播放列表 v3 归一化、`_save()` 原子写盘。
- `static/js/admin.js` — 单页工作台全部逻辑：列表/插槽、选中预览、编辑、音乐控制、导入、计时、抽签、快捷键。
- `static/js/display.js` — 大屏状态、音频、歌词、锁屏、进度回传和幻灯片增量更新。
- `static/js/templates.js` — `renderTemplate()` 与 `cleanupTemplate()`。
- `static/js/slides/*.js` — 每个模板的独立 DOM 构建函数；`registry.js` 同时登记 `renderers` 与 `thumbnailKinds`。
- `static/css/base.css` — 设计 token（米白 / 墨色 / 朱红 / 鎏金、字体、缓动、`--u`）。

**设计 token**：`--bg:#FAF6EF`、`--ink:#3A332C`、`--red:#C8402C`、`--gold:#C9A227`、`--gold-deep:#A3841E`、`--gold-soft:#F3E8C8`；衬线 `--serif`、无衬线 `--sans`；`--ease`、`--ease-out`、`--spring-soft`。管理台中央舞台使用深墨背景，大屏视觉保持原有米白/朱红/鎏金体系。

## Runtime/Tooling Preferences

- 运行时：Python 3.12 + FastAPI/uvicorn；浏览器端纯 ES Module，无构建步骤和第三方 JS 库。
- 无 CORS、无鉴权：WS 的 `role:"admin"` 只是客户端自述，班级内网自用，不要暴露公网。
- 用户偏好：大改先讨论方案；小修直接做。UI 观感需真机确认，无头浏览器只验证几何、运行错误和像素。

## Testing & QA

- **没有测试框架**；验证 = 起服务 + 浏览器实测 + 必要 WS 客户端测试。
- 最少检查：
  - `node --check` 上述 JS；`python -m py_compile app.py state.py store.py`。
  - 单击不改变 `playlist.activeId`；双击幻灯片/音乐才激活。
  - 音乐装填后为 `loaded`，按播放才 `playing`；结束不回退当前队列项。
  - 每个插入点都打开同一插入流程；插入后自动选中但不上屏；移除后顺序恢复。
  - 幻灯片非上屏编辑只改预览；上屏中的编辑才实时广播。
  - 计时/抽签抽屉、待命、返回队列、熄屏、项目移除确认。
  - 1920×1080、1366×768（必要时 1024 宽）无横向溢出。
- **已知坑**：
  - `GET /api/slides/{sid}` 不存在（405）；单条读取用列表 + find（歌曲有 GET-by-id）。
  - snapshot 高亮在 `state.slide.highlight`；store 持久化副本在 slides.json；`slide.highlight` 仅在页面已上屏时生效。
  - `DELETE /api/songs/{sid}` 会读 `state.song["id"]`，歌曲字典必须始终带该键。
  - REST `PUT /api/slides/{sid}` 与 WS `slide.update` 是两条并行写路径；REST 仅上屏时广播。
  - `app.on_event("startup")` 在新版 FastAPI 已弃用。
  - `/display?preview=1` 不连接 WS，靠 admin `postMessage` 推单张幻灯片；不要接回广播。
  - 计时后台任务必须先取消旧任务，避免重复结束广播。
  - `playlist.breakaway` 期间不要用 `playlist.activate` 代替 `stage.resume`；否则会丢失原队列游标。
  - 模板定时器必须接 `renderTemplate()`/`cleanupTemplate()`；缩略图侧绝不能调用模板 `build()`。
  - Font Awesome 本地路径必须保留 `static/vendor/fontawesome/webfonts/`，否则图标会变成空按钮。
  - `data/slides.json`、`data/playlist.json` 是用户真实内容，测试改动必须还原。
