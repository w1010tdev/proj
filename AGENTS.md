# Repository Guidelines

元旦班会（New Year's class party）大屏展示系统：FastAPI 后端 + 两个原生 ES Module 前端页面（单页工作台 `/admin`、大屏 `/display`），通过单条 WebSocket 通道同步全量状态。无数据库、无构建系统、无测试框架。图标资源固定在本地，前端运行时不依赖外网。git 仓库按里程碑提交维护（`data/`、`media/` 已 gitignore）。代码注释与 UI 均为中文。

## Project Overview

- 管理台（`static/admin.html` + `admin.js`）：单页导播工作台。左侧唯一播放列表，中间选中项预览/音乐控制，右侧内容编辑，底部常驻现场控制。
- 大屏（`static/display.html` + `display.js`）：只渲染状态；本地播放音频 + LRC 歌词滚动；渲染幻灯片模板、倒计时和待命屏。
- 后端：REST（内容 CRUD + 上传 + 播放列表编排）+ WebSocket（运行时控制与状态广播）。
- 运行时状态不持久化；内容（幻灯片/歌曲/版式/播放列表）变更即写盘 `data/*.json`，媒体落盘 `media/`。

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
- **画面与音频解耦**：`mode` 只描述当前屏幕；`song` 可以独立继续播放。激活幻灯片不会清空当前歌曲；播放、暂停、进度和音量由中央音乐控制台或 Space 显式操作。待命、以及「上屏条目被删掉」都只把音乐压成 `paused` 并保留槽位（可再按播放继续），只有歌曲文件已从曲库删除时才清空槽位。
- **唯一导播列表**：`playlist.items` 是唯一顺序，v3 条目仅为 `{id,type:"song"|"slide",refId}`。管理台在头尾和每两项之间提供插入点，插入后只选中、不上屏。
- **素材操作**：右侧检查器底部的「素材操作」区块是删除/复制页面、换/清歌词、删除歌曲的唯一前端入口（对应 `POST /api/slides/{id}/duplicate`、`DELETE /api/slides|songs/{id}`、`POST|DELETE /api/songs/{id}/lyrics`）。复制后立刻把副本插到当前页之后并选中（列表里看不见的页面等于不存在）；删除走 `uiDialog` 确认，文案里说明会连带移出导播列表、必要时退回待命屏。
- **WS 协议**（`app.py handle()`）：
  - 客户端首条必须 `{"type":"hello","role":"admin"|"display"}`，默认 display；服务端回 restore 全量快照。
  - 客户端→服务端：`song.play`、`song.lyricsOffset{songId,offset}`（歌词延迟微调，正=延后、负=提前，限幅 ±10s/0.05s 档，写 `songs.json`）、`song.pause`、`song.seek{t}`、`song.volume{v}`、`slide.update{slideId,name?,slots?}`、`slide.highlight{slideId,index}`、`stage.prev`、`stage.next`、`stage.standby`、`playlist.activate{itemId}`、`timer.*`、`song.progress{id,seq,position,duration,ended}`、`song.error{id}`、`player.config{config}`（播放器模式与 AMLL 歌词/左侧歌曲信息的字体、字号、字重、宽度、当前行位置，写 `data/settings.json`；`width` 单位为 px，300–4000，旧百分比配置启动时自动 ×10 迁移；另有流动背景 `renderScale`（25–150%，相对 devicePixelRatio）、`fps`（15–120）与歌词焦外模糊 `blurIntensity`（0–100%，默认 70））。进度/错误回传必须带 `id`，服务端按 `state.song["id"]` 校验，切歌后的迟到回传直接丢弃。`slide.highlight` 是**属性写入**（随时可发、带 `slideId`、写盘），`index` 越界或该页非 program 模板一律归 `-1`。
  - v2 的 `song.select`、`slide.apply`、`stage.tempSlide`、`playlist.auto`，以及旧熄屏/独立抽签/跳出恢复路径均已移除；未知 type 静默忽略。
  - 服务端→客户端：`state`（reason: restore|play|pause|seek|volume|update|highlight|standby|playlist|playlist-config|timer|ended|error|progress|lyrics|lyrics-offset|player-config）。`progress` 只发给 admin，避免大屏被自己的快照回弹；`ended` 是一次性事件，服务端用「是否仍在 playing」的语义守卫，不用 seq；`lyrics` 只在歌词文件被替换、且这首歌正占着槽位时发，大屏据此重拉歌词并原地重排（不动音频、不回到开头）；`lyrics-offset` 只重算焦点与扫色，不动音频也不重拉歌词。
