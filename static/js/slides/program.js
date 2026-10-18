import { el } from "./shared.js";

export default {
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
};
