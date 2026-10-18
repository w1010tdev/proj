# 幻灯片模板作者任务书

你只负责新增或修改内置幻灯片模板。除模板定义、渲染器、模板样式和必要的测试说明外，不要改动播放列表、导播状态机、抽签、计时或音频逻辑。

开始前先阅读仓库根目录的 `AGENTS.md`。本文件是模板任务的补充契约，两者冲突时以根目录文件的安全与工程约束为准。

## 交付范围

新增一个模板通常只改这些文件：

| 文件 | 职责 |
|---|---|
| `store.py` | 在 `DEFAULT_TEMPLATES` 中声明模板元数据和槽位 schema |
| `static/js/templates.js` | 在 `renderers` 中注册同 id 的渲染器 |
| `static/css/display.css` | 添加以 `.tmpl-<id>` 为作用域的样式 |
| `README.md` 或模板说明 | 模板名称、用途和槽位说明（仅在新增公开模板时） |

不要手动修改 `data/templates.json`。服务启动时会把 `DEFAULT_TEMPLATES` 增量合并进运行时模板列表。

## 模板定义

在 `DEFAULT_TEMPLATES` 中加入一项，示例：

```python
{
    "id": "example",
    "name": "示例模板",
    "desc": "一句话说明版式和适用场景",
    "slots": [
        {"key": "title", "label": "标题", "type": "text", "default": "默认标题"},
        {"key": "body", "label": "正文", "type": "textarea", "default": "默认正文"},
        {"key": "items", "label": "条目", "type": "list", "default": ["第一项", "第二项"]},
    ],
}
```

约束：

- `id` 使用小写英文和连字符，必须与 `renderers` 的键完全一致。
- `slots[].key` 在同一模板内唯一，建议使用 camelCase。
- `type` 只使用现有编辑器支持的 `text`、`textarea`、`list`。
- 每个槽位必须提供 `label` 和合理 `default`，确保新建页面立即可以上屏。
- UI 文案和注释使用中文。

## 渲染器契约

在 `static/js/templates.js` 的 `renderers` 中注册：

```js
example: {
  build(slots) {
    const root = el("div", "tmpl tmpl-example");
    const title = el("div", "e-title", slots.title ?? "");
    const body = el("div", "e-body", slots.body ?? "");
    root.append(title, body);
    return { root, els: { title, body } };
  },
},
```

必须遵守：

- `build(slots)` 返回 `{ root, els }`，`root` 顶层必须带 `tmpl tmpl-<id>`。
- `els` 的键与可编辑槽位 `key` 对齐；实时编辑会通过这些 DOM 节点做增量更新。
- 所有动态文本通过 `textContent` 或 `el(tag, cls, text)` 写入，禁止 `innerHTML`。
- 列表模板的节点集合使用 `els.rows`，便于节目高亮复用；若不需要高亮也需保持增量更新安全。
- `build()` 必须可重复执行；不要依赖上一次构建遗留的 DOM。
- 需要使用定时器时，把清理函数接入 `cleanupTemplate()`，避免切走模板后继续运行。
- 不引入第三方库，不修改全局 `window` 状态，不发起网络请求。

## 样式契约

- 所有选择器以 `.tmpl-<id>` 为顶层作用域，禁止影响其他模板。
- 使用 `base.css` 的设计 token 和 `--u` 响应式单位；大屏在 16:9、4:3 和超宽比例下都要成立。
- 文本优先使用现有 `--serif` / `--sans`，颜色使用既有墨色、朱红、鎏金体系。
- 进入动效可用 `var(--ease-out)` 或 `var(--spring-soft)`；不得阻塞内容出现。
- 必须兼容 `prefers-reduced-motion: reduce`。
- 避免固定像素宽度；使用 `clamp()`、`min()`、`vh/vw` 和现有 token。
- 长标题、空槽位、超长正文必须验证，不允许撑破屏幕。

## 数据流约束

- 模板只是页面内容的渲染层；播放顺序、停留时间和临时跳出由导播系统管理。
- 不要新增第二条播放链路，不要直接操作 `ShowState`。
- 管理台编辑器由 `templates.json` 的槽位 schema 自动生成，不应为单个模板硬编码表单。
- 彩排和正式大屏共用 `renderers`，两边视觉必须一致。
- `clock` 是需要清理定时器的参考实现。

## 必做验证

```powershell
node --check static/js/display.js
node --check static/js/templates.js
python -m py_compile app.py state.py store.py
```

浏览器验证至少覆盖：

1. 在页面库新建该模板，默认内容可正常显示。
2. 编辑每个槽位，彩排预览即时更新。
3. 推送到大屏后修改内容，不重建整页且文字更新正常。
4. 导播列表插入该模板，自动停留和“返回队列”正常。
5. 1920×1080、1440×900、1200×800 下无溢出。
6. 减少动态效果模式下无长动画或布局跳动。
7. 切到其他模板、歌曲或待命后，模板定时器已停止。

完成后报告：新增模板 id、槽位、修改文件、验证尺寸，以及任何尚未解决的真机观感风险。
