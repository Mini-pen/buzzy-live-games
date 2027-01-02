/**
 * * Patate chaude (`lexicon_chain`, cahier des charges §4.11, règles de Minipen du 02/01/2027).
 *   Pure functions over a plain state; the store owns the state and the turn timer.
 */

import type { LexiconIndex } from "./lexiconMatch.js";
import { matchAnswer } from "./lexiconMatch.js";

/** * Network latency absorbed after the end of a turn. */
export const CHAIN_GRACE_MS = 400;
export const CHAIN_WINNER_BONUS = 5;
export const CHAIN_WORD_MAX_LENGTH = 60;

export type ChainPhase = "ready" | "playing" | "over";

export interface ChainSaid {
  entryId: string;
  label: string;
  playerId: string;
  at: number;
}

export interface ChainAttempt {
  playerId: string;
  raw: string;
  outcome: "accepted" | "rejected" | "eliminated";
  reason?: "off_criteria" | "unknown" | "already_said";
  label?: string;
  at: number;
}

export interface ChainState {
  key: string;
  phase: ChainPhase;
  /** * Turn order drawn at start (players present at that time). */
  order: string[];
  alive: string[];
  eliminated: Array<{ playerId: string; reason: "timeout" | "wrong"; at: number }>;
  currentPlayerId: string | null;
  turnStartedAt: number | null;
  turnEndsAt: number | null;
  /** * Bumped at every turn: the store's timer checks it before acting. */
  turnSerial: number;
  said: ChainSaid[];
  lastAttempt: ChainAttempt | null;
  winners: string[];
  /** * Points earned in this manche (1 per valid word + winner bonus). */
  points: Map<string, number>;
  /** * Set when every valid answer has been given. */
  exhausted: boolean;
  /** * Points already added to the players' scores (once, at the end). */
  awarded: boolean;
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function createChainState(key: string): ChainState {
  return {
    key,
    phase: "ready",
    order: [],
    alive: [],
    eliminated: [],
    currentPlayerId: null,
    turnStartedAt: null,
    turnEndsAt: null,
    turnSerial: 0,
    said: [],
    lastAttempt: null,
    winners: [],
    points: new Map(),
    exhausted: false,
    awarded: false,
  };
}

/** * Fisher-Yates with an injectable random source (tests). */
export function shuffle<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const tmp = a[i] as T;
    a[i] = a[j] as T;
    a[j] = tmp;
  }
  return a;
}

function beginTurn(state: ChainState, playerId: string, now: number, turnMs: number): void {
  state.currentPlayerId = playerId;
  state.turnStartedAt = now;
  state.turnEndsAt = now + turnMs;
  state.turnSerial += 1;
}

function finish(state: ChainState, exhausted: boolean): void {
  state.phase = "over";
  state.exhausted = exhausted;
  state.currentPlayerId = null;
  state.turnEndsAt = null;
  state.winners = [...state.alive];
  for (const w of state.winners) state.points.set(w, (state.points.get(w) ?? 0) + CHAIN_WINNER_BONUS);
}

/** * Next alive player after `playerId` in the drawn order (or the first one). */
function nextAlive(state: ChainState, after: string | null): string | null {
  if (state.alive.length === 0) return null;
  const start = after === null ? -1 : state.order.indexOf(after);
  for (let k = 1; k <= state.order.length; k += 1) {
    const candidate = state.order[(start + k + state.order.length) % state.order.length];
    if (candidate !== undefined && state.alive.includes(candidate)) return candidate;
  }
  return null;
}

/** * After a valid word or an elimination: end of manche, or the next player's turn. */
function advance(state: ChainState, from: string | null, now: number, turnMs: number, validCount: number): void {
  if (state.alive.length <= 1) {
    finish(state, false);
    return;
  }
  if (state.said.length >= validCount) {
    finish(state, true);
    return;
  }
  const next = nextAlive(state, from);
  if (next === null) finish(state, false);
  else beginTurn(state, next, now, turnMs);
}

export function startChain(
  state: ChainState,
  playerIds: readonly string[],
  now: number,
  turnMs: number,
  random: () => number = Math.random,
): void {
  if (state.phase !== "ready") fail("BAD_PHASE", "La patate chaude a déjà commencé.");
  if (playerIds.length < 2) fail("BAD_PHASE", "Il faut au moins 2 joueurs.");
  state.order = shuffle(playerIds, random);
  state.alive = [...state.order];
  state.phase = "playing";
  beginTurn(state, state.order[0] as string, now, turnMs);
}

