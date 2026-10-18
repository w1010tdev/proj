// 幻灯片模板渲染注册表。
// 新增模板时在此注册 renderer，并同步 store.py 的 DEFAULT_TEMPLATES 与 display.css。

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

let clockTimer = 0;

function stopTemplateTimers() {
  clearInterval(clockTimer);
  clockTimer = 0;
}

export const renderers = {
  welcome: {
    build(slots) {
      const root = el("div", "tmpl tmpl-welcome");
      const title = el("div", "w-title", slots.title ?? "");
      const sub = el("div", "w-sub", slots.subtitle ?? "");
      const date = el("div", "w-date", slots.date ?? "");
      root.append(title, sub, date);
      return { root, els: { title, subtitle: sub, date } };
    },
  },
  speech: {
    build(slots) {
      const root = el("div", "tmpl tmpl-speech");
      const title = el("div", "s-title", slots.title ?? "");
      const body = el("div", "s-body", slots.body ?? "");
      root.append(title, body);
      return { root, els: { title, body } };
    },
  },
  quote: {
    build(slots) {
      const root = el("div", "tmpl tmpl-quote");
      // 引号跟随文字：包裹文本块，左右引号浮在文本左上/右下角。
      const wrap = el("div", "q-wrap");
      const mark = el("span", "q-mark", "「");
      const markR = el("span", "q-mark-r", "」");
      const text = el("div", "q-text", slots.text ?? "");
      const source = el("div", "q-source", slots.source ?? "");
      wrap.append(mark, text, markR);
      root.append(wrap, source);
      return { root, els: { text, source } };
    },
  },
  card: {
    build(slots) {
      const root = el("div", "tmpl tmpl-card");
      const frame = el("div", "c-frame");
      const title = el("div", "c-title", slots.title ?? "");
      const body = el("div", "c-body", slots.body ?? "");
      frame.append(title, body);
      root.append(frame);
      return { root, els: { title, body } };
    },
  },
  program: {
    build(slots) {
      const root = el("div", "tmpl tmpl-program");
      const title = el("div", "p-title", slots.title ?? "");
      const list = el("ol", "p-list");
      const rows = [];
      for (const program of slots.programs || []) {
        const row = el("li", "p-row", program);
        rows.push(row);
        list.append(row);
      }
      root.append(title, list);
      return { root, els: { title, list, rows } };
    },
  },
  clock: {
    build() {
      const root = el("div", "tmpl tmpl-clock");
      const time = el("div", "cl-time", "--:--:--");
      const date = el("div", "cl-date", "");
      root.append(time, date);
      const tick = () => {
        const current = new Date();
        time.textContent =
          `${String(current.getHours()).padStart(2, "0")}:${String(current.getMinutes()).padStart(2, "0")}:${String(current.getSeconds()).padStart(2, "0")}`;
        date.textContent =
          `${current.getFullYear()}年${current.getMonth() + 1}月${current.getDate()}日 · 星期${"日一二三四五六"[current.getDay()]}`;
      };
      stopTemplateTimers();
      tick();
      clockTimer = setInterval(tick, 250);
      return { root, els: {} };
    },
  },
};

export function cleanupTemplate() {
  stopTemplateTimers();
}