- **删除与运行时收敛**：`DELETE /api/slides|songs/{id}` 会连带移除播放列表引用；若删的正是上屏条目，`sync_playlist_runtime()` 把画面退回待命屏（`mode="idle"` + 清空 slide + 清队列游标 + 音乐压成 paused），随后由端点 `bump()` 并广播 `playlist-config`（管理台据此重拉列表）。**先广播判断、后清状态**：不要在 `sync_playlist_runtime()` 之后再用 `state.slide["id"] == sid` 判断是否上屏，那时状态已被清空。
- 视图模型（snapshot）：`{seq, mode:"song"|"slide"|"idle", timer:{…}, playlist:{activeId,index,total,running}, song:{…}, slide:{…}|null, player:{mode,amll:{fontFamily,fontSize,fontWeight,width,alignPos,infoFontFamily,infoFontSize,infoFontWeight}}}`。倒计时用 `endsAt` 与服务端 `now` 校正本地时钟，不逐秒广播。snapshot 的 `highlight` 来自 `state.highlight`（上屏时由该页持久化属性带过来），store 中的 slide 才是属性的真身；未上屏的改动只写 store、不产生广播。
- 播放列表 v3 在 `data/playlist.json`；整体 GET/PUT 之外支持 `/api/playlist/items` 插入/删除、`/api/playlist/pages` 原子新建页面并插入、`/api/playlist/order` 重排。v2 的 `autoPlay`/`duration` 在启动迁移时丢弃，但保留 item id、引用与顺序。
- 随机抽人已并入幻灯片模板：名单、当前结果、已抽名单分别存在 slide slots 的 `participants`、`winner`、`drawn` 中；`winner`/`drawn` 由右侧抽取控制维护，不显示为普通编辑字段。

## Key Directories

