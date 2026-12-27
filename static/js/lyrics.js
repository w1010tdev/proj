// 歌词解析：纯函数、无 DOM 依赖（大屏与探针脚本共用）。
//
// 支持四种形态，解析后统一成「行模型」：
//   plain  纯文本：整份文件没有任何时间标签
//   lrc    [mm:ss.xx]文本，可带「（翻译：xxx）」
//   yrc    逐词时间（网易云 YRC）：[行起点ms,行时长ms]词(偏移ms,时长ms)词(偏移ms,时长ms)…
//          也兼容 QRC：词前带绝对毫秒 (起点ms,时长ms,标记)词…，以及行尾内联「（翻译：…）」。
//   ttml   TTML/XML（Apple Music / AMLL）：<p begin end> 行，<span begin end> 逐词，
//          用 ttm:role="x-translation" / "x-bg" / "x-roman" 区分翻译、和声、音译。
//
// 行模型：{ t, end?, text, trans, words?, bg?, roman? }
//   t      行起点（秒）
//   end    行终点（秒，仅 yrc / ttml 有）
//   text   整行文本（yrc / ttml 由各词拼成）
//   trans  翻译行
//   words  逐词时间：[{ text, t0, t1 }]，t0/t1 为绝对秒

const LRC_TAG = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const YRC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const YRC_WORD = /([^()]*)\((\d+),(\d+)(?:,\d+)?\)/g;
const QRC_TIME = /\((\d+),(\d+)(?:,\d+)?\)/g;
const TRANS = /[（(]\s*翻译\s*[:：]\s*([^）)]*)[）)]/; // 非贪婪，兼容旧文件
const TRANS_TAIL = /[（(]\s*翻译\s*[:：]\s*([\s\S]*)[）)]\s*$/; // 行尾的翻译：允许译文里带括号
const META_LINE = /^\[[A-Za-z_]+\s*:[^\]]*\]$/; // [ti:…] [ar:…] [offset:0] 之类整行标签
const JSON_LINE = /^\{.*\}$/; // 部分 YRC 开头带一行 JSON 元信息

const lrcSeconds = (m) =>
  Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0);

// QQ 音乐 QRC：时间标记在词前面，(起点ms,时长ms,标记)词(起点ms,时长ms,标记)词…
// 第二个数字既可能是时长（<= 起点），也可能是绝对终点（> 起点）。
// 网易云导出的「逐词 LRC」常见这种形态，行尾还带内联「（翻译：…）」。
function parseQrcWords(rest) {
  const marks = [];
  QRC_TIME.lastIndex = 0;
  let m;
  while ((m = QRC_TIME.exec(rest))) {
    marks.push({ start: m.index, end: QRC_TIME.lastIndex, a: Number(m[1]), b: Number(m[2]) });
  }
  if (!marks.length) return null;
  const words = [];
  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i];
    const nextStart = i + 1 < marks.length ? marks[i + 1].start : rest.length;
    // 保留词尾空格，拼回整行才不会把 "We don't" 粘成 "Wedon't"
    const text = i + 1 < marks.length
      ? rest.slice(cur.end, nextStart)
      : rest.slice(cur.end, nextStart).trim();
    if (!text) continue;
    const t0 = cur.a / 1000;
    const t1 = (cur.b > cur.a ? cur.b : cur.a + cur.b) / 1000;
    words.push({ text, t0, t1: Math.max(t0, t1) });
  }
  return words.length ? words : null;
}

