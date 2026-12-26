// 模板注册表：新增模板只需新增模块并在这里登记。
// 字段定义仍由 store.py 的 DEFAULT_TEMPLATES 提供，管理台无需写模板专属逻辑。
import welcome from "./welcome.js";
import speech from "./speech.js";
import quote from "./quote.js";
import card from "./card.js";
import program from "./program.js";
import clock from "./clock.js";
import lottery from "./lottery.js";
import html from "./html.js";

export const renderers = {
  welcome,
  speech,
  quote,
  card,
  program,
  clock,
  lottery,
  html,
};

// 管理台只读取模板 id 对应的轻量缩略图类型，不执行 build()，也不会启动定时器。
export const thumbnailKinds = {
  welcome: "title",
  speech: "title-body",
  quote: "quote",
  card: "card",
  program: "program",
  clock: "clock",
  lottery: "lottery",
  html: "html",
};