| 路径 | 职责 |
|---|---|
| `app.py` | FastAPI 入口：REST 路由、WS handler、静态挂载、计时任务 |
| `state.py` | `ShowState`（内存事实源）+ `Hub`（WS 连接/定向广播）+ `emit()` |
| `store.py` | `Store`：JSON 原子读写、id 生成、上传落盘、音频标签自动填充、内置版式、播放列表 v3 |
| `media_meta.py` | 纯标准库音频标签解析：ID3v2 / MP4(ilst) / FLAC / Ogg / WAV 的标题、歌手、内嵌封面 |
| `fonts.py` | 纯标准库字体管理：上传字体落盘、Windows 本机字体探测与复制（保证 display 端无该字体也能通过 `@font-face` 显示） |
| `data/` | `slides.json`、`songs.json`、`templates.json`、`playlist.json`、`settings.json`（播放器配置）、`fonts.json`（字体索引） |
| `media/` | `songs/`、`covers/`、`lrcs/`、`fonts/`（上传/本机字体文件，文件名 = 字体 id + 扩展名） |
| `static/` | `admin.html` / `display.html` + `css/` + `js/` |
| `static/js/slides/` | 模板注册表与单模板模块；clock 自带 `destroy()` |
| `static/js/templates.js` | 模板运行时：`renderTemplate()` 建页、`cleanupTemplate()` 清理 |
| `static/js/slide-thumbs.js` | 管理台静态缩略图，只读 `thumbnailKinds`，不执行模板 `build()` |
| `static/js/lyrics.js` | 歌词解析纯函数：LRC / YRC（逐词，兼容 QRC 绝对毫秒）/ TTML（逐词 XML）/ 纯文本、`sweepProgress()`、编码兜底（UTF-8→GBK） |
| `samples/lyrics/` | 两份带翻译的示例歌词（逐行 `.lrc` / 逐词 `.yrc`），可直接上传或粘贴进 `/lyrics` 工作台 |
| `static/js/lyrics-edit.js` | 歌词工作台的编辑模型：按原始行保留一切，只替换原文/翻译，写回仍能被 `lyrics.js` 识别 |
| `static/lyrics.html` + `static/js/lyrics-tool.js` + `static/css/lyrics.css` | 独立页面 `/lyrics`：逐行填翻译、保存写回服务器、导出文件 |
| `static/js/slides/html.js` | 「自定义 HTML」模板：沙盒 iframe（`sandbox="allow-scripts"`）+ 自带 `patch` / `destroy` |
| `static/js/amll-player.js` | AMLL v0.7.2 歌词与流动背景封装：按需动态加载本地 bundle；**TTML 直接交给官方 `@applemusic-like-lyrics/ttml` 的 `parseTTML()`**（保留 `<span>` 间空格与逐词时间轴，不经过 `lyrics.js` 自写解析），LRC/YRC/纯文本仍由 `lyrics.js` 行模型转成 `LyricLine[]`；把封面压暗提饱和后作为 `BackgroundRender.setAlbum()` 取色素材（避免亮部主色导致背景过亮）；背景完全由 AMLL WebGL 流动渐变渲染，不叠加静态封面模糊层，精度/帧率由 `renderScale`/`fps` 实时下发到 `setRenderScale()`/`setFPS()` |
| `static/vendor/amll/` | 固定本地的 AMLL core v0.7.2 ESM bundle（`amll-core.bundle.mjs`）、官方 TTML 解析模块 v1.0.1（`amll-ttml.bundle.mjs`）、`style.css`、AGPL-3.0 `LICENSE.txt` 与来源说明 `NOTICE.txt`，运行时不依赖外网 |
| `static/vendor/fontawesome/` | 从 npmmirror 固定的 Font Awesome 6.7.2 CSS/字体 |
| `agents/template-author/AGENTS.md` | 后续模板作者 Agent 的固定任务书与验收契约 |
| `docs/agent-handoff.md` | Agent 交接文档：当前状态、新增模板完整步骤与契约、红线、验证清单、待办 |
| `docs/deploy-and-usage.md` | 使用者文档：新环境部署、现场操作、添加页面、歌词格式、备份迁移 |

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
node --check static/js/slides/html.js
node --check static/js/lyrics.js
node --check static/js/lyrics-edit.js
node --check static/js/lyrics-tool.js
python -m py_compile app.py state.py store.py media_meta.py fonts.py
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
- **拖拽排序**：`dragover`/`drop` 只绑在 `#playlist-list` 容器上一次（`bindPlaylistDrag`），行会被整体重建、容器常在；落点用 `dropTargetAt(clientY)` 按行中线换算成插入位，行间 17px 的「+」间隙与列表末尾空白都算有效落点。落点等于原位（`from` / `from+1`）时不画金线，避免"显示了却插不进去"。
- **节目高亮**：高亮是幻灯片**自身属性**（与 `name`、`slots` 同级，存 `slides.json` 的 `highlight`），**任何时刻都能改**，不只上屏时。消息带 `slideId`，服务端先写盘；只有当 `st.mode === "slide"` 且 `st.slide.id === slide.id`（即该页此刻真在屏上）才额外改运行时状态并广播。管理台不按 `activeId` 判断，同一页被引用两次也算上屏；未上屏时行照常可点、`current` 照常显示这页自己的值、预览也照此渲染，标题说明写「上屏时按此高亮播放」。节目列表被删短时服务端把越界下标收回。`setSlideHighlight()` 先改本地再发 `slide.highlight`，预览/缩略图无需等回显。
- **编辑防抖**：页面名 220ms 合并；槽位提交按 slide id 保存单个计时器，避免每次输入创建新 debounce。编辑器不随每次 state 重建，防止焦点丢失。
- **编辑脏标记**（`localEdits` / `markLocalEdit` / `hasPendingEdit`）：编辑**已上屏**的页面时，大屏每 500ms 回传的 progress 会让管理台收到全量 state，`syncSlideFromState` 若照单全收就会用旧快照覆盖本地输入；而 `updateSlideSlots` 的 debounce 回调读的是 `slide.slots` **引用**，一旦在窗口内被覆盖，到期就会把旧内容提交上去（输入框显示新值、磁盘和大屏却是旧值）。因此本地编辑时打脏标记，`syncSlideFromState` 在服务端追上本地之前（slots 与 name 都一致即视为追上）不覆盖文本字段，只同步独立的高亮属性；1.5s 保险阀防止永久挡住远程更新。**改这段逻辑前先跑 `.workbuddy/probes/edit_race.py` 与 `dirty_guard.py`**。
- **滑块**：`bindSlider(root,{onInput,onChange})` 使用 pointer events；拖动只改本地视觉，松手才发 WS，支持方向键。
- **AMLL 布局**：`#screen-song.amll-mode` 用五列 grid 表达「左间隔 / 封面 / 中间隔 / 歌词 / 右间隔」，三个间隔都由 `--amll-gap: (100% - 封面宽 - 歌词宽) / 3` 得出并恒相等；歌词宽度取控制台 px 值（300–4000，超出屏幕时自动收缩并留 8px 等距），`.amll-lyric-host` 绝对定位 `top:0;bottom:0;height:100%` 占满整屏高度，不改左列三行居中布局。歌词焦外模糊由 AMLL 内置「离当前行距离」模糊实现：`amll-player.js` 的 `createDistanceBlur()` 用 `MutationObserver` 把 AMLL 写入的逐行 `filter: blur()` 按 `blurIntensity / 20` 倍放大（0%→0、70%→3.5×、100%→5×，上限 30px；spring 模式原生上限 5px 偏轻），WeakMap 记录 AMLL 原始 blur 值、滑块变化时调 `reblur()` 重算全部已渲染行，`data-blur-gain` 防自触发二次放大；当前行仍为 0px 清晰，上下行渐次模糊。上下边缘**不做**固定模糊带/遮罩 fading（`#screen-song.amll-mode::before/::after` 保持 `display:none`）。`.amll-bg-host` 只保留深色兜底与 `.amll-bg-canvas`（AMLL `BackgroundRender` 的 WebGL 画布），已移除旧的封面模糊底层与漂移动画。**字号/字重变量不可在 `.amll-lyric-host` 上重复声明默认值**（元素自身声明会盖掉从 `#screen-song` 继承的动态值，导致字号滑块无效）：`--amll-lp-font-size` / `--amll-lp-font-weight` / `--amll-lp-width` / `--amll-lyric-width` 的默认值只写在 `#screen-song.amll-mode`，`amll-player.js` 的 `applyConfigDom()` 同时写到 `lyricHost.style` 与 `rootEl.style`，并在字号变化时调用 `lyricPlayer.onResize()` 刷新 AMLL 缓存的 `baseFontSize`。字重滑块按 25 分档（100–900）。
- **错误处理**：非关键 `try/catch` 静默；上传/插入错误显示在插入弹窗；移出播放列表走 `uiDialog` 确认。
- **大屏 diff**：`buildSlide` 全量重建，`patchSlide` 增量更新；program 模板用标题 + 节目列表 key 决定是否重建；其余模板按 slot key 改 `textContent`；高亮只动 `.current/.dim`。
- **歌词**：全部歌词行常驻一条 `.lyric-track`，每行按最大字号预排版，仅用 `transform: scale()` 换档，避免换行跳动；窗口缩放先无过渡重排再定位。
- **歌词解析分层**：`lyrics.js`（大屏渲染用，会丢原始行）与 `lyrics-edit.js`（工作台编辑用，保留原始行）都是**纯函数模块**，`display.js` / `lyrics-tool.js` 只管 DOM 与请求。改解析规则要同时看这两处，并跑 `.workbuddy/probes/lyrics_unit.mjs` 与 `lyrics_edit_unit.mjs`（Node 直接 import，不需要起服务）。
- **YRC / QRC 逐词**：YRC 行格式 `[起点ms,时长ms]词(偏移ms,时长ms)…`；网易云导出的 `.lrc` 常见 QRC 形态 `[起点ms,时长ms](起点ms,时长ms,标记)词…`（时间标记在词前，第二个数字 > 起点时按绝对终点）。词时间都落在行时长内按相对偏移，否则按绝对毫秒。翻译可以是**行尾内联 `（翻译：…）`**，或紧随其后的 `[mm:ss.xx]译文` 行（按起点 ±120ms 挂回）；LRC 仍是行内 `（翻译：…）`。逐词行原文与词时间绑定，工作台里只读。
- **歌词延迟微调**：按歌存 `songs.json` 的 `lyricsOffset`（秒），大屏用 `lyricTime() = audio.currentTime - lyricOffset` 取歌词时间轴——正值把歌词往后推，负值往前拉。管理台在选中音乐的「素材操作」里提供 ±5s 滑块，拖动实时发 WS，服务端写盘并 `emit("lyrics-offset")`。
- **翻译行是原文的附属**：每一行都显示翻译，字号 40px（原文 52px 的约七成七，随 `.lyric-body` 档位一起缩放），紧贴原文；组间距离靠 `.lyric-line` 的 `padding-block`（.5u）拉开（组内约 10px、组间约 40px）。行盒高度由 JS 锁定、内边距全档一致，切句不跳动。别把翻译调回 34px，也别把字色调浅——大屏有游走光斑，浅色字会糊进背景（当前用深墨 #3B3229 / 当前行深鎏金 #6E4F08，不加底色块）。
- **code 槽位**：`slots[].type === "code"` 时管理台给等宽、不换行的文本框并提供「从 .html 文件导入」；其余类型仍是 `text` / `textarea` / `list`。
- **自定义 HTML 模板**：必须自带 `patch()`（通用路径会把槽位当纯文本写进 `textContent`），iframe 用 `sandbox="allow-scripts"`（不给同源权限，页面脚本碰不到宿主与接口，也用不了 `localStorage`），并返回 `destroy()` 清空 `srcdoc` 让页面里的定时器/音频停掉。
- **模板清理**：模板 `build()` 如需定时器，返回 `{root,els,destroy}`；`templates.js` 的 `cleanupTemplate()` 调用当前 `destroy`。不要让 clock 这类模板自己维护全局计时器。
- **动效**：管理台选中用金色、上屏用朱红；进入/强调用 `--spring-soft`，位移/淡出用 `--ease-out`。尊重 `prefers-reduced-motion`。
- **UI 文案**：队列外没有“临时幻灯片”；需要临时内容就直接插入播放列表并选中。待命保留 queue cursor，双击原条目即恢复。

