import { describe, expect, it } from "vitest";

import type { Lexicon } from "../games/packModel.js";
import { lexiconValidEntryIds } from "../games/packModel.js";
import { buildLexiconIndex } from "./lexiconMatch.js";
import {
  createLexiconListState,
  decideLexiconWord,
  endLexiconList,
  pendingLexiconArbitrations,
  revealLexiconList,
  startLexiconList,
  submitLexiconWord,
} from "./lexiconListRound.js";

const lexicon: Lexicon = {
  id: "pays",
  title: "Pays",
  tags: [{ id: "afrique", label: "Afrique" }],
  entries: [
    { id: "mali", label: "Mali", variants: [], tags: ["afrique"] },
    { id: "niger", label: "Niger", variants: [], tags: ["afrique"] },
    { id: "kenya", label: "Kenya", variants: [], tags: ["afrique"] },
    { id: "tchad", label: "Tchad", variants: [], tags: ["afrique"] },
    { id: "bresil", label: "Brésil", variants: [], tags: [] },
  ],
};
const index = buildLexiconIndex(lexicon);
const validIds = lexiconValidEntryIds(lexicon, { all: ["afrique"], any: [], none: [] });
const labels = new Map(lexicon.entries.map((e) => [e.id, e.label]));
const ctx = { index, validIds, spellingTolerance: true };

function playing() {
  const s = createLexiconListState("m1:0");
  startLexiconList(s, 1_000, 60);
  return s;
}

describe("« Le plus de mots » · envois", () => {
  it("classe chaque mot : valide, hors catégorie, inconnu, doublon", () => {
    const s = playing();
    expect(submitLexiconWord(s, "a", "mali", ctx, 2_000).status).toBe("valid");
    expect(submitLexiconWord(s, "a", "Brésil", ctx, 2_100).status).toBe("off_criteria");
    expect(submitLexiconWord(s, "a", "Wakanda", ctx, 2_200).status).toBe("unknown");
    expect(submitLexiconWord(s, "a", "MALI", ctx, 2_300).status).toBe("duplicate");
    expect(submitLexiconWord(s, "a", "wakanda", ctx, 2_400).status).toBe("duplicate");
  });

  it("refuse avant le départ, après le chrono (au-delà de la marge) et au-delà de 10 envois en 5 s", () => {
    const s = createLexiconListState("m1:0");
    expect(() => submitLexiconWord(s, "a", "mali", ctx, 0)).toThrow(/chrono/);
    startLexiconList(s, 0, 10);
    expect(() => submitLexiconWord(s, "a", "mali", ctx, 12_000)).toThrow(/chrono/);
    const t = createLexiconListState("m1:0");
    startLexiconList(t, 0, 60);
    for (let i = 0; i < 10; i += 1) submitLexiconWord(t, "a", `mot${i}`, ctx, 1_000 + i);
    expect(() => submitLexiconWord(t, "a", "encore", ctx, 1_100)).toThrow(/Trop d'envois/);
    expect(submitLexiconWord(t, "a", "niger", ctx, 7_000).status).toBe("valid");
  });
});

describe("« Le plus de mots » · arbitrage et points", () => {
  it("regroupe une saisie inconnue écrite par plusieurs joueurs, la décision vaut pour tous", () => {
    const s = playing();
    for (const p of ["a", "b", "c"]) submitLexiconWord(s, p, "Wakanda", ctx, 2_000);
    endLexiconList(s, 3_000);
    const pending = pendingLexiconArbitrations(s);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.playerIds.sort()).toEqual(["a", "b", "c"]);
    decideLexiconWord(s, "wakanda", true);
    expect(pendingLexiconArbitrations(s)).toHaveLength(0);
    const r = revealLexiconList(s, { scoring: "rarity", validIds, labels, teamOf: () => null });
    expect(r.perPlayer.map((p) => p.points)).toEqual([1, 1, 1]);
  });

  it("barème par rareté : 3 seul, 2 à deux, 1 à trois ou plus ; manqués et total", () => {
    const s = playing();
    submitLexiconWord(s, "a", "Mali", ctx, 2_000);
    submitLexiconWord(s, "a", "Niger", ctx, 2_001);
    submitLexiconWord(s, "b", "Niger", ctx, 2_002);
    submitLexiconWord(s, "b", "Kenya", ctx, 2_003);
    submitLexiconWord(s, "c", "Kenya", ctx, 2_004);
    submitLexiconWord(s, "a", "Kenya", ctx, 2_005);
    submitLexiconWord(s, "c", "Bresil", ctx, 2_006);
    endLexiconList(s, 3_000);
    const r = revealLexiconList(s, { scoring: "rarity", validIds, labels, teamOf: () => null });
    const pts = Object.fromEntries(r.perPlayer.map((p) => [p.playerId, p.points]));
    expect(pts).toEqual({ a: 3 + 2 + 1, b: 2 + 1, c: 1 });
    expect(r.missed).toEqual(["Tchad"]);
    expect([r.foundCount, r.totalValid]).toEqual([3, 4]);
  });

  it("en équipes, un mot trouvé par deux coéquipiers compte une fois, pour le premier", () => {
    const s = playing();
    submitLexiconWord(s, "a1", "Mali", ctx, 2_000);
    submitLexiconWord(s, "a2", "Mali", ctx, 2_100);
    submitLexiconWord(s, "b1", "Niger", ctx, 2_200);
    endLexiconList(s, 3_000);
    const team = (p: string): number => (p.startsWith("a") ? 1 : 2);
    const r = revealLexiconList(s, { scoring: "rarity", validIds, labels, teamOf: team });
    const pts = Object.fromEntries(r.perPlayer.map((p) => [p.playerId, p.points]));
    expect(pts).toEqual({ a1: 3, a2: 0, b1: 3 });
  });

  it("barème simple : 1 point par mot", () => {
    const s = playing();
    submitLexiconWord(s, "a", "Mali", ctx, 2_000);
    submitLexiconWord(s, "b", "Mali", ctx, 2_000);
    endLexiconList(s, 3_000);
    const r = revealLexiconList(s, { scoring: "flat", validIds, labels, teamOf: () => null });
    expect(r.perPlayer.map((p) => p.points)).toEqual([1, 1]);
  });
});
