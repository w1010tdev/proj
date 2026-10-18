import { el } from "./shared.js";

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-welcome");
    const title = el("div", "w-title", slots.title ?? "");
    const sub = el("div", "w-sub", slots.subtitle ?? "");
    const date = el("div", "w-date", slots.date ?? "");
    root.append(title, sub, date);
    return { root, els: { title, subtitle: sub, date } };
  },
};
