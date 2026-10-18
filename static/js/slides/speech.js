import { el } from "./shared.js";

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-speech");
    const title = el("div", "s-title", slots.title ?? "");
    const body = el("div", "s-body", slots.body ?? "");
    root.append(title, body);
    return { root, els: { title, body } };
  },
};