// 解析一行的逐词时间。lineStart/lineDur 单位毫秒（来自 [起点,时长]）。
function parseWords(rest, lineStart, lineDur) {
  if (/^\(\d+,\d+/.test(rest.trim())) return parseQrcWords(rest);
  const raw = [];
  YRC_WORD.lastIndex = 0;
  let m;
  while ((m = YRC_WORD.exec(rest))) {
    if (!m[1]) continue; // 空词（只有时间没有字）直接跳过
    raw.push({ text: m[1], a: Number(m[2]), b: Number(m[3]) });
  }
  if (!raw.length) return null;
  const leftover = rest.replace(YRC_WORD, "").trim();
  if (leftover) raw[raw.length - 1].text += leftover; // 括号外的残留文本（罕见）并入末词

  const minStart = Math.min(...raw.map((w) => w.a));
  const maxEnd = Math.max(...raw.map((w) => w.a + w.b));
  // 词时间都落在行时长内 → YRC 的相对偏移；超出且都不早于行起点 → QRC 的绝对毫秒
  const absolute = maxEnd > lineDur + 50 && minStart >= lineStart;
  return raw.map((w) => {
    if (absolute) {
      const t0 = w.a / 1000;
      const t1 = w.b > w.a ? w.b / 1000 : (w.a + w.b) / 1000;
      return { text: w.text, t0, t1: Math.max(t0, t1) };
    }
    const t0 = lineStart / 1000 + w.a / 1000;
    return { text: w.text, t0, t1: t0 + Math.max(0, w.b) / 1000 };
  });
}

// YRC 文件里常附带 LRC 形式的翻译行：起点对得上（±120ms）且文本不同的，并入逐词行的 trans。
function attachTranslations(rows) {
  const used = new Set();
  for (const row of rows) {
    if (!row.words || row.trans) continue;
    const match = rows.find((x) => x !== row && !x.words && !used.has(x)
      && x.t >= 0 && x.text && x.text !== row.text
      && Math.abs(x.t - row.t) <= 0.12);
    if (!match) continue;
    used.add(match);
    row.trans = match.text;
  }
  return used.size ? rows.filter((x) => !used.has(x)) : rows;
}

// 歌词文件常见 UTF-8 / GBK 两种编码：先按 UTF-8 严格解，失败再退 GBK，避免中文歌词变乱码。
// 传入 ArrayBuffer（fetch().arrayBuffer()），返回字符串。
export function decodeLyricText(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buffer);
    } catch {
      return new TextDecoder().decode(buffer);
    }
  }
}

// ---------- TTML（XML）解析 ----------
const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const TTML_ATTR = /([A-Za-z_:][\w:.-]*)\s*=\s*(["'])([\s\S]*?)\2/g;
const TTML_TOKEN = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>|([^<]+)/g;

function unescapeXml(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return XML_ENTITIES[e] ?? m;
  });
}

function ttmlAttrs(raw) {
  const out = {};
  TTML_ATTR.lastIndex = 0;
  let m;
  while ((m = TTML_ATTR.exec(raw))) out[m[1].toLowerCase()] = unescapeXml(m[3]);
  return out;
}

// TTML 时间：hh:mm:ss.fff / mm:ss.ff / 12.34s / 1234ms / 纯数字毫秒；hh:mm:ss:ff 按 30fps
function ttmlTime(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  const frames = s.match(/^(\d+):(\d{2}):(\d{2}):(\d{1,3})$/);
  if (frames) return Number(frames[1]) * 3600 + Number(frames[2]) * 60
    + Number(frames[3]) + Number(frames[4]) / 30;
  const clock = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d+))?$/);
  if (clock) {
    const h = clock[1] ? Number(clock[1]) : 0;
    const m = Number(clock[2]);
    const sec = Number(clock[3]);
    const frac = clock[4] ? Number(clock[4].padEnd(3, "0").slice(0, 3)) / 1000 : 0;
    return h * 3600 + m * 60 + sec + frac;
  }
  if (/^-?[\d.]+s$/i.test(s)) return parseFloat(s);
  if (/^-?[\d.]+ms$/i.test(s)) return parseFloat(s) / 1000;
  if (/^-?[\d.]+f$/i.test(s)) return parseFloat(s) / 30;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s) / 1000; // TTML 裸数字单位为毫秒
  return null;
}

