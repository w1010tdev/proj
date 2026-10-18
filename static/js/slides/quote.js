import { el } from "./shared.js";

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-quote");
    const wrap = el("div", "q-wrap");
    const mark = el("span", "q-mark", "「");
    const markR = el("span", "q-mark-r", "」");
    const text = el("div", "q-text", slots.text ?? "");
    const source = el("div", "q-source", slots.source ?? "");
    wrap.append(mark, text, markR);
    root.append(wrap, source);
    return { root, els: { text, source } };
  },
};
