/**
 * * Petit bac (`lexicon_bac`, cahier des charges §4.11): columns (each a lexicon + criteria), a drawn
 *   letter, one answer per column. Pure functions over a plain state; the store owns the timers.
 */

import type { LexiconIndex } from "./lexiconMatch.js";
import { matchAnswer, normalizeAnswer } from "./lexiconMatch.js";

export const BAC_GRACE_MS = 1_000;
export const BAC_ANSWER_MAX_LENGTH = 60;
/** * Points (§4.11): valid and given by nobody else in the column 2, valid but shared 1. */
export const BAC_POINTS_UNIQUE = 2;
export const BAC_POINTS_SHARED = 1;

export interface BacColumnRuntime {
  id: string;
  label: string;
  index: LexiconIndex;
  validIds: ReadonlySet<string>;
  /** * Display label of every entry of the column's lexicon (examples at the reveal). */
  labels: ReadonlyMap<string, string>;
  /** * Normalized forms giving the letter (label + short variants) of the column's valid answers. */
  validForms: ReadonlyArray<{ entryId: string; form: string }>;
  /** * Entry → normalized forms that give the letter (see `bacLetterForms`). */
  letterForms: ReadonlyMap<string, readonly string[]>;
}

/**
 * * Forms that give the letter: the usual name and the short variants. Long official names
 *   (« République des Fidji », « Royaume de Belgique ») would make R, R… playable for every
 *   country: they are still recognized, but do not count for the letter. Choix incertain Jarvis.
 */
const LONG_FORM = /^(republique|royaume|etat|etats|commonwealth|principaute|grand duche|federation|union|sultanat|confederation|emirat)\b/u;

export function bacLetterForms(entry: { label: string; variants: readonly string[] }): string[] {
  const forms = [normalizeAnswer(entry.label)];
  for (const v of entry.variants) {
    const n = normalizeAnswer(v);
    if (n !== "" && !LONG_FORM.test(n)) forms.push(n);
  }
  return forms;
}

export type BacCellStatus = "valid" | "wrong_letter" | "off_criteria" | "unknown";

export interface BacCell {
  raw: string;
  normalized: string;
  status: BacCellStatus;
  entryId?: string;
  label?: string;
  corrected?: boolean;
  at: number;
}

export interface BacLetterResult {
  letter: string;
  /** * playerId → columnId → cell with its points (absent = empty cell). */
  grids: Record<string, Record<string, { text: string; status: BacCellStatus | "refused" | "accepted"; points: number }>>;
  /** * Column left empty (or all wrong) by everyone: one valid example. */
  examples: Record<string, string>;
}

export type BacPhase = "ready" | "playing" | "arbitration" | "revealed" | "over";

