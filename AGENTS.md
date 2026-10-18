# Repository Guidelines

元旦班会（New Year's class party）大屏展示系统：FastAPI 后端 + 两个原生 ES Module 前端页面（管理台 `/admin`、大屏 `/display`），通过单条 WebSocket 通道同步全量状态。零第三方前端库、无数据库、无构建系统、无测试。git 仓库按里程碑提交维护（`data/`、`media/` 已 gitignore）。代码注释与 UI 均为中文。

## Project Overview

- 管理台（`static/admin.html` + `admin.js`）：以唯一播放列表为主界面，音乐库和页面库负责素材；含精确插入、音乐自动/等待起播、页面编辑、常驻快捷栏、倒计时、抽签与彩排预览。
- 大屏（`static/display.html` + `display.js`）：只渲染状态；本地播放音频 + LRC 歌词滚动；渲染 6 种幻灯片模板、倒计时、抽签结果和熄屏遮罩。
- 后端：REST（内容 CRUD + 上传）+ WebSocket（运行时控制与状态广播）。
- 运行时状态不持久化；内容（幻灯片/歌曲/版式/抽签/导播列表）变更即写盘 `data/*.json`，媒体落盘 `media/`。

## Architecture & Data Flow

```
admin (REST: CRUD/upload)  ──►  FastAPI app.py ──►  store.py（data/*.json + media/）
admin (WS: 控制消息)       ──►  state.py ShowState（内存唯一事实源）──► Hub.broadcast
display (WS: 只收)         ◄──  {type:"state", reason, state} 全量快照
display (WS: song.progress)──►  回传播放进度（500ms 轮询）
admin preview iframe      ◄──  postMessage（本地彩排，不进入 ShowState）
```

- **状态流**：每次变更 → 就地改 `ShowState` → `bump()`（seq++）→ `emit(reason)` 广播**全量**快照给 admin+display。REST `/api/state` 是纯拉取，不广播。
- **画面与音频解耦**：`mode` 只描述当前屏幕；`song` 可以独立于画面继续播放。临时幻灯片和抽签默认保留当前音乐，`stage.standby` 会暂停音乐但保存队列位置和起播状态。
- **唯一导播列表**：`playlist.items` 是唯一播放顺序；歌曲条目按 `autoPlay` 决定进入后播放或等待，幻灯片按 `duration` 自动推进（`null` 为纯手动）。`stage.prev`/`stage.next` 优先操作队列。
- **临时跳出**：队列运行中执行 `slide.apply`/`stage.tempSlide`、`lottery.start` 或 `stage.standby` 时，保留 `activeId` 并设置 `playlist.breakaway`，同时暂停自动推进；`stage.resume` 恢复当前条目，幻灯片恢复剩余停留时间，歌曲保留进度。`playlist.stop` 才真正清空当前队列位置。
- **WS 协议**（`app.py handle()`）：
  - 客户端首条必须 `{"type":"hello","role":"admin"|"display"}`，默认 display；服务端回 `{"type":"state","reason":"restore","state":…}`。
  - 客户端→服务端：`song.select{id}`、`song.play`、`song.pause`、`song.seek{t}`、`song.volume{v}(0..1)`、`slide.apply{slideId,keepAudio?}`、`stage.tempSlide{slideId,keepAudio?}`、`stage.resume`、`playlist.stop`、`slide.update{slideId,name?,slots?}`、`slide.highlight{index}`、`stage.prev`、`stage.next`、`stage.standby`、`stage.blackout{on}`、`playlist.activate{itemId}`、`playlist.auto{on}`、`timer.*`、`lottery.start{keepAudio?}`、`lottery.stop`、`lottery.close`、`song.progress{...}`、`song.error`。
  - 服务端→客户端：`state`（reason: restore|select|play|pause|seek|volume|apply|temp-slide|resume|update|highlight|standby|breakaway|blackout|playlist|playlist-config|playlist-end|timer|lottery|ended|error）+ `progress`/`ended`。
  - 未知 type / 未知 id / 非法转换：**静默忽略**（无错误回复）；REST 则抛短中文 `HTTPException`。
- 视图模型（snapshot）：`{seq, mode:"song"|"slide"|"lottery"|"idle", blackout, timer:{…}, lottery:{…}, playlist:{activeId,index,total,auto,running,breakaway,slideRemaining}, song:{…}, slide:{…}|null}`。倒计时用 `endsAt` 与服务端 `now` 校正本地时钟，不逐秒广播。**snapshot 的 `highlight` 来自 `state.highlight`，store 里的 slide 另有持久化副本**。
- 抽签名单和已抽记录在 `data/lottery.json`；`PUT /api/lottery` 更新名单，`POST /api/lottery/reset` 清空已抽记录。
- 导播编排在 `data/playlist.json` v2；除整体 GET/PUT 外，支持 `/api/playlist/items` 插入/修改/删除、`/api/playlist/pages` 原子新建页面并插入、`/api/playlist/order` 重排。音乐条目为 `{id,type:"song",refId,autoPlay}`；幻灯片为 `{id,type:"slide",refId,duration}`，`duration=null` 表示手动推进。

