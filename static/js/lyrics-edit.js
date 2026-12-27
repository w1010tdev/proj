// 歌词编辑模型：纯函数、无 DOM（工作台页面与探针共用）。
//
// 与 lyrics.js 的区别：那边是「给大屏渲染用」的解析（会丢原始行），
// 这边按「原始行」保留一切，只替换原文/翻译，写回后保证仍能被 lyrics.js 识别。
//
// 行模型：{ kind, raw, tags, time, text, trans, canEditText, canTrans, owner }
//   kind  meta   [ti:…] 之类整行标签（只读）
//         plain  没有任何时间标签的普通行（可改原文，不能加翻译）
//         lrc    [mm:ss.xx]文本（可改原文，翻译写成行内「（翻译：…）」）
//         yrc    [起点ms,时长ms]词(偏移,时长)… / QRC 词前绝对毫秒（原文与词时间绑定，
//                只读；翻译可内联「（翻译：…）」，也可写成紧随其后的 LRC 行）
//         yrcraw [起点ms,时长ms]文本 —— 没有逐词时间的怪行（只读）
//         trans  被判定为某条 yrc 行翻译的独立行（写回时由 owner 重新生成）
//
// TTML 上传后在翻译工作台载入时会被转成 YRC（逐词）/ LRC（逐行）行模型，
// 保留逐词时间与翻译，保存后按对应格式写回，不破坏对拍。

import { parseTtml } from "./lyrics.js";

const LRC_TAG = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const YRC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const YRC_WORD = /([^()]*)\((\d+),(\d+)(?:,\d+)?\)/g;
const QRC_TIME = /\((\d+),(\d+)(?:,\d+)?\)/g;
const TRANS = /[（(]\s*翻译\s*[:：]\s*([^）)]*)[）)]/; // 非贪婪，兼容旧文件
const TRANS_TAIL = /[（(]\s*翻译\s*[:：]\s*([\s\S]*)[）)]\s*$/; // 行尾的翻译：允许译文里带括号
const TRANS_OPEN = /[（(]\s*翻译\s*[:：]/; // 手打漏了右括号
const META_LINE = /^\[[A-Za-z_]+\s*:[^\]]*\]$/;
const JSON_LINE = /^\{.*\}$/;

const tagSeconds = (m) =>
  Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0);

// 秒 → [mm:ss.xx]（百分之一秒，避免进位成 60.00）
export function formatTag(seconds) {
  const cs = Math.max(0, Math.round((Number(seconds) || 0) * 100));
  const mm = Math.floor(cs / 6000);
  const rest = cs % 6000;
  return `[${String(mm).padStart(2, "0")}:${String(Math.floor(rest / 100)).padStart(2, "0")}.${String(rest % 100).padStart(2, "0")}]`;
}

function splitTrans(body) {
  const tail = body.match(TRANS_TAIL);
  if (tail) return { text: body.replace(TRANS_TAIL, "").trim(), trans: tail[1].trim() };
  const mid = body.match(TRANS);
  if (mid) return { text: body.replace(TRANS, "").trim(), trans: mid[1].trim() };
  const open = body.match(TRANS_OPEN);
  if (open) {
    return {
      text: body.slice(0, open.index).trim(),
      trans: body.slice(open.index + open[0].length).trim(),
    };
  }
  return { text: body.trim(), trans: "" };
}