export interface BacState {
  key: string;
  phase: BacPhase;
  letters: string[];
  letterIndex: number;
  startedAt: number | null;
  endsAt: number | null;
  stoppedBy: string | null;
  /** * Answers of the current letter: playerId → columnId → cell. */
  answers: Map<string, Map<string, BacCell>>;
  /** * Host decisions on unknown answers, by `${columnId}\u0000${normalized}`. */
  decisions: Map<string, "accepted" | "refused">;
  results: BacLetterResult[];
  /** * Points of the manche per player (added to the scores at each letter reveal). */
  points: Map<string, number>;
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz".split("");

/** * Letters for which every column has at least one valid answer (§4.11 « lettres jouables »). */
export function playableLetters(columns: ReadonlyArray<BacColumnRuntime>): string[] {
  return ALPHABET.filter((l) => columns.every((c) => c.validForms.some((f) => f.form.startsWith(l))));
}

export function createBacState(key: string): BacState {
  return {
    key,
    phase: "ready",
    letters: [],
    letterIndex: 0,
    startedAt: null,
    endsAt: null,
    stoppedBy: null,
    answers: new Map(),
    decisions: new Map(),
    results: [],
    points: new Map(),
  };
}

/** * Draws `count` distinct playable letters (fewer if fewer are playable). */
export function drawBacLetters(
  columns: ReadonlyArray<BacColumnRuntime>,
  count: number,
  random: () => number = Math.random,
): string[] {
  const pool = playableLetters(columns);
  const out: string[] = [];
  while (out.length < count && pool.length > 0) {
    const i = Math.floor(random() * pool.length);
    out.push(...pool.splice(i, 1));
  }
  return out.map((l) => l.toUpperCase());
}

/** * Host « lettre suivante » (or the first one): starts the timer of the next letter. */
export function startBacLetter(state: BacState, letters: string[] | null, now: number, durationSec: number): void {
  if (state.phase === "ready") {
    if (!letters || letters.length === 0) fail("BAD_ROUND", "Aucune lettre jouable pour ces colonnes.");
    state.letters = letters;
    state.letterIndex = 0;
  } else if (state.phase === "revealed") {
    if (state.letterIndex + 1 >= state.letters.length) fail("BAD_PHASE", "C'était la dernière lettre.");
    state.letterIndex += 1;
  } else {
    fail("BAD_PHASE", "Une lettre est déjà en cours.");
  }
  state.phase = "playing";
  state.startedAt = now;
  state.endsAt = now + durationSec * 1000;
  state.stoppedBy = null;
  state.answers = new Map();
  state.decisions = new Map();
}

export function currentBacLetter(state: BacState): string | null {
  return state.letters[state.letterIndex] ?? null;
}

/** * A player's answer for one column (an empty text clears the cell). */
export function submitBacCell(
  state: BacState,
  playerId: string,
  column: BacColumnRuntime,
  raw: string,
  spellingTolerance: boolean,
  now: number,
): BacCell | null {
  if (state.phase !== "playing" || state.endsAt === null || now > state.endsAt + BAC_GRACE_MS) {
    fail("LEXICON_NOT_PLAYING", "Le temps de cette lettre est écoulé.");
  }
  const text = raw.trim();
  if (text.length > BAC_ANSWER_MAX_LENGTH) fail("VALIDATION", `${BAC_ANSWER_MAX_LENGTH} caractères au plus.`);
  const mine = state.answers.get(playerId) ?? new Map<string, BacCell>();
  state.answers.set(playerId, mine);
  if (text === "") {
    mine.delete(column.id);
    return null;
  }
  const letter = (currentBacLetter(state) ?? "").toLowerCase();
  const normalized = normalizeAnswer(text);
  // * The letter is checked on what the player typed (« Hollande » counts for H). Choix incertain Jarvis.
  if (!normalized.startsWith(letter)) {
    const cell: BacCell = { raw: text, normalized, status: "wrong_letter", at: now };
    mine.set(column.id, cell);
    return cell;
  }
  const m = matchAnswer(text, column.index, column.validIds, spellingTolerance);
  // * A recognized long official name does not give the letter: one of the entry's short forms must.
  if (m.status !== "unknown") {
    const forms = column.letterForms.get(m.entryId) ?? [];
    if (!forms.some((f) => f.startsWith(letter))) {
      const cell: BacCell = { raw: text, normalized, status: "wrong_letter", entryId: m.entryId, label: m.label, at: now };
      mine.set(column.id, cell);
      return cell;
    }
  }
  const cell: BacCell =
    m.status === "unknown"
      ? { raw: text, normalized, status: "unknown", at: now }
      : {
          raw: text,
          normalized,
          status: m.status,
          entryId: m.entryId,
          label: m.label,
          at: now,
          ...(m.status === "valid" ? { corrected: m.corrected } : {}),
        };
  mine.set(column.id, cell);
  return cell;
}

/** * « Stop ! » : allowed to a player whose every column is filled; the time left drops to `stopSec`. */
export function stopBac(state: BacState, playerId: string, columnIds: readonly string[], now: number, stopSec: number): void {
  if (state.phase !== "playing" || state.endsAt === null) fail("LEXICON_NOT_PLAYING", "Pas de lettre en cours.");
  const mine = state.answers.get(playerId);
  if (!mine || !columnIds.every((c) => mine.has(c))) fail("BAC_NOT_FULL", "Remplis toutes les colonnes avant de crier Stop !");
  if (state.stoppedBy !== null) return;
  state.stoppedBy = playerId;
  state.endsAt = Math.min(state.endsAt, now + stopSec * 1000);
}

export function endBacLetter(state: BacState, now: number): void {
  if (state.phase !== "playing") return;
  state.phase = "arbitration";
  state.endsAt = Math.min(state.endsAt ?? now, now);
}

export function isBacLetterOver(state: BacState, now: number): boolean {
  return state.phase === "playing" && state.endsAt !== null && now >= state.endsAt;
}

const decisionKey = (columnId: string, normalized: string): string => `${columnId}\u0000${normalized}`;

export function pendingBacArbitrations(
  state: BacState,
): Array<{ columnId: string; normalized: string; example: string; count: number }> {
  const groups = new Map<string, { columnId: string; normalized: string; example: string; count: number }>();
  for (const cells of state.answers.values()) {
    for (const [columnId, cell] of cells) {
      if (cell.status !== "unknown" || state.decisions.has(decisionKey(columnId, cell.normalized))) continue;
      const k = decisionKey(columnId, cell.normalized);
      const g = groups.get(k) ?? { columnId, normalized: cell.normalized, example: cell.raw, count: 0 };
      g.count += 1;
      groups.set(k, g);
    }
  }
  return [...groups.values()];
}

export function decideBacCell(state: BacState, columnId: string, normalized: string, accept: boolean): void {
  if (state.phase !== "arbitration") fail("BAD_PHASE", "L'arbitrage se fait après le temps de la lettre.");
  state.decisions.set(decisionKey(columnId, normalized), accept ? "accepted" : "refused");
}

/** * Scores the letter: per column, an accepted answer nobody else gave 2, shared 1. */
export function revealBacLetter(state: BacState, columns: ReadonlyArray<BacColumnRuntime>): BacLetterResult {
  if (state.phase !== "arbitration") fail("BAD_PHASE", "La révélation se fait après l'arbitrage.");
  const letter = currentBacLetter(state) ?? "";
  const grids: BacLetterResult["grids"] = {};
  const examples: Record<string, string> = {};
  for (const col of columns) {
    const keyOf = new Map<string, string>();
    for (const [playerId, cells] of state.answers) {
      const cell = cells.get(col.id);
      if (!cell) continue;
      if (cell.status === "valid" && cell.entryId !== undefined) keyOf.set(playerId, cell.entryId);
      else if (cell.status === "unknown" && state.decisions.get(decisionKey(col.id, cell.normalized)) === "accepted") {
        keyOf.set(playerId, `arbitrage:${cell.normalized}`);
      }
    }
    const count = new Map<string, number>();
    for (const k of keyOf.values()) count.set(k, (count.get(k) ?? 0) + 1);
    for (const [playerId, cells] of state.answers) {
      const cell = cells.get(col.id);
      if (!cell) continue;
      const k = keyOf.get(playerId);
      const points = k === undefined ? 0 : (count.get(k) ?? 0) === 1 ? BAC_POINTS_UNIQUE : BAC_POINTS_SHARED;
      const decided = cell.status === "unknown" ? state.decisions.get(decisionKey(col.id, cell.normalized)) : undefined;
      grids[playerId] = grids[playerId] ?? {};
      grids[playerId][col.id] = {
        text: cell.label ?? cell.raw,
        status: cell.status === "unknown" ? (decided === "accepted" ? "accepted" : "refused") : cell.status,
        points,
      };
      if (points > 0) state.points.set(playerId, (state.points.get(playerId) ?? 0) + points);
    }
    if (keyOf.size === 0) {
      const ex = col.validForms.find((f) => f.form.startsWith(letter.toLowerCase()));
      if (ex) examples[col.id] = col.labels.get(ex.entryId) ?? ex.form;
    }
  }
  for (const playerId of state.answers.keys()) grids[playerId] = grids[playerId] ?? {};
  const result: BacLetterResult = { letter, grids, examples };
  state.results.push(result);
  state.phase = state.letterIndex + 1 >= state.letters.length ? "over" : "revealed";
  return result;
}
