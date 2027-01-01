/**
 * * Recognition of a typed answer against a lexicon (cahier des charges §4.11, « Reconnaissance
 *   d'une réponse »). Pure functions, shared by the server and the tests.
 */

import type { Lexicon } from "../games/packModel.js";

/**
 * * 1. Normalisation: lower case, accents and ligatures removed, dashes / apostrophes /
 *   punctuation turned into spaces, spaces collapsed, leading article removed.
 *   « Les Pays-Bas » → « pays bas », « Côte-d'Ivoire » → « cote d ivoire ».
 */
export function normalizeAnswer(raw: string): string {
  let s = raw
    .toLowerCase()
    .replace(/œ/gu, "oe")
    .replace(/æ/gu, "ae")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
  s = s.replace(/^(?:l|le|la|les|the)\s+/u, "");
  return s;
}

/** * Classic edit distance, stopped early once it exceeds `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length] ?? max + 1;
}

/** * 3. Mistakes tolerated: 1 from 5 characters, 2 from 9 (choix incertain Jarvis, §4.11). */
export function toleratedMistakes(normalized: string): number {
  const n = normalized.replace(/ /gu, "").length;
  if (n >= 9) return 2;
  if (n >= 5) return 1;
  return 0;
}

export interface LexiconIndex {
  /** * Normalized form → entry ids (a form can be shared, e.g. two entries with the same variant). */
  forms: Map<string, Set<string>>;
  labels: Map<string, string>;
}

export function buildLexiconIndex(lexicon: Lexicon): LexiconIndex {
  const forms = new Map<string, Set<string>>();
  const labels = new Map<string, string>();
  for (const e of lexicon.entries) {
    labels.set(e.id, e.label);
    for (const form of [e.label, ...e.variants]) {
      const key = normalizeAnswer(form);
      if (key === "") continue;
      const set = forms.get(key) ?? new Set<string>();
      set.add(e.id);
      forms.set(key, set);
    }
  }
  return { forms, labels };
}

export type AnswerMatch =
  | { status: "valid"; entryId: string; label: string; corrected: boolean }
  | { status: "off_criteria"; entryId: string; label: string }
  | { status: "unknown"; normalized: string };

/**
 * * 2-6. Exact match, then (tolerance on) a unique correction, then « hors catégorie » if the
 *   entry exists but does not meet the round's criteria, else « inconnue » (host arbitration).
 */
export function matchAnswer(
  raw: string,
  index: LexiconIndex,
  validIds: ReadonlySet<string>,
  spellingTolerance: boolean,
): AnswerMatch {
  const normalized = normalizeAnswer(raw);
  if (normalized === "") return { status: "unknown", normalized };
  const resolve = (ids: Set<string>, corrected: boolean): AnswerMatch | null => {
    // * Several entries behind one form: prefer a valid one (« Géorgie » pays / État never mix,
    //   each lexicon is separate, but variants may overlap inside one lexicon).
    const valid = [...ids].filter((id) => validIds.has(id));
    const pick = valid.length === 1 ? valid[0] : valid.length === 0 && ids.size === 1 ? [...ids][0] : undefined;
    if (pick === undefined) return null;
    const label = index.labels.get(pick) ?? pick;
    return validIds.has(pick)
      ? { status: "valid", entryId: pick, label, corrected }
      : { status: "off_criteria", entryId: pick, label };
  };
  const exact = index.forms.get(normalized);
  if (exact) {
    const r = resolve(exact, false);
    if (r) return r;
  }
  if (spellingTolerance) {
    const max = toleratedMistakes(normalized);
    if (max > 0) {
      let bestDistance = max + 1;
      let bestIds = new Set<string>();
      for (const [form, ids] of index.forms) {
        const d = editDistance(normalized, form, max);
        if (d < bestDistance) {
          bestDistance = d;
          bestIds = new Set(ids);
        } else if (d === bestDistance && d <= max) {
          for (const id of ids) bestIds.add(id);
        }
      }
      // * Only a correction that points to a single entry is applied; a tie goes to arbitration.
      if (bestDistance <= max && bestIds.size === 1) {
        const r = resolve(bestIds, true);
        if (r) return r;
      }
    }
  }
  return { status: "unknown", normalized };
}