## Key Directories

| 路径 | 职责 |
|---|---|
| `app.py` | FastAPI 入口：REST 路由、WS handler、静态挂载、启动日志 |
| `state.py` | `ShowState`（内存事实源）+ `Hub`（WS 连接/定向广播）+ `emit()` |
| `store.py` | `Store`：JSON 读写、id 生成（`{prefix}_{uuid hex10}`）、上传落盘、内置版式 |
| `data/` | `slides.json`、`songs.json`、`templates.json`（版式只读）、`lottery.json`（抽签）、`playlist.json`（导播编排） |
| `media/` | `songs/`、`covers/`、`lrcs/`，文件名 = 歌曲 id + 扩展名 |
| `static/` | `admin.html`/`display.html` + `css/`（base/admin/display）+ `js/`（admin/display/templates/ws） |
| `static/js/templates.js` | 六种模板渲染器注册表与模板定时器清理 |
| `agents/template-author/AGENTS.md` | 后续模板作者 Agent 的固定任务书与验收契约 |

## Development Commands

```bash
# 启动（端口 8000；app.py __main__ 等效）
uvicorn app:app --host 0.0.0.0 --port 8000

# 语法检查（无 lint/test/构建）
node --check static/js/admin.js static/js/display.js static/js/templates.js static/js/ws.js
python -m py_compile app.py state.py store.py
```

- 无包管理器、无构建步骤：ES Modules 静态直出，`/static/*` 已加 `Cache-Control: no-cache`。
- 依赖仅 `fastapi>=0.110`、`uvicorn[standard]>=0.29`、`python-multipart>=0.0.9`。
- 排障：换代码后旧 uvicorn 进程可能占住 8000 导致新进程 bind 失败（日志 `[Errno 10048]`）——`netstat -ano | grep :8000` 找 PID 后 `taskkill /F /PID <pid>`。

## Code Conventions & Common Patterns

- **命名**：Python `snake_case`；JSON/WS 字段 `camelCase`（`templateId`、`slideId`、`lyrics_file` 除外，后者跟媒体文件名）；JS `camelCase`。注释/文档/UI 全中文。logger 统一 `logging.getLogger("party")`。
- **JS DOM 构建**：一律 `el(tag, cls, text)` 工厂（admin.js/display.js 各自定义），**禁用 innerHTML 拼动态内容**；状态用 `classList.toggle`；`$ = getElementById`。
- **滑块**：自绘 `bindSlider(root,{onInput,onChange})`（pointer events + `setPointerCapture`）——onInput 拖动中本地视觉，onChange 松手才发 WS；音量 60ms 节流。
- **防抖**：编辑器槽位改动 200ms `debounce` 后 `slide.update`；节目单 list 槽动态行（每行一个删除钮）。
- **错误处理**：非关键路径 `try/catch` 静默 `catch {}`（play()、seek、pointer capture）；上传错误显示在 `#song-form-msg`；删除走 `uiDialog({danger:true, okText:"删除"})` Promise 确认。
- **大屏 diff**：`buildSlide` 全量重建（清屏） vs `patchSlide` 增量——program 模板用 `programsKey`（**标题 + `\u0001` 连接节目列表**，标题变也重建）；其余模板按 slot key 改 `textContent`；高亮只动 `.current/.dim` + `scrollIntoView({block:"center",behavior:"smooth"})`。
- **歌词**：全部歌词行常驻一条 `.lyric-track`，每行按当前句最大字号排版后仅用 `transform: scale()` 呈现档位，避免字号动画中逐字换行；`sizeLyricRows()` 预量并锁定行高，切句时只移动轨道和改档位 class。窗口缩放后先无过渡重排再定位。
- **定时器清理**：`clockTimer` 在 clock 模板 `build()` 内先清再设（250ms tick）；`clearInterval` 不写 if guard（WHATWG no-op）。
- **UI 文案术语**：队列外手动上屏 = 「临时上屏」，队列条目 = 「上屏」；代码内部仍用 on-air/apply。
- **状态解耦**：编辑器 `selectedId` 与上屏 slide **刻意分离**；列表仅 onAirKey 变化时重渲染（防打断悬停）；`openEditor` 不等 state 就绪（init/onState 重试）。
- **动效约定**：进入/强调用 `--spring`，位移/淡出用 `--ease`。文本换新加 `.txt-pop`（base.css，两端共用）；大屏切版 `slide-in`/`slide-out`（旧根延迟 300ms 移除，双根并存期间靠 `#screen-slide > .tmpl` 的 absolute 不互挤）；管理台列表 `rowIn`/`rowOut`（`--i` 决定逐行延迟，删除先滑出 270ms 再真删）、弹窗 `.closing` 淡出（JS 延迟 260ms 后才加 `hidden`）。

