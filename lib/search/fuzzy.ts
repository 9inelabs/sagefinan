// Typo-tolerant product matching, run in the browser on every keystroke
// (see lib/search/useInstantSearch.ts). Pure and dependency-free, so it can
// also be imported on the server.
//
// Ranking, best first:
//   exact name / code  >  name or code starts with the query  >  a word
//   starts with it  >  name contains it  >  every query word matches some
//   name word, allowing small typos ("Garru" → "Garri") and abbreviations
//   ("smirnof dbl" → "Smirnoff Double Black").
// A query word may be off by 1 edit (4–5 letters) or 2 edits (6+ letters);
// 1–3 letter words must match exactly (as a prefix), or "ice" would match
// half the catalogue.

export type Prepared<T> = { item: T; name: string; words: string[]; code: string };

export function normalize(s: string) {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function prepare<T>(items: T[], getName: (t: T) => string, getCode?: (t: T) => string | null | undefined): Prepared<T>[] {
  return items.map((item) => {
    const name = normalize(getName(item));
    return { item, name, words: name.split(" ").filter(Boolean), code: normalize(getCode?.(item) ?? "") };
  });
}

// Optimal-string-alignment distance (Damerau–Levenshtein with adjacent
// swaps), abandoned early once it exceeds `max`.
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  if (a === b) return 0;
  const n = b.length;
  let prev2: number[] = [];
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[n];
}

function allowedEdits(len: number) {
  return len <= 3 ? 0 : len <= 5 ? 1 : 2;
}

// "dbl" → "double": same first letter, the rest in order.
function isAbbreviation(token: string, word: string) {
  if (token.length < 2 || token.length >= word.length || token[0] !== word[0]) return false;
  let i = 1;
  for (let j = 1; j < word.length && i < token.length; j++) if (word[j] === token[i]) i++;
  return i === token.length;
}

// How well one query word matches one name word: 3 prefix, 2 contains,
// 1 typo match or abbreviation (with an edit count), 0 no match.
function wordMatch(token: string, word: string): { score: number; edits: number } {
  if (word.startsWith(token)) return { score: 3, edits: 0 };
  if (token.length >= 3 && word.includes(token)) return { score: 2, edits: 0 };
  const max = allowedEdits(token.length);
  if (max === 0) return isAbbreviation(token, word) ? { score: 1, edits: 1 } : { score: 0, edits: 0 };
  // Compare against the whole word and against its prefix of the same
  // length, so a typo in a half-typed word still matches ("smirnf" →
  // "smirnoff").
  const d = Math.min(editDistance(token, word, max), word.length > token.length ? editDistance(token, word.slice(0, token.length), max) : max + 1);
  if (d <= max) return { score: 1, edits: d };
  return isAbbreviation(token, word) ? { score: 1, edits: 1 } : { score: 0, edits: 0 };
}

export function scorePrepared(p: { name: string; words: string[]; code: string }, q: string, tokens: string[]): number {
  if (!q) return 0;
  if (p.code && p.code === q) return 1000;
  if (p.name === q) return 990;
  if (p.code && p.code.startsWith(q)) return 900;
  if (p.name.startsWith(q)) return 880 - Math.min(p.name.length - q.length, 60);
  if (p.words.some((w) => w.startsWith(q))) return 800;
  if (p.name.includes(q)) return 700;
  // Same letters with the spaces dropped ("icecream" ↔ "ice cream").
  const compactQ = q.replace(/ /g, "");
  if (compactQ.length >= 3 && p.name.replace(/ /g, "").includes(compactQ)) return 650;

  let total = 0;
  let edits = 0;
  for (const t of tokens) {
    let best = { score: 0, edits: 0 };
    for (const w of p.words) {
      const m = wordMatch(t, w);
      if (m.score > best.score || (m.score === best.score && m.score > 0 && m.edits < best.edits)) best = m;
      if (best.score === 3) break;
    }
    if (best.score === 0) {
      // A single-word query may also be a typo of the whole name squashed
      // together ("smirnofdoubleblack").
      if (tokens.length === 1) {
        const max = allowedEdits(t.length);
        const whole = p.name.replace(/ /g, "");
        const d = editDistance(t, whole.slice(0, Math.max(t.length, 1)), max);
        if (max > 0 && d <= max) return 300 - d * 20;
      }
      return 0;
    }
    total += best.score;
    edits += best.edits;
  }
  return 400 + total * 20 - edits * 15;
}

// Best matches first; ties go to the shorter, then alphabetically earlier,
// name. Returns at most `limit` items. `bonus` nudges otherwise-equal
// matches (e.g. +5 for products the department actually stocks) without
// overriding a clearly better match.
export function fuzzySearch<T>(prepared: Prepared<T>[], query: string, limit = 20, bonus?: (t: T) => number): T[] {
  const q = normalize(query);
  if (!q) return [];
  const tokens = q.split(" ").filter(Boolean);
  const hits: { p: Prepared<T>; s: number }[] = [];
  for (const p of prepared) {
    const s = scorePrepared(p, q, tokens);
    if (s > 0) hits.push({ p, s: s + (bonus?.(p.item) ?? 0) });
  }
  hits.sort((a, b) => b.s - a.s || a.p.name.length - b.p.name.length || a.p.name.localeCompare(b.p.name));
  return hits.slice(0, limit).map((h) => h.p.item);
}
