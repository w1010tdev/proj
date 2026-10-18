import { el } from "./shared.js";

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-card");
    const frame = el("div", "c-frame");
    const title = el("div", "c-title", slots.title ?? "");
    const body = el("div", "c-body", slots.body ?? "");
    frame.append(title, body);
    root.append(frame);
    return { root, els: { title, body } };
  },
};
