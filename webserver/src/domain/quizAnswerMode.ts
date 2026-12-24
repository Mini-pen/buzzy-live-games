import type { MancheCatalogItem, Party } from "./types.js";

/** * Per-manche QCM answer mode. Absent on a manche means the historical pick-then-buzz flow. */
export type QuizAnswerMode = "speed" | "everyone";

export interface QuizValidationStamp {
  choiceIndex: number;
  estimatedAt: number;
  arrivedAt: number;
}

/** * Active manche QCM mode, or `null` when the manche keeps the historical flow. */
export function resolveQuizAnswerMode(party: {
  activeMancheId: string | null;
  mancheScript: ReadonlyArray<Pick<MancheCatalogItem, "id" | "quizMode">>;
}): QuizAnswerMode | null {
  if (party.activeMancheId === null) return null;
  const item = party.mancheScript.find((manche) => manche.id === party.activeMancheId);
  if (item?.quizMode === "speed" || item?.quizMode === "everyone") return item.quizMode;
  return null;
}

/** * Speed bonus is off unless the active manche turned it on. */
export function resolveSpeedBonusEnabled(party: {
  activeMancheId: string | null;
  mancheScript: ReadonlyArray<Pick<MancheCatalogItem, "id" | "quizMode" | "speedBonusEnabled">>;
}): boolean {
  if (resolveQuizAnswerMode(party) !== "everyone") return false;
  const item = party.mancheScript.find((manche) => manche.id === party.activeMancheId);
  return item?.speedBonusEnabled === true;
}

/**
 * * First player in `buzzOrder` who is still allowed to answer.
 *   Locked-out players (wrong answer in speed mode) are skipped.
 */
export function currentSpeedHandPlayerId(
  buzzOrder: readonly string[],
  lockedOut: ReadonlySet<string> | undefined,
): string | null {
  const blocked = lockedOut ?? new Set<string>();
  for (const playerId of buzzOrder) {
    if (!blocked.has(playerId)) return playerId;
  }
  return null;
}

/** * §4.8 ranking: earlier estimated time wins; equal times fall back to server arrival. */
export function rankQuizValidations<T extends { estimatedAt: number; arrivedAt: number }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort((a, b) => {
    if (a.estimatedAt !== b.estimatedAt) return a.estimatedAt - b.estimatedAt;
    return a.arrivedAt - b.arrivedAt;
  });
}

/** * Fastest player whose validated choice matches `correctChoiceIndex`. */
export function fastestCorrectPlayerId(
  validations: ReadonlyMap<string, QuizValidationStamp> | undefined,
  correctChoiceIndex: number,
): string | null {
  if (validations === undefined || validations.size === 0) return null;
  const correct: Array<QuizValidationStamp & { playerId: string }> = [];
  for (const [playerId, stamp] of validations) {
    if (stamp.choiceIndex === correctChoiceIndex) {
      correct.push({ playerId, ...stamp });
    }
  }
  if (correct.length === 0) return null;
  return rankQuizValidations(correct)[0]!.playerId;
}

export function lockedOutSet(party: Pick<Party, "quizLockedOutPlayerIds">): Set<string> {
  return party.quizLockedOutPlayerIds ?? new Set<string>();
}
