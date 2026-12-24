import { describe, expect, it } from "vitest";

import {
  currentSpeedHandPlayerId,
  fastestCorrectPlayerId,
  rankQuizValidations,
  resolveQuizAnswerMode,
  resolveSpeedBonusEnabled,
} from "./quizAnswerMode.js";

describe("resolveQuizAnswerMode", () => {
  it("returns the active manche mode when set", () => {
    expect(
      resolveQuizAnswerMode({
        activeMancheId: "m1",
        mancheScript: [{ id: "m1", quizMode: "speed" }],
      }),
    ).toBe("speed");
    expect(
      resolveQuizAnswerMode({
        activeMancheId: "m1",
        mancheScript: [{ id: "m1", quizMode: "everyone" }],
      }),
    ).toBe("everyone");
  });

  it("returns null when no manche is active or mode is unset", () => {
    expect(
      resolveQuizAnswerMode({
        activeMancheId: null,
        mancheScript: [{ id: "m1", quizMode: "speed" }],
      }),
    ).toBeNull();
    expect(
      resolveQuizAnswerMode({
        activeMancheId: "m2",
        mancheScript: [{ id: "m1", quizMode: "speed" }],
      }),
    ).toBeNull();
    expect(
      resolveQuizAnswerMode({
        activeMancheId: "m1",
        mancheScript: [{ id: "m1", quizMode: null }],
      }),
    ).toBeNull();
  });
});

describe("resolveSpeedBonusEnabled", () => {
  it("is false outside everyone mode or when the flag is off", () => {
    expect(
      resolveSpeedBonusEnabled({
        activeMancheId: "m1",
        mancheScript: [{ id: "m1", quizMode: "speed", speedBonusEnabled: true }],
      }),
    ).toBe(false);
    expect(
      resolveSpeedBonusEnabled({
        activeMancheId: "m1",
        mancheScript: [{ id: "m1", quizMode: "everyone", speedBonusEnabled: false }],
      }),
    ).toBe(false);
  });

  it("is true only in everyone mode with speedBonusEnabled", () => {
    expect(
      resolveSpeedBonusEnabled({
        activeMancheId: "m1",
        mancheScript: [{ id: "m1", quizMode: "everyone", speedBonusEnabled: true }],
      }),
    ).toBe(true);
  });
});

describe("currentSpeedHandPlayerId", () => {
  it("skips locked-out players in buzz order", () => {
    const locked = new Set(["alice", "carl"]);
    expect(currentSpeedHandPlayerId(["alice", "bob", "carl"], locked)).toBe("bob");
    expect(currentSpeedHandPlayerId(["alice"], locked)).toBeNull();
    expect(currentSpeedHandPlayerId([], locked)).toBeNull();
  });
});

describe("rankQuizValidations and fastestCorrectPlayerId", () => {
  it("orders by estimated time, then server arrival", () => {
    const ranked = rankQuizValidations([
      { choiceIndex: 0, estimatedAt: 20, arrivedAt: 30, playerId: "late" },
      { choiceIndex: 0, estimatedAt: 10, arrivedAt: 50, playerId: "first" },
      { choiceIndex: 0, estimatedAt: 10, arrivedAt: 12, playerId: "tie-break" },
    ]);
    expect(ranked.map((row) => row.playerId)).toEqual(["tie-break", "first", "late"]);
  });

  it("picks the fastest correct validator", () => {
    const validations = new Map([
      ["a", { choiceIndex: 1, estimatedAt: 5, arrivedAt: 5 }],
      ["b", { choiceIndex: 0, estimatedAt: 8, arrivedAt: 8 }],
      ["c", { choiceIndex: 0, estimatedAt: 2, arrivedAt: 2 }],
    ]);
    expect(fastestCorrectPlayerId(validations, 0)).toBe("c");
    expect(fastestCorrectPlayerId(validations, 1)).toBe("a");
    expect(fastestCorrectPlayerId(validations, 2)).toBeNull();
  });
});