import { describe, expect, it } from "vitest";

import { GAME_TUTORIALS } from "./tutorials.js";
import { GAME_KIND_META, gameKindOfManche, gameKindOfRound } from "./mancheGameKind.js";
import { markTutorialSeen, readSeenTutorials, shouldAutoOpenTutorial } from "./tutorialSeen.js";

class Bucket {
  readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
}

describe("tutos · déjà vus par appareil et par partie", () => {
  it("un type vu n'est plus proposé dans cette partie, les autres si", () => {
    const b = new Bucket();
    markTutorialSeen(b, "player", "PARTIE-1", "quiz_speed");
    const seen = readSeenTutorials(b, "player", "partie-1");
    const available = new Set(Object.keys(GAME_TUTORIALS));
    const auto = (kind: string, enabled = true) =>
      shouldAutoOpenTutorial({ tutorialsEnabled: enabled, activeGameKind: kind, seen, available });
    expect(auto("quiz_speed")).toBe(false);
    expect(auto("quiz_everyone")).toBe(true);
    expect(auto("quiz_everyone", false)).toBe(false);
    expect(readSeenTutorials(b, "player", "partie-2").size).toBe(0);
    expect(readSeenTutorials(b, "broadcast", "partie-1").size).toBe(0);
  });

  it("résiste à un stockage absent ou corrompu", () => {
    const b = new Bucket();
    b.map.set("partygames:tutoSeen:player:p", "{pas du json");
    expect(readSeenTutorials(b, "player", "p").size).toBe(0);
    expect(readSeenTutorials(null, "player", "p").size).toBe(0);
    expect(() => markTutorialSeen(null, "player", "p", "quiz")).not.toThrow();
  });
});

describe("types de manche", () => {
  const q = { id: "q", prompt: "?", choices: ["a", "b"], correctIndex: 0, points: 1 };
  it("chaque type de manche a une icône et un tuto", () => {
    for (const kind of Object.keys(GAME_KIND_META)) expect(GAME_TUTORIALS[kind], kind).toBeDefined();
  });
  it("le type vient de la manche du pack jouée, et du mode pour un QCM", () => {
    const pack = {
      rounds: [
        { id: "r1", title: "QCM", questions: [q] },
        { kind: "audio_blind", id: "r2", title: "Blind", tracks: [] },
        { id: "r3", title: "Vidéo", videoUrl: "/games/v.mp4" },
      ],
    };
    const packs = new Map([["p", pack]]);
    const manche = (savedRoundIndex: number, quizMode: "speed" | "everyone" | null = null) => ({
      kind: "pack_quiz",
      packBasename: "p.json",
      savedRoundIndex,
      quizMode,
    });
    expect(gameKindOfManche(manche(0), packs)).toBe("quiz");
    expect(gameKindOfManche(manche(0, "speed"), packs)).toBe("quiz_speed");
    expect(gameKindOfManche(manche(0, "everyone"), packs)).toBe("quiz_everyone");
    expect(gameKindOfManche(manche(1), packs)).toBe("audio_blind");
    expect(gameKindOfManche(manche(2), packs)).toBe("video");
    expect(gameKindOfManche({ ...manche(0), kind: "youtube" }, packs)).toBeNull();
    expect(gameKindOfRound({ kind: "free_buzz" })).toBe("free_buzz");
  });
});