// 把 TTML 的 <p> / <span> 转成行模型；不依赖 DOMParser。
export function parseTtml(text) {
  const clean = String(text ?? "")
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const paragraphs = [];
  const stack = [];
  let cur = null, seg = null, span = null, spanDepth = 0;

  const inheritedRole = () => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].attrs["ttm:role"]) return stack[i].attrs["ttm:role"];
    }
    return "";
  };
  const flushSpan = () => {
    if (!span) return;
    const t = span.text.trim();
    if (t) seg.pieces.push({ text: t, attrs: span.attrs });
    span = null;
  };
  const flushSeg = () => {
    flushSpan();
    if (cur && seg && seg.pieces.length) cur.segments.push(seg);
    seg = null;
  };

  TTML_TOKEN.lastIndex = 0;
  let m;
  while ((m = TTML_TOKEN.exec(clean))) {
    if (m[5] !== undefined) {
      const t = unescapeXml(m[5]);
      if (span) span.text += t;
      else if (seg) seg.pieces.push({ text: t, attrs: {} });
      continue;
    }
    const closing = !!m[1], name = m[2].toLowerCase(), rawAttrs = m[3], selfClose = !!m[4];
    const attrs = ttmlAttrs(rawAttrs);
    if (closing) {
      if (name === "span" && spanDepth > 0 && --spanDepth === 0) flushSpan();
      if (name === "p" && cur) {
        flushSeg();
        paragraphs.push(cur);
        cur = null;
      }
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === name) { stack.length = i; break; }
      }
      continue;
    }
    if (name === "p") {
      flushSeg();
      cur = { attrs, segments: [], role: inheritedRole() };
      seg = { pieces: [] };
    } else if (name === "br" && cur) {
      flushSeg();
      seg = { pieces: [] };
    } else if (name === "span" && cur) {
      if (spanDepth === 0) {
        flushSpan();
        span = { attrs, text: "" };
      }
      spanDepth++;
    }
    if (!selfClose && !closing) stack.push({ name, attrs });
  }
  if (cur) { flushSeg(); paragraphs.push(cur); }

  const rows = [];
  for (const p of paragraphs) {
    let start = ttmlTime(p.attrs.begin);
    let end = ttmlTime(p.attrs.end);
    const dur = ttmlTime(p.attrs.dur);
    if (start != null && end == null && dur != null) end = start + dur;
    if (start == null) {
      for (const s of p.segments) {
        for (const piece of s.pieces) {
          const t = ttmlTime(piece.attrs.begin);
          if (t != null) { start = t; break; }
        }
        if (start != null) break;
      }
    }
    const role = (p.attrs["ttm:role"] || p.role || "").toLowerCase();
    for (const s of p.segments) {
      const text = s.pieces.map((x) => x.text).join("").trim();
      if (!text) continue;
      const words = [];
      for (const piece of s.pieces) {
        const ws = ttmlTime(piece.attrs.begin);
        if (ws == null) continue;
        const t0 = Math.max(0, ws);
        const we = ttmlTime(piece.attrs.end);
        const wdur = ttmlTime(piece.attrs.dur);
        const t1 = we != null ? Math.max(t0, we) : (wdur != null ? t0 + wdur : t0 + 0.3);
        words.push({ text: piece.text.trim(), t0, t1 });
      }
      rows.push({
        t: start ?? -1,
        ...(end != null ? { end } : {}),
        text,
        trans: "",
        ...(words.length ? { words } : {}),
        role,
      });
    }
  }

  // 翻译 / 和声 / 音译按起点归并到主行，避免大屏出现重复行
  const main = rows.filter((r) => !["x-translation", "translation", "x-bg", "background", "x-roman", "roman"].includes(r.role));
  const extras = rows.filter((r) => !main.includes(r));
  for (const extra of extras) {
    let best = null, bestGap = Infinity;
    for (const line of main) {
      if (line.t < 0 || extra.t < 0) continue;
      const gap = Math.abs(line.t - extra.t);
      if (gap <= 1.0 && gap < bestGap) { best = line; bestGap = gap; }
    }
    if (!best) continue;
    if (extra.role.includes("translation")) best.trans = extra.text;
    else if (extra.role.includes("roman")) best.roman = extra.text;
    else best.bg = extra.text;
  }
  main.sort((a, b) => a.t - b.t);
  if (!main.some((r) => r.t >= 0)) return { kind: "plain", lines: main.map((r) => r.text) };
  return { kind: "ttml", lines: main };
}

