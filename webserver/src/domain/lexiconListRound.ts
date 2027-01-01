/**
 * * « Le plus de mots » (`lexicon_list`, cahier des charges §4.11): state and rules of one manche.
 *   Pure functions over a plain state object; the store owns the state and the timers.
 */

import type { AnswerMatch, LexiconIndex } from "./lexiconMatch.js";
import { matchAnswer } from "./lexiconMatch.js";

export const LEXICON_WORD_MAX_LENGTH = 60;
/** * Rate limit (§4.11, choix incertain Jarvis): 10 sends per 5 seconds and per player. */
export const LEXICON_RATE_LIMIT = { count: 10, windowMs: 5_000 };
/** * Words arriving just after the buzzer (network latency) still count. */
export const LEXICON_GRACE_MS = 1_500;

export type LexiconWordStatus = "valid" | "off_criteria" | "unknown" | "duplicate";

export interface LexiconWord {
  raw: string;
  normalized: string;
  status: LexiconWordStatus;
  entryId?: string;
  label?: string;
  corrected?: boolean;
  at: number;
  /** * Host decision on an unknown word, once taken (shown to its author). */
  decision?: "accepted" | "refused";
}

export type LexiconPhase = "ready" | "playing" | "arbitration" | "revealed";

export interface LexiconRevealWord {
  key: string;
  label: string;
  points: number;
  finderCount: number;
}

export interface LexiconReveal {
  perPlayer: Array<{ playerId: string; points: number; words: LexiconRevealWord[] }>;
  found: Array<{ key: string; label: string; finderIds: string[] }>;
  missed: string[];
  totalValid: number;
  foundCount: number;
}

export interface LexiconListState {
  /** * `${mancheId}:${roundIndex}` — a relaunch of the same manche keeps its words. */
  key: string;
  phase: LexiconPhase;
  startedAt: number | null;
  endsAt: number | null;
  words: Map<string, LexiconWord[]>;
  /** * Host decisions on unknown answers, by normalized form (applies to everyone who wrote it). */
  decisions: Map<string, "accepted" | "refused">;
  recentSends: Map<string, number[]>;
  reveal: LexiconReveal | null;
}

