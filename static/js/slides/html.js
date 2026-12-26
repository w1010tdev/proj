import { el } from "./shared.js";

// 空内容时的占位页：整页空白看不出是「还没写」还是「出错了」
const EMPTY = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#FAF5EC;
color:#867A6C;font:16px/1.6 system-ui,"Microsoft YaHei",sans-serif}
</style><p>这一页还没有 HTML 内容</p>`;

const htmlOf = (slots) => String(slots?.html ?? "").trim();

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-html");
    const frame = el("iframe", "hx-frame");
    // 沙盒只开脚本权限、不给同源权限：页面里的 JS 碰不到宿主页面、接口和本地存储，
    // 写错也不会把大屏搞崩。代价是页面内不能用 localStorage / 父窗口 API。
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("title", "自定义 HTML 页面");
    const html = htmlOf(slots);
    frame.srcdoc = html || EMPTY;
    root.append(frame);
    const built = { root, els: { frame }, html };
    // 离场后清空文档：页面里的定时器 / 动画 / 音频立刻停掉，不在后台空转。
    // 延后一点再清，让旧根的淡出动画走完。
    built.destroy = () => {
      setTimeout(() => {
        try { frame.srcdoc = ""; } catch { /* 已移除 */ }
      }, 400);
    };
    return built;
  },

  // 必须自带 patch：通用路径会把槽位当纯文本写进 textContent，HTML 页不能走那条路。
  patch(slide, els) {
    const html = htmlOf(slide.slots);
    if (html === els.html) return; // 没变就别重载，避免每次广播都闪一下
    els.html = html;
    els.frame.srcdoc = html || EMPTY;
  },
};