## Important Files

- `app.py` — REST 路由 + WS `handle()`（协议权威定义）+ `timer_task`。
- `state.py` — `ShowState` 字段、`snapshot()`、`Hub.broadcast`、`emit()`。
- `store.py` — `Store` 方法、`DEFAULT_TEMPLATES`、播放列表 v3 归一化、`_save()` 原子写盘。
- `static/js/admin.js` — 单页工作台全部逻辑：列表/插槽、选中预览、编辑、音乐控制、导入、计时、随机抽人模板控制、快捷键。
- `static/js/display.js` — 大屏状态、音频、歌词、锁屏、进度回传和幻灯片增量更新。
- `static/js/templates.js` — `renderTemplate()` 与 `cleanupTemplate()`。
- `static/js/slides/*.js` — 每个模板的独立 DOM 构建函数；`registry.js` 同时登记 `renderers` 与 `thumbnailKinds`。
- `static/js/lyrics.js` / `static/js/lyrics-edit.js` — 歌词解析（大屏）与歌词编辑模型（工作台），都是纯函数。
- `static/js/lyrics-tool.js` — `/lyrics` 页面逻辑：选歌、逐行填翻译、`PUT /api/songs/{id}/lyrics` 写回、导出。
- `static/css/base.css` — 设计 token（米白 / 墨色 / 朱红 / 鎏金、字体、缓动、`--u`）。