export function createLexiconListState(key: string): LexiconListState {
  return {
    key,
    phase: "ready",
    startedAt: null,
    endsAt: null,
    words: new Map(),
    decisions: new Map(),
    recentSends: new Map(),
    reveal: null,
  };
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function startLexiconList(state: LexiconListState, now: number, durationSec: number): void {
  if (state.phase !== "ready") fail("BAD_PHASE", "Le chrono a déjà été lancé pour cette manche.");
  state.phase = "playing";
  state.startedAt = now;
  state.endsAt = now + durationSec * 1000;
}

/** * Timer over (or host « Terminer ») → arbitration of the unknown words. */
export function endLexiconList(state: LexiconListState, now: number): void {
  if (state.phase !== "playing") return;
  state.phase = "arbitration";
  state.endsAt = Math.min(state.endsAt ?? now, now);
}

export function isLexiconListOver(state: LexiconListState, now: number): boolean {
  return state.phase === "playing" && state.endsAt !== null && now >= state.endsAt;
}

export function submitLexiconWord(
  state: LexiconListState,
  playerId: string,
  raw: string,
  ctx: { index: LexiconIndex; validIds: ReadonlySet<string>; spellingTolerance: boolean },
  now: number,
): LexiconWord {
  if (state.phase !== "playing" || state.endsAt === null || now > state.endsAt + LEXICON_GRACE_MS) {
    fail("LEXICON_NOT_PLAYING", "Le chrono n'est pas en cours.");
  }
  const text = raw.trim();
  if (text === "") fail("VALIDATION", "Mot vide.");
  if (text.length > LEXICON_WORD_MAX_LENGTH) fail("VALIDATION", `${LEXICON_WORD_MAX_LENGTH} caractères au plus.`);
  const sends = (state.recentSends.get(playerId) ?? []).filter((t) => now - t < LEXICON_RATE_LIMIT.windowMs);
  if (sends.length >= LEXICON_RATE_LIMIT.count) fail("RATE_LIMITED", "Doucement ! Trop d'envois d'un coup.");
  sends.push(now);
  state.recentSends.set(playerId, sends);

  const m: AnswerMatch = matchAnswer(text, ctx.index, ctx.validIds, ctx.spellingTolerance);
  const mine = state.words.get(playerId) ?? [];
  const already = mine.some((w) =>
    m.status === "unknown"
      ? w.status !== "duplicate" && w.normalized === m.normalized
      : w.status !== "duplicate" && w.entryId === m.entryId,
  );
  const word: LexiconWord =
    m.status === "unknown"
      ? { raw: text, normalized: m.normalized, status: "unknown", at: now }
      : { raw: text, normalized: m.entryId, status: m.status, entryId: m.entryId, label: m.label, at: now,
          ...(m.status === "valid" ? { corrected: m.corrected } : {}) };
  // * 7. Doublon : the same answer twice by the same player counts once, without penalty.
  if (already) word.status = "duplicate";
  mine.push(word);
  state.words.set(playerId, mine);
  return word;
}

/** * Unknown answers waiting for the host, grouped by normalized form (§4.11, règle 6). */
export function pendingLexiconArbitrations(
  state: LexiconListState,
): Array<{ normalized: string; example: string; playerIds: string[] }> {
  const groups = new Map<string, { example: string; playerIds: Set<string> }>();
  for (const [playerId, words] of state.words) {
    for (const w of words) {
      if (w.status !== "unknown" || w.normalized === "" || state.decisions.has(w.normalized)) continue;
      const g = groups.get(w.normalized) ?? { example: w.raw, playerIds: new Set<string>() };
      g.playerIds.add(playerId);
      groups.set(w.normalized, g);
    }
  }
  return [...groups].map(([normalized, g]) => ({ normalized, example: g.example, playerIds: [...g.playerIds] }));
}

export function decideLexiconWord(state: LexiconListState, normalized: string, accept: boolean): void {
  if (state.phase !== "arbitration") fail("BAD_PHASE", "L'arbitrage se fait après le chrono.");
  state.decisions.set(normalized, accept ? "accepted" : "refused");
}

/** * Points of an answer by number of finders (§4.11 barème par rareté : 3 / 2 / 1). */
export function rarityPoints(finders: number): number {
  if (finders <= 1) return 3;
  if (finders === 2) return 2;
  return 1;
}

/**
 * * Scores the manche. A finder is a player, or a team when teams are on: an answer found by two
 *   teammates counts once for the team, and only its first finder in the team scores it.
 *   Unknown answers the host did not accept count for nothing.
 */
export function revealLexiconList(
  state: LexiconListState,
  opts: {
    scoring: "rarity" | "flat";
    validIds: ReadonlySet<string>;
    labels: ReadonlyMap<string, string>;
    teamOf: (playerId: string) => number | null;
  },
): LexiconReveal {
  if (state.phase !== "arbitration") fail("BAD_PHASE", "La révélation se fait après le chrono.");
  // * Accepted answers per key, in send order, so « first finder in the team » is well defined.
  const accepted: Array<{ playerId: string; key: string; label: string; at: number }> = [];
  for (const [playerId, words] of state.words) {
    for (const w of words) {
      if (w.status === "valid" && w.entryId !== undefined) {
        accepted.push({ playerId, key: w.entryId, label: w.label ?? w.entryId, at: w.at });
      } else if (w.status === "unknown" && state.decisions.get(w.normalized) === "accepted") {
        accepted.push({ playerId, key: `arbitrage:${w.normalized}`, label: w.raw, at: w.at });
      }
    }
  }
  accepted.sort((a, b) => a.at - b.at);
  const groupOf = (playerId: string): string => {
    const team = opts.teamOf(playerId);
    return team === null ? `p:${playerId}` : `t:${team}`;
  };
  const byKey = new Map<string, { label: string; groups: Map<string, string> }>();
  for (const a of accepted) {
    const k = byKey.get(a.key) ?? { label: a.label, groups: new Map<string, string>() };
    const g = groupOf(a.playerId);
    if (!k.groups.has(g)) k.groups.set(g, a.playerId);
    byKey.set(a.key, k);
  }
  const perPlayer = new Map<string, { points: number; words: LexiconRevealWord[] }>();
  for (const playerId of state.words.keys()) perPlayer.set(playerId, { points: 0, words: [] });
  for (const [key, k] of byKey) {
    const finderCount = k.groups.size;
    const points = opts.scoring === "rarity" ? rarityPoints(finderCount) : 1;
    for (const scorer of k.groups.values()) {
      const row = perPlayer.get(scorer) ?? { points: 0, words: [] };
      row.points += points;
      row.words.push({ key, label: k.label, points, finderCount });
      perPlayer.set(scorer, row);
    }
  }
  const foundValid = new Set([...byKey.keys()].filter((k) => opts.validIds.has(k)));
  const missed = [...opts.validIds].filter((id) => !foundValid.has(id)).map((id) => opts.labels.get(id) ?? id);
  missed.sort((a, b) => a.localeCompare(b, "fr"));
  const reveal: LexiconReveal = {
    perPlayer: [...perPlayer].map(([playerId, r]) => ({ playerId, points: r.points, words: r.words })),
    found: [...byKey]
      .map(([key, k]) => ({ key, label: k.label, finderIds: [...k.groups.values()] }))
      .sort((a, b) => a.label.localeCompare(b.label, "fr")),
    missed,
    totalValid: opts.validIds.size,
    foundCount: foundValid.size,
  };
  state.phase = "revealed";
  state.reveal = reveal;
  return reveal;
}
