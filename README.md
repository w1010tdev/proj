# 元旦班会 · 大屏展示系统

班级元旦班会用的本地展示系统：管理台（`/admin`）是单页导播工作台，大屏（`/display`）全屏展示。支持歌曲 + 同步歌词播放（逐行 LRC / 逐词 YRC / TTML）、八种幻灯片模板（含自定义 HTML）、WebSocket 实时同步。

## 功能

- **歌曲播放**：上传音频（mp3/m4a/aac/ogg/wav/flac）、封面、歌词；大屏本地播放，进度/音量由管理台控制，自动滚动歌词（英文 + 中文翻译）
- **双播放器切换**：音乐控制台的滑块在「经典播放器」与「AMLL（Apple Music-like Lyrics）」之间切换；AMLL 模式使用 AMLL core v0.7.2 的逐词歌词与由歌曲封面直接生成的暗色流动背景（左侧封面/歌名/歌手，右侧歌词）。控制台「歌词样式」抽屉可实时调整歌词与左侧歌曲信息的字体、字号、字重、歌词宽度（300–4000 px，按宽度与封面尺寸自动计算「左边框↔封面 / 封面↔歌词 / 歌词↔右边框」三处相等间隔，歌词组件占满整屏高度）、正在播放行高度（0% 顶 / 100% 底）、歌词模糊强度（0%–100%，按离当前行的距离渐次模糊）、流动背景的渲染精度（25%–150%）与帧率（15–120 FPS），背景完全由 AMLL 渲染器按封面取色实时生成；支持上传 TTF/OTF/WOFF 字体或搜索控制台本机已安装字体，字体文件自动下发到大屏，display 端无需安装
- **逐词歌词（YRC / QRC）**：支持 `[起点ms,时长ms]词(偏移ms,时长ms)…` 和词前绝对毫秒的 QRC 形态，扫色按每个词的真实起止推进，词间空档停住不硬推；行尾内联「（翻译：…）」与独立翻译行都能识别
- **TTML 歌词**：支持 Apple Music / AMLL 的 `.ttml`（`<p begin end>` 行、`<span begin end>` 逐词、`ttm:role` 翻译/和声/音译）；AMLL 模式直接用 AMLL 官方 TTML 解析器渲染，完整保留词间空格与逐词对拍
- **音频信息自动填充**：上传音频时自动读取歌名、歌手、内嵌封面（ID3 / MP4 / FLAC / Ogg / WAV），手动修改后以手动填写为准
- **歌词延迟微调**：选中歌曲后在「素材操作」里拖动 ±5s 滑块，实时提前/延后歌词以对拍音乐，按歌保存
- **歌词翻译工作台**：独立页面 `/lyrics`，逐行填翻译、自动套好格式写回服务器；正在播这首歌的大屏立刻重排。GBK 歌词会自动转成 UTF-8
- **翻译显示策略**：每一行歌词都显示翻译；翻译字号只有原文的一半、紧贴原文，行与行之间留更大间距，「原文 + 翻译」成对可读
- **幻灯片**：八种模板——主题欢迎、致辞寄语、金句引用、节日贺卡、节目单、整屏时钟、随机抽人、自定义 HTML
- **自定义 HTML 页**：整页 HTML 源码在沙盒 iframe 里渲染（脚本可用，但碰不到本系统页面与接口），可从 `.html` 文件导入；适合现场临时「vibe coding」一页
- **实时同步**：管理台所有操作通过 WebSocket 即时广播到大屏；无后台轮询
- **锁屏**：大屏进入歌曲模式先显示"轻触开始"，解锁后全屏播放
- **单页工作台**：左侧是唯一播放列表，中间预览当前选中项，右侧编辑内容，底部常驻现场控制
- **选中与上屏分离**：单击只切换预览，双击幻灯片才上屏、双击音乐只装填；播放必须显式开始
- **精确插入**：列表头尾及每两项之间都有插入点，可新建模板页面、复用已有页面、选择歌曲或直接上传
- **轻量缩略图**：音乐显示封面与曲名；幻灯片用静态骨架缩略图，不为每一行创建 iframe 或模板定时器
- **手动导播**：没有自动播放、自动切歌或自动推进；上一条 / 下一条、音乐播放和待命由现场显式操作
- **简洁现场栏**：只保留上一条、下一条、倒计时和待命；待命保留队列游标，双击原条目即可恢复
- **环节计时**：大屏悬浮倒计时（数字 + 进度条 + 已用/总时长），最后 10 秒强化提示；预设与输入值同步，支持暂停、继续和复位并隐藏
- **随机抽人模板**：名单可直接在右侧编辑；逐位抽取、不重复、实时更新选中预览和已上屏页面
- **本机预览**：中央画布复用大屏真实渲染器；双击或 Enter 后才改变现场画面
- **快捷键**：方向键选择、Enter 上屏/装填、Space 播放暂停、Alt+方向键导播、Alt+N 插入等
- **拖拽排序**：左侧条目可直接拖动调整顺序；行间间隙与列表末尾空白都算有效落点，落到原位不会画假指示线
- **节目高亮**：高亮是节目单页面自己的属性（与标题、节目列表同级），未上屏也能先选好，上屏即按此播放；节目列表删短时越界下标自动收回
- **素材操作**：右侧检查器底部可复制/删除页面、换/清歌词、删除歌曲；删除会连带移出导播列表，删的若是上屏条目则大屏退回待命屏（背景音乐只暂停、不会静默消失）

