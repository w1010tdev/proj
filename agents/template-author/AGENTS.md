# 幻灯片模板作者任务书

你只负责新增或修改幻灯片模板。除模板定义、独立渲染模块、模板样式和轻量缩略图映射外，不要改播放列表、选中/上屏状态、导播控制、计时或音频逻辑。

开始前先读仓库根目录的 `AGENTS.md`；两者冲突时以根目录的安全与工程约束为准。

## 交付范围

新增一个模板通常只改这些文件：

| 文件 | 职责 |
|---|---|
| `store.py` | 在 `DEFAULT_TEMPLATES` 中声明元数据和槽位 schema |
| `static/js/slides/<id>.js` | 新模板自己的 `build(slots)` |
| `static/js/slides/registry.js` | 登记 `renderers.<id>` 与 `thumbnailKinds.<id>` |
| `static/css/display.css` | 添加以 `.tmpl-<id>` 为作用域的样式 |
| `README.md` | 仅在新增公开模板时补名称和用途 |

不要手工修改 `data/templates.json`。服务启动时会用 `DEFAULT_TEMPLATES` 增量合并。

## 模板定义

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

- `id` 使用小写英文和连字符，必须与模块文件名、注册表键一致。
- `slots[].key` 在同一模板内唯一，建议 camelCase。
- `type` 只用管理台已支持的 `text`、`textarea`、`list`；`code`（等宽代码框 + 从 `.html` 导入）只给内置的 `html` 模板用，新模板不要用。
- 每个槽位必须有 `label` 和合理 `default`，新建后立即可预览。
- 注释和 UI 文案使用中文。

## 渲染器契约

在 `static/js/slides/<id>.js` 中导出默认对象：

```js
import { el } from "./shared.js";

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-example");
    const title = el("div", "e-title", slots.title ?? "");
    const body = el("div", "e-body", slots.body ?? "");
    root.append(title, body);
    return { root, els: { title, body } };
  },
};
```

然后在 `registry.js` 登记：

```js
import example from "./example.js";

export const renderers = { /* ... */ example };
export const thumbnailKinds = { /* ... */ example: "title-body" };
```

必须遵守：

- `build(slots)` 返回 `{root, els}`，`root` 顶层带 `tmpl tmpl-<id>`。
- `els` 的键与可编辑槽位 `key` 对齐，供大屏增量更新使用。
- 动态文本只用 `textContent` / `el()`，禁止 `innerHTML`。
- 列表模板的节点集合放 `els.rows`；高亮页面仍依赖该字段。
- 每次 `build()` 都必须能独立重建，不依赖上次遗留 DOM 或全局变量。
- 如创建定时器、动画循环或外部观察器，返回 `destroy()`；`templates.js` 会统一调用。参考 `slides/clock.js`。
- 如果模板包含列表、卡片组或复合状态，可提供 `patch(slide, els)`，在 `slide.update` 时自行做增量更新；参考 `slides/lottery.js`。没有 `patch()` 时，大屏按普通 slot 文本更新。
- 不发网络请求，不修改 `window` 全局状态，不引入第三方 JS 库。

## 缩略图契约

管理台左侧缩略图**不能**调用模板 `build()`，也不能每行创建 iframe。只登记轻量类型：

- `title`
- `title-body`
- `quote`
- `card`
- `program`
- `clock`
- `lottery`

优先复用现有类型。如果新模板无法归入这些形态，可扩展 `static/js/slide-thumbs.js` 和 `static/css/admin.css`，但必须保持纯静态 DOM、无定时器、无图片外链，并用 `content-visibility` 兼容长列表。

## 样式契约

- 所有选择器以 `.tmpl-<id>` 顶层作用域，禁止影响其他模板。
- 使用 `base.css` 的 token 和 `--u` 响应式单位。
- 字体使用 `--serif` / `--sans`，颜色沿用墨色、朱红、鎏金体系。
- 动效可用 `var(--ease-out)` / `var(--spring-soft)`，不得阻塞内容出现，必须兼容 `prefers-reduced-motion`。
- 避免固定像素宽度，优先 `clamp()`、`min()`、`vh/vw`。
- 验证长标题、空槽位和超长正文，不允许撑破屏幕。

## 数据流约束

- 模板只是渲染层；选中、插入、上屏与音频都由现有导播系统管理。
- 不要新增第二条播放链路，不要直接操作 `ShowState`，不要发送 WS 消息。
- 管理台右侧表单由 `templates.json` 的槽位 schema 自动生成，不为单个模板硬编码。
- 未上屏页面的编辑只更新本机预览；已上屏页面由 `slide.update` 增量更新。
- 彩排 iframe 与正式大屏共用 `renderers`，视觉必须一致。

## 必做验证

```powershell
node --check static/js/display.js
node --check static/js/templates.js
node --check static/js/slide-thumbs.js
node --check static/js/slides/registry.js
python -m py_compile app.py state.py store.py
```

浏览器至少覆盖：

1. 在任意列表插入点选择“幻灯片 → 按模板新建”，插入后自动选中但未上屏。
2. 双击或 Enter 后正常上屏；背景音乐不被意外打断。
3. 选中未上屏模板并编辑槽位，中央预览更新、大屏不变。
4. 上屏后修改文字，页面增量更新且不重建整页。
5. 导播列表左侧缩略图显示该模板的关键结构，列表滚动无明显卡顿。
6. 1920×1080、1366×768、1024 宽下管理台无横向溢出；大屏在 16:9、4:3 下不破版。
7. 切到其他模板、音乐或待命后，模板定时器/动画循环已通过 `destroy()` 停止。

完成后报告：模板 id、槽位、缩略图类型、修改文件、验证尺寸，以及尚未解决的真机观感风险。