**设计 token**（以 `static/css/base.css` 为准）：`--bg:#FAF5EC`、`--bg-soft:#F3EBDD`、`--card:#FFFDF8`、`--ink:#342D26`、`--ink-2:#867A6C`、`--ink-3:#6A6055`、`--red:#C23A26`、`--red-deep:#9E2B1B`、`--red-soft:#F7E1D9`、`--gold:#C99A1E`、`--gold-deep:#9C7A14`、`--gold-soft:#F5E9C4`、`--line:#E6DCC8`；衬线 `--serif`、无衬线 `--sans`；`--ease`、`--ease-out`、`--ease-soft`、`--spring`、`--spring-soft`；响应式单位 `--u: min(1vw, 1.77778vh)`。管理台中央舞台使用深墨背景，大屏视觉保持米白/朱红/鎏金体系。

## Runtime/Tooling Preferences

- 运行时：Python 3.12 + FastAPI/uvicorn；浏览器端纯 ES Module，无构建步骤和第三方 JS 库。
- 无 CORS、无鉴权：WS 的 `role:"admin"` 只是客户端自述，班级内网自用，不要暴露公网。
- 用户偏好：大改先讨论方案；小修直接做。UI 观感需真机确认，无头浏览器只验证几何、运行错误和像素。

## Testing & QA

