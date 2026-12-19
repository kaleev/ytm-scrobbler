// Finding artist names in a library that are probably the same artist:
//   same     — equal after lowercasing, ё→е, removing accents, punctuation and spaces
//              ("1.5кг Отличного Пюре" / "1,5 кг отличного пюре")
//   translit — equal after Cyrillic→Latin transliteration and spelling simplification
//              ("Мумий Тролль" / "Mumiy Troll")
//   similar  — a few letters apart after that, or the same consonants ("Сплин" / "Splean");
//              needs a human look
//   collab   — "A feat. B", "A & B", "A x B"… where a part is also an artist on its own
// Pure functions, no DOM.

const CYR = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l",
  м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh",
  щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya", і: "i", ї: "i", є: "e", ґ: "g", ў: "u",
};

/** Lowercase, ё→е, no accents, letters and digits only (any script). */
export function basicKey(name) {
  return (name || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC")
    .replace(/^the\s+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function transliterate(s) {
  return [...s].map((ch) => CYR[ch] ?? ch).join("");
}

/** Latin "sound skeleton": transliterated and with common spelling variants folded. */
export function translitKey(name) {
  let s = transliterate(basicKey(name));
  if (/[^a-z0-9]/.test(s)) return s; // other scripts: leave as is
  s = s
    .replace(/sch|shch/g, "sh")
    .replace(/tch/g, "ch")
    .replace(/ck/g, "k")
    .replace(/ph/g, "f")
    .replace(/kh/g, "h")
    .replace(/x/g, "ks")
    .replace(/q/g, "k")
    .replace(/w/g, "v")
    .replace(/[yj]/g, "i")
    .replace(/(.)\1+/g, "$1");
  return s;
}

/** Consonants only ("splin"/"splean" -> "spln"); null when too short to mean anything. */
export function consonantKey(name) {
  const tr = translitKey(name);
  if (/[^a-z0-9]/.test(tr)) return null;
  const c = tr.replace(/[aeiou]/g, "").replace(/(.)\1+/g, "$1");
  return c.replace(/[0-9]/g, "").length >= 4 ? c : null;
}

const isCyrillic = (s) => /[Ѐ-ӿ]/.test(s);

/** Damerau-free Levenshtein distance, giving up (returning max + 1) beyond `max`. */
export function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** How many edits still count as "similar": none for short names, more for long ones. */
export function allowedEdits(len) {
  if (len < 5) return 0;
  if (len < 9) return 1;
  if (len < 15) return 2;
  return 3;
}

const COLLAB_SPLIT = /\s+(?:feat\.?|ft\.?|featuring|vs\.?|x|×|with|и|and|&|\+|\/)\s+|\s*[,;&]\s*|\s+\/\s*/i;

/** "A feat. B & C" -> ["A", "B", "C"] (only when there's more than one part). */
export function splitCollab(name) {
  const parts = (name || "").split(COLLAB_SPLIT).map((p) => p.trim()).filter(Boolean);
  return parts.length > 1 ? parts : null;
}

/**
 * @param artists [{name, count}]
 * @returns {groups: [{kind, names: [{name, count}], total, target}], collabs: [{name, count, parts: [{part, artist?}]}]}
 *   groups are sorted by total scrobbles; `target` is the most scrobbled spelling.
 */
export function findDuplicates(artists) {
  const list = artists.filter((a) => a.name).map((a, i) => ({
    ...a, i, basic: basicKey(a.name), tr: translitKey(a.name), cons: consonantKey(a.name), cyr: isCyrillic(a.name),
  })).filter((a) => a.basic);

  // union-find with the strongest reason per group
  const parent = list.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const RANK = { same: 3, translit: 2, similar: 1 };
  const kindOf = new Map();
  const link = (a, b, kind) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return; // already together for a stronger reason
    const k = [kindOf.get(ra), kindOf.get(rb), kind].filter(Boolean).sort((x, y) => RANK[x] - RANK[y])[0];
    parent[rb] = ra;
    kindOf.set(find(a), k); // weakest reason wins: a group is only as sure as its weakest link
  };

  const byKey = (key, kind) => {
    const m = new Map();
    for (const a of list) {
      const k = a[key];
      if (k == null) continue;
      if (m.has(k)) link(m.get(k), a.i, kind);
      else m.set(k, a.i);
    }
  };
  byKey("basic", "same");
  byKey("tr", "translit");
  byKey("cons", "similar");

  // similar: compare translit keys of different groups, pruned by length
  const sorted = [...list].sort((x, y) => x.tr.length - y.tr.length);
  for (let x = 0; x < sorted.length; x++) {
    const a = sorted[x];
    const maxA = allowedEdits(a.tr.length);
    if (!maxA) continue;
    for (let y = x + 1; y < sorted.length; y++) {
      const b = sorted[y];
      if (b.tr.length - a.tr.length > maxA) break;
      if (find(a.i) === find(b.i)) continue;
      const max = Math.min(maxA, allowedEdits(b.tr.length));
      if (max && a.tr[0] === b.tr[0] && distance(a.tr, b.tr, max) <= max) link(a.i, b.i, "similar");
    }
  }

  const clusters = new Map();
  for (const a of list) {
    const r = find(a.i);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(a);
  }
  const groups = [...clusters.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([r, members]) => {
      const names = members.map(({ name, count }) => ({ name, count: count || 0 })).sort((p, q) => q.count - p.count);
      // "translit" only if scripts actually differ; otherwise it was spelling folding
      let kind = kindOf.get(r);
      if (kind === "translit" && !(members.some((m) => m.cyr) && members.some((m) => !m.cyr))) kind = "similar";
      return { kind, names, total: names.reduce((s, n) => s + n.count, 0), target: names[0].name };
    })
    .sort((p, q) => RANK[q.kind] - RANK[p.kind] || q.total - p.total);

  // collaborations whose parts are artists of their own
  const byBasic = new Map();
  const byTr = new Map();
  for (const a of list) {
    if (!byBasic.has(a.basic)) byBasic.set(a.basic, a);
    if (!byTr.has(a.tr)) byTr.set(a.tr, a);
  }
  const collabs = [];
  for (const a of list) {
    const parts = splitCollab(a.name);
    if (!parts) continue;
    const matched = parts.map((part) => {
      const hit = byBasic.get(basicKey(part)) || byTr.get(translitKey(part));
      return { part, artist: hit && hit.i !== a.i ? { name: hit.name, count: hit.count || 0 } : null };
    });
    if (matched.some((m) => m.artist)) collabs.push({ name: a.name, count: a.count || 0, parts: matched });
  }
  collabs.sort((p, q) => q.count - p.count);

  return { groups, collabs };
}