function yrcWords(rest) {
  const words = [];
  // QRC：时间标记在词前，文本取两个标记之间
  if (/^\(\d+,\d+/.test(rest.trim())) {
    const marks = [];
    QRC_TIME.lastIndex = 0;
    let m;
    while ((m = QRC_TIME.exec(rest))) marks.push({ start: m.index, end: QRC_TIME.lastIndex });
    for (let i = 0; i < marks.length; i++) {
      const next = i + 1 < marks.length ? marks[i + 1].start : rest.length;
      const t = rest.slice(marks[i].end, next);
      if (t.trim()) words.push(t);
    }
    return words;
  }
  YRC_WORD.lastIndex = 0;
  let m;
  while ((m = YRC_WORD.exec(rest))) {
    if (m[1]) words.push(m[1]);
  }
  return words;
}

// YRC 文件里紧跟的 LRC 行：起点对得上（±120ms）且文本不同的，认作该逐词行的翻译
function attachOwners(rows) {
  rows.forEach((row, i) => {
    if (row.kind !== "yrc" || row.trans) return;
    const j = rows.findIndex((x, k) => k !== i && !x.owner
      && (x.kind === "lrc" || x.kind === "yrcraw")
      && x.time !== null && x.text && x.text !== row.text
      && Math.abs(x.time - row.time) <= 0.12);
    if (j < 0) return;
    rows[j].kind = "trans";
    rows[j].owner = i;
    rows[j].canEditText = false;
    rows[j].canTrans = false;
    row.trans = rows[j].text;
  });
}

// TTML → 可编辑行模型：逐词时间转 YRC，整行时间转 LRC，翻译用行尾内联括号
function parseEditableTtml(text) {
  const parsed = parseTtml(text);
  const rows = [];
  for (const line of parsed.lines) {
    if (line.t < 0) {
      rows.push({ kind: "plain", raw: line.text, tags: "", time: null, text: line.text,
                  trans: "", canEditText: true, canTrans: false, owner: null });
      continue;
    }
    const start = Math.round(line.t * 1000);
    const end = line.end != null ? Math.round(line.end * 1000) : start + 4000;
    const trans = line.trans || "";
    if (line.words && line.words.length) {
      const tags = `[${start},${Math.max(1, end - start)}]`;
      const body = line.words.map((w) => {
        const off = Math.max(0, Math.round(w.t0 * 1000) - start);
        const dur = Math.max(1, Math.round((Math.max(w.t1, w.t0) - w.t0) * 1000));
        const word = w.text.replace(/[()]/g, (c) => (c === "(" ? "（" : "）"));
        return `${word}(${off},${dur})`;
      }).join("");
      rows.push({ kind: "yrc", raw: tags + body + (trans ? `（翻译：${trans}）` : ""),
                  tags, body, time: start / 1000, text: line.text, trans,
                  inlineTrans: true, canEditText: false, canTrans: true, owner: null });
    } else {
      const tags = formatTag(line.t);
      rows.push({ kind: "lrc", raw: tags + line.text + (trans ? `（翻译：${trans}）` : ""),
                  tags, time: line.t, text: line.text, trans,
                  canEditText: true, canTrans: true, owner: null });
    }
  }
  return { kind: rows.some((r) => r.kind === "yrc") ? "yrc" : "lrc", rows };
}

export function parseEditable(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  if (/<tt\b|<ttml\b/i.test(src.slice(0, 4000))) return parseEditableTtml(src);
  const rows = [];
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue; // 空行不保留，写回时统一行距
    if (META_LINE.test(line) || JSON_LINE.test(line)) {
      rows.push({ kind: "meta", raw: line, tags: "", time: null, text: line, trans: "",
                  canEditText: false, canTrans: false, owner: null });
      continue;
    }
    const ym = line.match(YRC_LINE);
    if (ym) {
      const start = Number(ym[1]) / 1000;
      const { text: body, trans } = splitTrans(ym[3]);
      const words = yrcWords(body);
      if (words.length) {
        rows.push({ kind: "yrc", raw: line, tags: `[${ym[1]},${ym[2]}]`, body, time: start,
                    text: words.join(""), trans, inlineTrans: !!trans,
                    canEditText: false, canTrans: true, owner: null });
      } else if (body.trim()) {
        rows.push({ kind: "yrcraw", raw: line, tags: `[${ym[1]},${ym[2]}]`, body, time: start,
                    text: body.trim(), trans: "", canEditText: false, canTrans: false, owner: null });
      }
      continue;
    }
    LRC_TAG.lastIndex = 0;
    const tags = [...line.matchAll(LRC_TAG)];
    if (tags.length) {
      const { text: body, trans } = splitTrans(line.replace(LRC_TAG, ""));
      rows.push({
        kind: "lrc",
        raw: line,
        tags: tags.map((m) => m[0]).join(""),
        time: tagSeconds(tags[0]),
        text: body,
        trans,
        canEditText: true,
        canTrans: true,
        owner: null,
      });
      continue;
    }
    rows.push({ kind: "plain", raw: line, tags: "", time: null, text: line, trans: "",
                canEditText: true, canTrans: false, owner: null });
  }
  attachOwners(rows);
  const kind = rows.some((r) => r.kind === "yrc")
    ? "yrc"
    : rows.some((r) => r.kind === "lrc" || r.kind === "yrcraw" || r.kind === "trans")
      ? "lrc"
      : "plain";
  return { kind, rows };
}

// 译文里换行会破坏行结构；LRC 行内翻译靠行尾括号收口，行尾空白也要去掉
const cleanTrans = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").trim();

export function serializeEditable(rows) {
  const out = [];
  for (const row of rows) {
    if (row.kind === "trans") continue; // 由 owner 重新生成，不原样写回
    if (row.kind === "meta" || row.kind === "yrcraw") {
      out.push(row.raw);
      continue;
    }
    if (row.kind === "yrc") {
      const trans = cleanTrans(row.trans);
      if (row.inlineTrans) {
        // 原文件是行尾内联翻译：继续内联写回，保持原格式与时间轴
        out.push(row.tags + row.body + (trans ? `（翻译：${trans}）` : ""));
      } else {
        out.push(row.raw);
        // 逐词行的翻译写成紧随其后的 LRC 行：lyrics.js 会按起点把它挂回这一行
        if (trans) out.push(formatTag(row.time) + trans);
      }
      continue;
    }
    if (row.kind === "plain") {
      out.push(String(row.text ?? "").trim());
      continue;
    }
    if (row.kind === "lrc") {
      const trans = cleanTrans(row.trans);
      out.push(row.tags + String(row.text ?? "").trim() + (trans ? `（翻译：${trans}）` : ""));
    }
  }
  return out.length ? out.join("\n") + "\n" : "";
}

// 统计：可填翻译的行数 / 已填数
export function transStats(rows) {
  const fillable = rows.filter((r) => r.canTrans);
  return {
    total: fillable.length,
    filled: fillable.filter((r) => cleanTrans(r.trans)).length,
  };
}
