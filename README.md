# 元旦班会 · 大屏展示系统

班级元旦班会用的本地展示系统：管理台（`/admin`）控制内容，大屏（`/display`）全屏展示。支持歌曲 + 同步歌词播放、六种幻灯片模板、WebSocket 实时同步。

## 功能

- **歌曲播放**：上传音频（mp3/m4a/aac/ogg/wav）、封面、LRC 歌词；大屏本地播放，进度/音量由管理台控制，自动滚动歌词（英文 + 中文翻译）
- **幻灯片**：六种模板——主题欢迎、致辞寄语、金句引用（引号跟随文字）、节日贺卡、节目单（可高亮当前节目）、整屏时钟
- **实时同步**：管理台所有操作通过 WebSocket 即时广播到大屏；无后台轮询
- **锁屏**：大屏进入歌曲模式先显示"轻触开始"，解锁后全屏播放
- **现场导演台**：上一条 / 待命 / 下一条 / 快速熄屏，支持 Alt+方向键、Esc、Alt+B 快捷键
- **唯一导播列表**：音乐与幻灯片混排；可在任意位置插入，音乐可设置为进入后自动播放或等待手动起播
- **临时跳出与恢复**：临时幻灯片、抽签、待命都不会丢失队列位置，处理完可返回原条目继续
- **环节计时**：大屏悬浮倒计时，最后 10 秒强化提示；支持暂停、继续和复位
- **随机抽签**：名单每行一个，抽取结果落盘且默认不重复；大屏滚动揭晓
- **彩排预演**：管理台内嵌真实渲染预览，确认后再推送大屏，不会提前改变现场画面

## 快速开始

```bash
pip install -r requirements.txt
uvicorn app:app --host 0.0.0.0 --port 8000
```

- 管理台：http://localhost:8000/admin
- 大屏：http://localhost:8000/display

首次启动自动创建 `data/`（默认六种版式 + 空库）与 `media/` 目录，无需手动准备。运行时内容变更即写盘，重启不丢失。

## 技术栈

- 后端：Python 3.12 + FastAPI + uvicorn（无数据库，JSON 文件持久化）
- 前端：原生 ES Modules（零第三方库）、WebSocket（含断线自动重连）
- 样式：纯 CSS 设计系统（米白 / 墨色 / 朱红 / 鎏金）

## 目录结构

```
├── app.py              # FastAPI 入口：REST + WebSocket + 静态挂载
├── state.py            # 运行时状态（单一事实源）+ WS 连接管理
├── store.py            # 持久化：JSON 读写 + 默认版式 + 媒体落盘
├── static/
│   ├── admin.html      # 管理台
│   ├── display.html    # 大屏
│   ├── css/            # base（设计系统）/ admin / display
│   └── js/             # admin / display / templates / ws
├── agents/
│   └── template-author/AGENTS.md  # 模板作者 Agent 任务书
├── data/               # 运行时数据（启动自动生成，不提交）
└── media/              # 上传的音频/封面/歌词（不提交）
```

## 数据说明

- `data/slides.json`、`data/songs.json`、`data/templates.json`、`data/lottery.json`、`data/playlist.json` 与 `media/` 均为运行时数据，已在 `.gitignore` 中排除；克隆后首次启动自动重建空库
- 版式模板在 `store.py` 的 `DEFAULT_TEMPLATES` 中定义，启动时增量合并进 `templates.json`；新增模板步骤见 `agents/template-author/AGENTS.md`
- 播放列表 v2 的幻灯片条目支持 `duration=null`（只手动推进），音乐条目支持 `autoPlay=false`（进入后等待播放）

## 备注

- 无鉴权：`/admin` 是班级内网自用，请勿暴露公网
- 详细开发约定（WS 协议、代码惯例、已知坑）见 `AGENTS.md`
