import { describe, expect, it } from "vitest";

import type { Lexicon } from "../games/packModel.js";
import { lexiconValidEntryIds } from "../games/packModel.js";
import { buildLexiconIndex } from "./lexiconMatch.js";
import {
  CHAIN_GRACE_MS,
  createChainState,
  dropChainPlayer,
  startChain,
  submitChainWord,
  timeoutChainTurn,
} from "./lexiconChainRound.js";

const lexicon: Lexicon = {
  id: "pays",
  title: "Pays",
  tags: [{ id: "enclave", label: "Sans accès à la mer" }],
  entries: [
    { id: "mali", label: "Mali", variants: [], tags: ["enclave"] },
    { id: "niger", label: "Niger", variants: [], tags: ["enclave"] },
    { id: "tchad", label: "Tchad", variants: [], tags: ["enclave"] },
    { id: "bresil", label: "Brésil", variants: [], tags: [] },
  ],
};
const index = buildLexiconIndex(lexicon);
const validIds = lexiconValidEntryIds(lexicon, { all: ["enclave"], any: [], none: [] });
const T = 5_000;
const ctx = (allowRetry: boolean) => ({ index, validIds, spellingTolerance: true, allowRetry, turnMs: T });
/** * Deterministic order: « a, b, c » (the shuffle is then a no-op with this random source). */
const keepOrder = () => 0.999999;

function started(players = ["a", "b", "c"]) {
  const s = createChainState("m:0");
  startChain(s, players, 0, T, keepOrder);
  return s;
}

describe("patate chaude · tours", () => {
  it("tire l'ordre, exige 2 joueurs, refuse un mot hors de son tour", () => {
    expect(() => startChain(createChainState("x"), ["a"], 0, T)).toThrow(/2 joueurs/);
    const s = started();
    expect(s.order).toEqual(["a", "b", "c"]);
    expect(s.currentPlayerId).toBe("a");
    expect(() => submitChainWord(s, "b", "Mali", ctx(false), 100)).toThrow(/pas ton tour/);
  });

  it("bonne réponse : le tour passe au suivant, avec un temps neuf", () => {
    const s = started();
    expect(submitChainWord(s, "a", "mali", ctx(false), 1_000).outcome).toBe("accepted");
    expect(s.currentPlayerId).toBe("b");
    expect(s.turnEndsAt).toBe(1_000 + T);
    expect(s.points.get("a")).toBe(1);
  });

  it("temps écoulé : éliminé, le tour passe (marge de latence comprise)", () => {
    const s = started();
    expect(timeoutChainTurn(s, T + CHAIN_GRACE_MS - 1, T, validIds.size)).toBe(false);
    expect(timeoutChainTurn(s, T + CHAIN_GRACE_MS, T, validIds.size)).toBe(true);
    expect(s.alive).toEqual(["b", "c"]);
    expect(s.currentPlayerId).toBe("b");
    expect(s.eliminated[0]).toMatchObject({ playerId: "a", reason: "timeout" });
  });
});

describe("patate chaude · droit à l'erreur", () => {
  it("décoché : une seule réponse, mauvaise = éliminé (déjà dite, hors catégorie, inconnue)", () => {
    const s = started();
    submitChainWord(s, "a", "Mali", ctx(false), 100);
    expect(submitChainWord(s, "b", "Mali", ctx(false), 200)).toMatchObject({ outcome: "eliminated", reason: "already_said" });
    expect(s.currentPlayerId).toBe("c");
    expect(submitChainWord(s, "c", "Brésil", ctx(false), 300)).toMatchObject({ outcome: "eliminated", reason: "off_criteria" });
    // * Un seul joueur restant : il gagne, avec le bonus.
    expect(s.phase).toBe("over");
    expect(s.winners).toEqual(["a"]);
    expect(s.points.get("a")).toBe(1 + 5);
  });

  it("coché : la mauvaise réponse est refusée, le joueur garde son temps et réessaie", () => {
    const s = started();
    expect(submitChainWord(s, "a", "Atlantide", ctx(true), 1_000)).toMatchObject({ outcome: "rejected", reason: "unknown" });
    expect([s.currentPlayerId, s.turnEndsAt]).toEqual(["a", T]);
    expect(submitChainWord(s, "a", "Niger", ctx(true), 2_000).outcome).toBe("accepted");
    expect(s.currentPlayerId).toBe("b");
  });
});

describe("patate chaude · fin de manche", () => {
  it("toutes les réponses données : victoire partagée des joueurs encore en jeu", () => {
    const s = started(["a", "b"]);
    submitChainWord(s, "a", "Mali", ctx(false), 100);
    submitChainWord(s, "b", "Niger", ctx(false), 200);
    submitChainWord(s, "a", "Tchad", ctx(false), 300);
    expect(s.phase).toBe("over");
    expect(s.exhausted).toBe(true);
    expect(s.winners.sort()).toEqual(["a", "b"]);
    expect([s.points.get("a"), s.points.get("b")]).toEqual([2 + 5, 1 + 5]);
  });

  it("un joueur qui quitte pendant son tour ne bloque pas la partie", () => {
    const s = started();
    dropChainPlayer(s, "a", 100, T, validIds.size);
    expect(s.currentPlayerId).toBe("b");
    dropChainPlayer(s, "c", 200, T, validIds.size);
    expect(s.phase).toBe("over");
    expect(s.winners).toEqual(["b"]);
  });
});
