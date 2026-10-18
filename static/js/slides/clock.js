import { el } from "./shared.js";

export default {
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
    tick();
    const timer = setInterval(tick, 250);
    return {
      root,
      els: {},
      destroy() {
        clearInterval(timer);
      },
    };
  },
};
