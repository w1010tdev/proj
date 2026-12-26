// 低成本幻灯片缩略图：只生成静态骨架与少量文字，不挂 iframe、不启动模板定时器。
import { thumbnailKinds } from "./slides/registry.js";

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

function slot(slots, key) {
  const value = slots?.[key];
  return value === undefined || value === null ? "" : String(value);
}

function line(cls, text) {
  const node = el("span", cls, text);
  node.title = text;
  return node;
}

function buildContent(kind, slots) {
  if (kind === "title-body") {
    return [
      line("tt-title", slot(slots, "title") || "致辞寄语"),
      line("tt-copy", slot(slots, "body") || "正文内容"),
    ];
  }
  if (kind === "quote") {
    return [
      line("tt-quote", slot(slots, "text") || "凡是过往，皆为序章。"),
      line("tt-source", slot(slots, "source") || "出处"),
    ];
  }
  if (kind === "card") {
    const frame = el("div", "tt-frame");
    frame.append(
      line("tt-title", slot(slots, "title") || "新年快乐"),
      line("tt-copy", slot(slots, "body") || "祝福语"),
    );
    return [frame];
  }
  if (kind === "program") {
    const list = el("div", "tt-program");
    for (const item of (slots?.programs || []).slice(0, 3)) {
      list.append(line("tt-program-row", item));
    }
    return [
      line("tt-title compact", slot(slots, "title") || "节目单"),
      list,
    ];
  }
  if (kind === "clock") {
    return [
      el("span", "tt-clock", "20:26"),
      line("tt-source", "新年好"),
    ];
  }
  if (kind === "lottery") {
    const participants = Array.isArray(slots?.participants) ? slots.participants : [];
    const drawn = Array.isArray(slots?.drawn) ? slots.drawn : [];
    return [
      line("tt-kicker", "LUCKY DRAW"),
      line("tt-lottery-winner", slot(slots, "winner") || "随机抽人"),
      line("tt-source", `${participants.length} 人 · 已抽 ${drawn.length}`),
    ];
  }
  if (kind === "html") {
    // 自定义 HTML 页不执行源码，只给一个「代码页」骨架
    const filled = slot(slots, "html").trim().length > 0;
    return [
      line("tt-kicker", "HTML"),
      line("tt-title compact", "</>"),
      line("tt-copy", filled ? "自定义页面" : "空白 HTML"),
    ];
  }
  return [
    line("tt-title", slot(slots, "title") || "主题欢迎"),
    line("tt-copy", slot(slots, "subtitle") || "副标题"),
    line("tt-date", slot(slots, "date") || "2026.1.1"),
  ];
}

export function buildSlideThumbnail(slide, { template = false } = {}) {
  const templateId = slide?.templateId || "welcome";
  const root = el("div", `slide-thumb tmpl-${templateId}${template ? " is-template" : ""}`);
  const slots = slide?.slots || {};
  const content = buildContent(thumbnailKinds[templateId] || "title", slots);
  for (const node of content) root.append(node);
  return root;
}

export function buildTemplateThumbnail(templateId) {
  return buildSlideThumbnail({ templateId, slots: {} }, { template: true });
}