export function parseLyrics(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  if (/<tt\b|<ttml\b/i.test(src.slice(0, 4000))) return parseTtml(src);
  const rows = [];
  let timed = false;
  let wordTimed = false;

  for (const raw of String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || META_LINE.test(line) || JSON_LINE.test(line)) continue;

    const ym = line.match(YRC_LINE);
    if (ym) {
      const start = Number(ym[1]);
      const dur = Number(ym[2]);
      // 逐词行同样支持行尾内联「（翻译：…）」：先抽出来，别让它混进最后一个词里
      const tail = ym[3].match(TRANS_TAIL);
      const tm = tail || ym[3].match(TRANS);
      const trans = tm ? tm[1].trim() : "";
      const body = tm ? ym[3].replace(tail ? TRANS_TAIL : TRANS, "") : ym[3];
      const words = parseWords(body, start, dur);
      if (words) {
        timed = true;
        wordTimed = true;
        rows.push({
          t: start / 1000,
          end: (start + dur) / 1000,
          text: words.map((w) => w.text).join(""),
          trans,
          words,
        });
      } else if (body.trim()) {
        // [起点,时长] 却没有词时间：当作普通带时间的整行（多半是翻译）
        timed = true;
        rows.push({ t: start / 1000, text: body.trim(), trans });
      }
      continue;
    }

    LRC_TAG.lastIndex = 0;
    const tags = [...line.matchAll(LRC_TAG)];
    if (tags.length) {
      timed = true;
      // 先按「行尾的翻译」取（译文里可以带括号），退回非贪婪写法兼容旧文件
      const tail = line.match(TRANS_TAIL);
      const tm = tail || line.match(TRANS);
      const content = line
        .replace(tail ? TRANS_TAIL : TRANS, "")
        .replace(LRC_TAG, "")
        .trim();
      const trans = tm ? tm[1].trim() : "";
      for (const m of tags) rows.push({ t: lrcSeconds(m), text: content, trans });
      continue;
    }

    rows.push({ t: -1, text: line, trans: "" });
  }

  if (!timed) return { kind: "plain", lines: rows.map((r) => r.text) };
  rows.sort((a, b) => a.t - b.t);
  const lines = wordTimed ? attachTranslations(rows) : rows;
  return { kind: wordTimed ? "yrc" : "lrc", lines };
}

// 当前行的扫色进度（0..1）。
// 有逐词时间：按每个词的真实起止推进，词与词之间的空档停在上一词末尾（不再匀速硬推）。
// 只有行时间：按整句时长线性推进（末句用 4s 兜底）。
// 进度按「字符数占比」计，与 DOM 上各片段的 --seg-from/--seg-to 同一把尺子。
export function sweepProgress(line, nextT, now) {
  if (!line) return 0;
  const words = line.words;
  if (words && words.length) {
    const total = words.reduce((n, w) => n + w.text.length, 0) || 1;
    let acc = 0;
    let p = 0;
    for (const w of words) {
      const from = acc / total;
      acc += w.text.length;
      const to = acc / total;
      if (now <= w.t0) break; // 还没唱到这个词：停在上一个词的末尾
      const span = w.t1 - w.t0;
      const k = span > 0 ? Math.min(1, (now - w.t0) / span) : 1;
      p = from + (to - from) * k;
    }
    return Math.min(1, Math.max(0, p));
  }
  const t0 = line.t;
  const t1 = line.end ?? (nextT ?? t0 + 4);
  const span = Math.max(0.25, t1 - t0);
  return Math.min(1, Math.max(0, (now - t0) / span));
}

// 是否有时间轴（决定大屏走「轨道滚动」还是「纯文本列表」）
export const isTimed = (kind) => kind === "lrc" || kind === "yrc" || kind === "ttml";
