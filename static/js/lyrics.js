// 歌词解析：纯函数、无 DOM 依赖（大屏与探针脚本共用）。
//
// 支持三种形态，解析后统一成「行模型」：
//   plain  纯文本：整份文件没有任何时间标签
//   lrc    [mm:ss.xx]文本，可带「（翻译：xxx）」
//   yrc    逐词时间（网易云 YRC）：[行起点ms,行时长ms]词(偏移ms,时长ms)词(偏移ms,时长ms)…
//          也兼容 QRC：词前带绝对毫秒 (起点ms,时长ms,标记)词…，以及行尾内联「（翻译：…）」。
//
// 行模型：{ t, end?, text, trans, words? }
//   t      行起点（秒）
//   end    行终点（秒，仅 yrc 有）
//   text   整行文本（yrc 由各词拼成）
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

export function parseLyrics(text) {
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
export const isTimed = (kind) => kind === "lrc" || kind === "yrc";