function eliminate(state: ChainState, playerId: string, reason: "timeout" | "wrong", now: number): void {
  state.alive = state.alive.filter((id) => id !== playerId);
  state.eliminated.push({ playerId, reason, at: now });
}

/**
 * * A word from the player whose turn it is. Valid and new → accepted, turn passes.
 *   Wrong (off criteria, unknown, already said) → eliminated, unless « droit à l'erreur »:
 *   then rejected and the player keeps the rest of his time.
 */
export function submitChainWord(
  state: ChainState,
  playerId: string,
  raw: string,
  ctx: {
    index: LexiconIndex;
    validIds: ReadonlySet<string>;
    spellingTolerance: boolean;
    allowRetry: boolean;
    turnMs: number;
  },
  now: number,
): ChainAttempt {
  if (state.phase !== "playing") fail("BAD_PHASE", "La patate chaude n'est pas en cours.");
  if (state.currentPlayerId !== playerId) fail("NOT_YOUR_TURN", "Ce n'est pas ton tour.");
  if (state.turnEndsAt !== null && now > state.turnEndsAt + CHAIN_GRACE_MS) {
    fail("TURN_OVER", "Trop tard : ton temps est écoulé.");
  }
  const text = raw.trim();
  if (text === "") fail("VALIDATION", "Mot vide.");
  if (text.length > CHAIN_WORD_MAX_LENGTH) fail("VALIDATION", `${CHAIN_WORD_MAX_LENGTH} caractères au plus.`);
  const m = matchAnswer(text, ctx.index, ctx.validIds, ctx.spellingTolerance);
  let reason: ChainAttempt["reason"];
  let label: string | undefined;
  if (m.status === "valid") {
    label = m.label;
    if (state.said.some((s) => s.entryId === m.entryId)) reason = "already_said";
  } else if (m.status === "off_criteria") {
    label = m.label;
    reason = "off_criteria";
  } else {
    reason = "unknown";
  }
  if (reason === undefined && m.status === "valid") {
    state.said.push({ entryId: m.entryId, label: m.label, playerId, at: now });
    state.points.set(playerId, (state.points.get(playerId) ?? 0) + 1);
    const attempt: ChainAttempt = { playerId, raw: text, outcome: "accepted", label: m.label, at: now };
    state.lastAttempt = attempt;
    advance(state, playerId, now, ctx.turnMs, ctx.validIds.size);
    return attempt;
  }
  if (ctx.allowRetry) {
    const attempt: ChainAttempt = { playerId, raw: text, outcome: "rejected", reason, at: now, ...(label ? { label } : {}) };
    state.lastAttempt = attempt;
    return attempt;
  }
  eliminate(state, playerId, "wrong", now);
  const attempt: ChainAttempt = { playerId, raw: text, outcome: "eliminated", reason, at: now, ...(label ? { label } : {}) };
  state.lastAttempt = attempt;
  advance(state, playerId, now, ctx.turnMs, ctx.validIds.size);
  return attempt;
}

/** * Turn timer: the current player is eliminated if his time (plus grace) is over. */
export function timeoutChainTurn(state: ChainState, now: number, turnMs: number, validCount: number): boolean {
  if (state.phase !== "playing" || state.currentPlayerId === null || state.turnEndsAt === null) return false;
  if (now < state.turnEndsAt + CHAIN_GRACE_MS) return false;
  const loser = state.currentPlayerId;
  eliminate(state, loser, "timeout", now);
  state.lastAttempt = { playerId: loser, raw: "", outcome: "eliminated", at: now };
  advance(state, loser, now, turnMs, validCount);
  return true;
}

/** * A player leaving (kicked, merged) must not freeze the game on his turn. */
export function dropChainPlayer(state: ChainState, playerId: string, now: number, turnMs: number, validCount: number): void {
  if (state.phase !== "playing" || !state.alive.includes(playerId)) return;
  const wasCurrent = state.currentPlayerId === playerId;
  eliminate(state, playerId, "wrong", now);
  if (wasCurrent) advance(state, playerId, now, turnMs, validCount);
  else if (state.alive.length <= 1) finish(state, false);
}