## Important Files

- `app.py` — 全部 REST 路由 + WS `handle()`（消息协议权威定义）。
- `state.py` — `ShowState`（字段/默认值）、`snapshot()`、`Hub.broadcast`、`emit()`。
- `store.py` — `Store` 方法（`create_slide(template_id,name,slots)`、`update_slide(sid,name,slots,highlight)`、`duplicate_slide`、`add_song`、歌词增删）、`new_id(prefix)`、默认版式定义（6 模板）。
- `static/js/admin.js` — 控制台全部逻辑（含导播列表、导演台、计时器、抽签和彩排消息桥）。
- `static/js/display.js` — 大屏状态、音频、歌词、锁屏、进度回传和幻灯片增量更新。
- `static/js/templates.js` — `renderers`（welcome/speech/quote/card/program/clock，各 `build(slots)→{root,els}`；clock 无槽位）与 `cleanupTemplate()`。
- `static/css/base.css` — 设计 token（见下），admin/display 共用。

**设计 token**（base.css `:root`）：米白 `--bg:#FAF6EF`、墨 `--ink:#3A332C`、朱红 `--red:#C8402C`、鎏金 `--gold:#C9A227`、深鎏金 `--gold-deep:#A3841E`（米白底上对比更强）、`--gold-soft:#F3E8C8`、`--ink-2/--ink-3`；衬线 `--serif`（Songti SC 优先）、无衬线 `--sans`；缓动 `--ease:cubic-bezier(.22,.61,.36,1)`、弹性 `--spring:cubic-bezier(.34,1.56,.64,1)`（进入/强调动画的过冲）。大字时钟用 Segoe UI + tabular-nums。CSS 尺寸惯例：`clamp(min, vw 基准, max)` + `vh/vw` 响应式。

## Runtime/Tooling Preferences

- 运行时：Python 3.12 + FastAPI/uvicorn；浏览器端 Node 无关（纯浏览器 ES Module，**禁用第三方 JS 库**）。
- 无 CORS、无鉴权：WS 的 `role:"admin"` 只是客户端自述。
- 用户偏好：改动前**先讨论方案**再实现（小修直接做）；UI 观感（动画/模糊/滚动）需用户真机确认，无头浏览器只验证几何/像素。

## Testing & QA

- **没有任何测试框架**；验证 = 起服务 + 浏览器实测（`node --check`/`py_compile` 仅语法）。
- 实测手段：WebSocket 客户端发控制消息（等待 ~600ms 传播）后查 DOM；无头浏览器 `elementFromPoint` + canvas 像素分析判渲染（墨色 `(58,51,44)±45`）。
- 已知坑（改代码前必读）：
  - `GET /api/slides/{sid}` **不存在（405）**；单条读取用列表 + find（歌曲有 GET-by-id）。
  - snapshot 高亮在 `state.slide.highlight`；store 持久化副本在 slides.json 的 slide 字段，`slide.apply` 时恢复，旧数据无该键用 `-1` 兜底。
  - REST `PUT /api/slides/{sid}` 与 WS `slide.update` 是同一 store 记录的两条并行写路径（REST 仅当该幻灯片正在上屏时广播）。
  - `DELETE /api/songs/{sid}` 无条件读 `state.song["id"]`——歌曲字典恒带该键才安全。
  - JSON 写盘非原子（`write_text` 直写），崩溃可能损坏；`_load` 失败降级默认值。
  - `app.on_event("startup")` 在新版 FastAPI 已弃用。
  - 幻灯片编辑器**不随 state 重建**（防焦点丢失），仅 `updateEditorState` 刷新徽标/按钮。
  - `/display?preview=1` **不连接 WS**，由管理台通过 `postMessage` 推送单张幻灯片；不要把预演页接回广播通道。
  - 计时后台任务为 `app.py` 模块级 `timer_task`，开始、暂停、复位必须先取消旧任务，避免重复结束广播。
  - 导播自动推进使用模块级 `playlist_task`；切换条目、退出导播、修改编排或关闭自动模式时必须取消旧任务。歌曲结束由 `song.progress ended` 驱动，幻灯片由服务端定时任务驱动。
  - `playlist.breakaway` 存在时必须暂停自动推进；`stage.resume` 负责恢复队列条目，不能用 `song.select`/`slide.apply` 代替。临时画面默认保留音乐，待命会暂停音乐。
  - `state.playlist.advanceAt` 仅内存使用，snapshot 中的 `slideRemaining` 用于管理台提示；服务重启不恢复运行游标。
  - 模板定时器必须通过 `templates.js` 的 `cleanupTemplate()` 清理；切换模板、退出幻灯片或关闭预览时要停止。
  - 幻灯片数据是用户真机正在编辑的（`data/slides.json`），测试改动必须还原。