- **没有测试框架**；验证 = 起服务 + 浏览器实测 + 必要 WS 客户端测试。
- 最少检查：
  - `node --check` 上述 JS；`python -m py_compile app.py state.py store.py media_meta.py fonts.py`。注意：对带 `import` 的 ESM 文件（如 `admin.js`），`node --check xxx.js` 可能按 CJS 解析漏掉未闭合括号，应改用 `node --input-type=module --check < static/js/admin.js` 或复制为 `.mjs` 再检查。
  - 单击不改变 `playlist.activeId`；双击幻灯片/音乐才激活。
  - 音乐装填后为 `loaded`，按播放才 `playing`；结束不回退当前队列项。
  - 每个插入点都打开同一插入流程；插入后自动选中但不上屏；移除后顺序恢复。
  - 幻灯片非上屏编辑只改预览；上屏中的编辑才实时广播。
  - 计时抽屉、待命后双击恢复、随机抽人连续抽取与重置、项目移除确认。
  - 素材操作：复制后副本紧跟当前页并自动选中；删除上屏中的页面会退回待命屏、背景音乐保持 `paused`、管理台列表同步刷新；删除曲库歌曲会清空槽位。
  - 拖拽：行间「+」间隙、末尾空白都能落位；拖到原位不出现金线、松手顺序不变。
  - 节目高亮：未上屏时也能选并保存（页面属性，不是运行时开关）；选完再双击上屏，大屏直接用该高亮，不需要上屏后再点一次；上屏中切换仍实时生效；节目删短后越界下标自动收回。
  - 歌词翻译行：每一行都显示翻译；翻译字号小于下一句歌词；翻译与原文的间隔小于与下一句的间隔（`.workbuddy/probes/trans_layout.py`，隔离副本 + 8010 端口，不碰正在跑的服务）。
  - 1920×1080、1366×768（必要时 1024 宽）无横向溢出。
