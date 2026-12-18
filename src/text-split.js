/**
 * 面向 TTS 的分句工具。
 *
 * 与 service/main.js 里简单的正则分句不同，这里先把 URL / 邮箱 /
 * 小数 / 版本号换成「无标点占位符」，避免在切句或硬切时被拆坏，
 * 全部切完后再一次性还原。
 */

const MAIN_SPLIT = /(?<=[。！？!?；;\n])\s*/u;
const SUB_SPLIT = /(?<=[，,、])\s*/u;
const BOUNDARY_RE = /[\s，。！？!?；;、,.：:]/u;
const URL_RE = /\b(?:https?|ftp):\/\/(?:[^\s<>"'）)】\]，。！？；、：.]|\.(?![\u4e00-\u9fff]))+/giu;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/giu;
const VERSION_RE = /\bv?\d+(?:\.\d+){2,}\b/giu;
const DECIMAL_RE = /\b\d+\.\d+\b/gu;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ORPHAN_MIN = 8;
const DEFAULT_MAX = 800;

function normalizeMax(maxChars) {
  const value = Number(maxChars);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_MAX;
}

/** 生成与原串等长、只含字母数字的占位符，这样长度预算保持准确。 */
function makeToken(length, used) {
  let token;
  do {
    let out = '';
    for (let i = 0; i < length; i += 1) {
      out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    }
    token = out;
  } while (used.has(token));
  used.add(token);
  return token;
}

function protect(text) {
  const map = new Map();
  const used = new Set();
  const patterns = [URL_RE, EMAIL_RE, VERSION_RE, DECIMAL_RE];

  let guarded = text;
  for (const pattern of patterns) {
    guarded = guarded.replace(pattern, (match) => {
      // URL 末尾的句读不属于地址本身，留给主分句逻辑使用。
      const original = match.includes('://')
        ? match.replace(/[.,;:!?]+$/u, '')
        : match;
      if (!original) return match;
      const token = makeToken(original.length, used);
      map.set(token, original);
      return token;
    });
  }
  return { guarded, tokens: [...map.keys()], map };
}

function restore(text, map) {
  let out = text;
  for (const [token, original] of map) out = out.split(token).join(original);
  return out;
}

function tokenRanges(piece, tokens) {
  const ranges = [];
  for (const token of tokens) {
    let from = 0;
    let index;
    while ((index = piece.indexOf(token, from)) !== -1) {
      ranges.push({ start: index, end: index + token.length });
      from = index + token.length;
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

/** 从 limit 往回滑到最近的空白/标点边界，且不落进任何占位符内部。 */
function safeEnd(piece, limit, ranges) {
  const minCut = Math.max(1, Math.floor(limit * 0.6));
  const upper = Math.min(limit, piece.length);
  let cut = -1;

  for (let i = upper; i >= minCut; i -= 1) {
    if (BOUNDARY_RE.test(piece[i - 1])) {
      cut = i;
      break;
    }
  }
  if (cut < 0) {
    cut = upper < piece.length && BOUNDARY_RE.test(piece[upper]) ? upper : upper;
  }

  const inside = ranges.find((r) => cut > r.start && cut < r.end);
  if (inside) {
    cut = inside.start > 0 && inside.start >= minCut ? inside.start : inside.end;
  }
  if (cut <= 0) cut = upper;
  if (cut > piece.length) cut = piece.length;
  return cut;
}

function hardCut(piece, limit, tokens) {
  const out = [];
  let rest = piece;
  while (rest.length > limit) {
    const cut = safeEnd(rest, limit, tokenRanges(rest, tokens));
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * 把文本切成适合逐段合成的句子块。
 * @param {string} text 原始文本
 * @param {number} maxChars 单块最大字符数，默认 800
 * @returns {string[]}
 */
export function splitText(text, maxChars = DEFAULT_MAX, keepSentences = false) {
  const raw = text == null ? '' : String(text);
  if (!raw.trim()) return [];

  const limit = normalizeMax(maxChars);
  const { guarded, tokens, map } = protect(raw.replace(/\r\n?/gu, '\n'));
  if (!guarded.trim()) return [];

  const sentences = guarded.split(MAIN_SPLIT).filter((part) => part.length > 0);
  const pieces = [];
  for (const sentence of sentences) {
    if (sentence.length <= limit) {
      pieces.push(sentence);
      continue;
    }
    const subParts = sentence.split(SUB_SPLIT).filter((part) => part.length > 0);
    for (const subPart of subParts.length > 1 ? subParts : [sentence]) {
      if (subPart.length <= limit) pieces.push(subPart);
      else pieces.push(...hardCut(subPart, limit, tokens));
    }
  }

  const chunks = [];
  if (keepSentences) {
    // 渐进播放需要一句一块，便于预热与续播；不做短句合并。
    for (const piece of pieces) {
      const trimmed = piece.trim();
      if (trimmed) chunks.push(trimmed);
    }
    return chunks.map((chunk) => restore(chunk, map)).filter((chunk) => chunk.length > 0);
  }

  let current = '';
  for (const piece of pieces) {
    if (current && current.length + piece.length > limit) {
      chunks.push(current);
      current = '';
    }
    current += piece;
  }
  if (current) chunks.push(current);

  // 末尾孤儿块并回上一块（前提是合并后仍不超限）。
  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1];
    if (last.length < ORPHAN_MIN) {
      const prev = chunks.length - 2;
      if (chunks[prev].length + last.length <= limit) {
        chunks[prev] += last;
        chunks.pop();
      }
    }
  }

  return chunks.map((chunk) => restore(chunk, map)).filter((chunk) => chunk.length > 0);
}

export const __test = { splitText };