## 快速开始

```bash
pip install -r requirements.txt
uvicorn app:app --host 0.0.0.0 --port 8000
```

- 管理台：http://localhost:8000/admin
- 大屏：http://localhost:8000/display
- 歌词翻译工作台：http://localhost:8000/lyrics

首次启动自动创建 `data/`（默认八种版式 + 空库）与 `media/` 目录，无需手动准备。运行时内容变更即写盘，重启不丢失。

> 换新机器部署、迁移旧内容、常见问题见 [`docs/deploy-and-usage.md`](docs/deploy-and-usage.md)。

## 文档

| 文档 | 读者 | 内容 |
|---|---|---|
| [`docs/deploy-and-usage.md`](docs/deploy-and-usage.md) | 使用者 | 新环境部署、现场操作、如何添加新页面、歌词格式、备份迁移、常见问题 |
| [`docs/agent-handoff.md`](docs/agent-handoff.md) | AI Agent / 开发者 | 当前状态、新增模板的完整步骤与契约、红线、验证清单、已知坑、待办 |
| [`AGENTS.md`](AGENTS.md) | AI Agent / 开发者 | 工程约定、架构与数据流、WS 协议、代码惯例、已知坑（权威来源） |
| [`agents/template-author/AGENTS.md`](agents/template-author/AGENTS.md) | 模板作者 Agent | 只做模板时的固定任务书与验收契约 |

## 技术栈

- 后端：Python 3.12 + FastAPI + uvicorn（无数据库，JSON 文件持久化）
- 前端：原生 ES Modules、WebSocket（含断线自动重连），无前端构建步骤
- 图标：Font Awesome Free 6.7.2，文件从 npmmirror 获取后固定在 `static/vendor/fontawesome/`，运行时不依赖外网
- AMLL 歌词组件：`@applemusic-like-lyrics/core` v0.7.2 离线打包至 `static/vendor/amll/`（AGPL-3.0），仅 AMLL 模式按需加载
- 样式：纯 CSS 设计系统（米白 / 墨色 / 朱红 / 鎏金），中央预览使用深墨舞台

## 目录结构

```
├── app.py              # FastAPI 入口：REST + WebSocket + 静态挂载
├── state.py            # 运行时状态（单一事实源）+ WS 连接管理
├── store.py            # 持久化：JSON 读写 + 默认版式 + 媒体落盘
├── static/
│   ├── admin.html      # 管理台
│   ├── display.html    # 大屏
│   ├── lyrics.html     # 歌词翻译工作台
│   ├── css/            # base（设计系统）/ admin / display / lyrics
│   ├── js/             # admin / display / templates / ws / slide-thumbs / lyrics* / amll-player
│   ├── js/slides/      # 每个幻灯片模板一个独立渲染模块 + 注册表
│   └── vendor/         # 本地 Font Awesome 与 AMLL core v0.7.2 离线包
├── agents/
│   └── template-author/AGENTS.md  # 模板作者 Agent 任务书
├── docs/
│   ├── deploy-and-usage.md        # 部署与使用（给使用者）
│   └── agent-handoff.md           # 交接文档（给 Agent / 开发者）
├── samples/lyrics/     # 带翻译的示例歌词（逐行 .lrc / 逐词 .yrc）
├── data/               # 运行时数据（启动自动生成，不提交）
└── media/              # 上传的音频/封面/歌词（不提交）
```

## 数据说明

- `data/slides.json`、`data/songs.json`、`data/templates.json`、`data/playlist.json` 与 `media/` 均为运行时数据，已在 `.gitignore` 中排除；克隆后首次启动自动重建空库
- 版式模板在 `store.py` 的 `DEFAULT_TEMPLATES` 中定义，启动时增量合并进 `templates.json`；新增模板步骤见 `docs/agent-handoff.md` §2 与 `agents/template-author/AGENTS.md`
- 歌词文件在 `media/lrcs/`，扩展名 `.lrc`（逐行）、`.yrc`（逐词）或 `.ttml`（逐词 XML）；解析按内容判断，扩展名只是文件名
- `samples/lyrics/` 自带两份带翻译的示例歌词，可直接上传或粘贴进 `/lyrics` 工作台试效果
- 播放列表 v3 只保存顺序与引用：`{id,type:"song"|"slide",refId}`。播放、切歌和推进均不自动发生
- 管理台的 `selectedItemId` 仅保存在当前页面；实际上屏项以服务端 `playlist.activeId` 为准

## 备注

- 无鉴权：`/admin` 是班级内网自用，请勿暴露公网
- 详细开发约定（WS 协议、代码惯例、已知坑）见 `AGENTS.md`