- **已知坑**：
  - `GET /api/slides/{sid}` 不存在（405）；单条读取用列表 + find（歌曲有 GET-by-id）。
  - 高亮是幻灯片属性：真身在 `slides.json` 的 `highlight`，`state.highlight` 是它在上屏期间的运行时副本。写属性走 `slide.highlight{slideId,index}`（随时可发）；只有该页在屏上时才 `bump() + emit("highlight")`，否则不广播也不能假定别的管理台会看到。节目列表被删短时 `normalize_highlight()` 负责把越界下标收回 `-1`。
  - `state.song` 字典必须始终带 `id` 键：`snapshot()` 与 `sync_playlist_runtime()` 都直接索引 `state.song["id"]`。
  - `sync_playlist_runtime()` 只改内存、**不广播**；调用方必须自己 `bump()` + `emit()`。它执行后 `state.slide` 已清空，别再用清空后的字段判断「是否上屏」（旧 `api_delete_slide` 就这么漏掉了广播）。
  - 大屏音频的「停止」以快照里的 `song.status` 兜底（`onState` 末尾），新增 reason 不必再逐个补 `audio.pause()`。
  - REST `PUT /api/slides/{sid}` 与 WS `slide.update` 是两条并行写路径；REST 仅上屏时广播。
  - 歌词有两条写路径：`POST /api/songs/{sid}/lyrics`（上传文件）与 `PUT /api/songs/{sid}/lyrics`（JSON 文本，工作台用）。两者都保留/指定扩展名（`.lrc` / `.yrc` / `.ttml`），并在歌词属于当前槽位时 `emit("lyrics")`；`lyrics.js` 按**内容**判断逐行/逐词/TTML，扩展名只是文件名。
  - 歌曲上传：`POST /api/songs/probe` 只读音频标签供表单预填，`store.add_song` 落盘后再用 `media_meta.read_audio_metadata()` 兜底。优先级恒为 **用户手填 > 音频标签 > TTML 元数据 > 文件名**；管理台用 `titleTouched` / `artistTouched` / `coverTouched` 守住手动值不被探测结果覆盖。
  - 歌词文件可能是 GBK：`lyrics.js` 的 `decodeLyricText()` 先按 UTF-8 严格解、失败退 GBK；工作台保存时统一写 UTF-8。
  - 自定义 HTML 页在沙盒 iframe 里：页面脚本拿不到 `localStorage` / 父窗口 / 本系统接口，外网资源也不保证可用（现场可能断网），样式请内联。
  - `app.on_event("startup")` 在新版 FastAPI 已弃用。
  - `/display?preview=1` 不连接 WS，靠 admin `postMessage` 推单张幻灯片；不要接回广播。
  - 计时后台任务必须先取消旧任务，避免重复结束广播。
  - `.slide-thumb` 自带 `height:100%` + `contain:strict`，只能放进**高度确定**的容器（`.row-thumb`、`.asset-option .row-thumb`）。作为 auto 高度 `button` 的直接子元素会形成循环依赖：按钮高度按缩略图算，标题和描述溢出卡片框、被下一行卡片盖住（模板卡改用 `aspect-ratio: 100/26` 撑开高度修复）。
  - 模板定时器必须接 `renderTemplate()`/`cleanupTemplate()`；缩略图侧绝不能调用模板 `build()`。
  - Font Awesome 本地路径必须保留 `static/vendor/fontawesome/webfonts/`，否则图标会变成空按钮。
  - `data/slides.json`、`data/playlist.json` 是用户真实内容，测试改动必须还原。
