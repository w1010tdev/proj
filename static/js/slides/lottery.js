import { el } from "./shared.js";

const cleanNames = (values) => {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const names = [];
  for (const value of values) {
    const name = String(value ?? "").trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
};

function renderPool(els, slots) {
  const participants = cleanNames(slots.participants);
  const participantSet = new Set(participants);
  const drawn = new Set(cleanNames(slots.drawn).filter((name) => participantSet.has(name)));
  const winner = String(slots.winner ?? "").trim();
  els.pool.textContent = "";
  for (const name of participants.slice(0, 24)) {
    const chip = el("span", "lt-chip", name);
    chip.classList.toggle("is-drawn", drawn.has(name));
    chip.classList.toggle("is-current", name === winner);
    els.pool.append(chip);
  }
  if (participants.length > 24) {
    els.pool.append(el("span", "lt-chip more", `另有 ${participants.length - 24} 人`));
  }
  const remaining = participants.filter((name) => !drawn.has(name)).length;
  els.hint.textContent = participants.length
    ? `${participants.length} 人参与 · 已抽 ${drawn.size} 人 · 剩余 ${remaining} 人`
    : "请在右侧填写参与名单";
  els.pool.classList.toggle("hidden", !participants.length);
}

function applySlots(slots, els, animateWinner = false) {
  const title = String(slots.title ?? "");
  const subtitle = String(slots.subtitle ?? "");
  const winner = String(slots.winner ?? "").trim();
  const previousWinner = els.winner.dataset.winner || "";
  els.title.textContent = title;
  els.subtitle.textContent = subtitle;
  els.winner.textContent = winner || "等待抽取";
  els.winner.dataset.winner = winner;
  els.result.classList.toggle("waiting", !winner);
  els.result.classList.toggle("revealed", !!winner);
  renderPool(els, slots);
  if (animateWinner && winner && winner !== previousWinner) {
    els.winner.classList.remove("just-won");
    void els.winner.offsetWidth;
    els.winner.classList.add("just-won");
  }
}

export default {
  build(slots) {
    const root = el("div", "tmpl tmpl-lottery");
    const shell = el("div", "lt-shell");
    const head = el("div", "lt-head");
    const kicker = el("div", "lt-kicker", "LUCKY DRAW");
    const title = el("div", "lt-title");
    const subtitle = el("div", "lt-subtitle");
    head.append(title, subtitle);

    const result = el("div", "lt-result waiting");
    const label = el("div", "lt-label", "本次抽中");
    const winner = el("div", "lt-winner");
    const hint = el("div", "lt-hint");
    result.append(label, winner, hint);

    const pool = el("div", "lt-pool");
    shell.append(kicker, head, result, pool);
    root.append(shell);
    const els = { title, subtitle, winner, hint, pool, result };
    applySlots(slots || {}, els, false);
    return { root, els };
  },

  patch(slide, els) {
    applySlots(slide.slots || {}, els, true);
  },
};
