import { describe, expect, it } from "vitest";

import type { Lexicon } from "../games/packModel.js";
import { lexiconValidEntryIds } from "../games/packModel.js";
import { buildLexiconIndex, normalizeAnswer } from "./lexiconMatch.js";
import {
  bacLetterForms,
  createBacState,
  decideBacCell,
  drawBacLetters,
  endBacLetter,
  pendingBacArbitrations,
  playableLetters,
  revealBacLetter,
  startBacLetter,
  stopBac,
  submitBacCell,
  type BacColumnRuntime,
} from "./lexiconBacRound.js";

const pays: Lexicon = {
  id: "pays",
  title: "Pays",
  tags: [{ id: "afrique", label: "Afrique" }, { id: "europe", label: "Europe" }],
  entries: [
    { id: "mali", label: "Mali", variants: ["République du Mali"], tags: ["afrique"] },
    { id: "maroc", label: "Maroc", variants: [], tags: ["afrique"] },
    { id: "niger", label: "Niger", variants: [], tags: ["afrique"] },
    { id: "malte", label: "Malte", variants: [], tags: ["europe"] },
    { id: "monaco", label: "Monaco", variants: [], tags: ["europe"] },
    { id: "pays-bas", label: "Pays-Bas", variants: ["Hollande"], tags: ["europe"] },
    { id: "norvege", label: "Norvège", variants: [], tags: ["europe"] },
  ],
};
function column(id: string, tag: string): BacColumnRuntime {
  const validIds = lexiconValidEntryIds(pays, { all: [tag], any: [], none: [] });
  const letterForms = new Map(pays.entries.map((e) => [e.id, bacLetterForms(e)]));
  const validForms = pays.entries
    .filter((e) => validIds.has(e.id))
    .flatMap((e) => (letterForms.get(e.id) ?? []).map((form) => ({ entryId: e.id, form })));
  return { id, label: tag, index: buildLexiconIndex(pays), validIds, labels: new Map(pays.entries.map((e) => [e.id, e.label])), validForms, letterForms };
}
const cols = [column("afr", "afrique"), column("eur", "europe")];
const [afr, eur] = cols as [BacColumnRuntime, BacColumnRuntime];

function playing(letter = "M") {
  const s = createBacState("m:0");
  startBacLetter(s, [letter, "N"], 0, 60);
  return s;
}

describe("petit bac · lettres", () => {
  it("ne tire que des lettres jouables dans toutes les colonnes (variantes comprises)", () => {
    // M : Mali / Malte ; N : Niger / Norvège. H (Hollande) n'existe pas en Afrique, P non plus.
    expect(playableLetters(cols)).toEqual(["m", "n"]);
    const drawn = drawBacLetters(cols, 5, () => 0);
    expect(drawn.sort()).toEqual(["M", "N"]);
  });
});

describe("petit bac · cases", () => {
  it("vérifie la lettre sur le mot tapé, la catégorie de la colonne, et corrige les fautes", () => {
    const s = playing();
    expect(submitBacCell(s, "a", afr, "Mali", true, 1)?.status).toBe("valid");
    expect(submitBacCell(s, "a", eur, "Norvège", true, 1)?.status).toBe("wrong_letter");
    expect(submitBacCell(s, "a", eur, "Mali", true, 1)?.status).toBe("off_criteria");
    expect(submitBacCell(s, "a", eur, "Maltte", true, 1)).toMatchObject({ status: "valid", label: "Malte", corrected: true });
    expect(submitBacCell(s, "a", afr, "Mordor", true, 1)?.status).toBe("unknown");
    expect(submitBacCell(s, "a", afr, "", true, 1)).toBeNull();
  });

  it("un nom officiel long reconnu ne donne pas la lettre (« République du Mali » pour R)", () => {
    const s = createBacState("m:0");
    startBacLetter(s, ["R"], 0, 60);
    expect(submitBacCell(s, "a", afr, "République du Mali", true, 1)).toMatchObject({ status: "wrong_letter", label: "Mali" });
    expect(normalizeAnswer("République du Mali")).toBe("republique du mali");
  });

  it("« Stop ! » : seulement grille pleine, ramène le temps à 10 s", () => {
    const s = playing();
    submitBacCell(s, "a", afr, "Mali", true, 1_000);
    expect(() => stopBac(s, "a", ["afr", "eur"], 2_000, 10)).toThrow(/toutes les colonnes/);
    submitBacCell(s, "a", eur, "Monaco", true, 2_000);
    stopBac(s, "a", ["afr", "eur"], 3_000, 10);
    expect([s.stoppedBy, s.endsAt]).toEqual(["a", 13_000]);
  });
});

describe("petit bac · points", () => {
  it("2 si seul dans la colonne, 1 si partagé, 0 sinon ; exemple pour une colonne vide ; lettre suivante", () => {
    const s = playing();
    submitBacCell(s, "a", afr, "Mali", true, 1);
    submitBacCell(s, "b", afr, "Mali", true, 1);
    submitBacCell(s, "a", eur, "Malte", true, 1);
    submitBacCell(s, "b", eur, "Mordor", true, 1);
    submitBacCell(s, "c", afr, "Maroc", true, 1);
    endBacLetter(s, 2);
    expect(pendingBacArbitrations(s)).toEqual([{ columnId: "eur", normalized: "mordor", example: "Mordor", count: 1 }]);
    decideBacCell(s, "eur", "mordor", false);
    const r = revealBacLetter(s, cols);
    expect(Object.fromEntries(s.points)).toEqual({ a: 1 + 2, b: 1, c: 2 });
    expect(r.grids.b?.eur).toMatchObject({ status: "refused", points: 0 });
    expect(s.phase).toBe("revealed");
    startBacLetter(s, null, 10, 60);
    expect(s.letters[s.letterIndex]).toBe("N");
    endBacLetter(s, 11);
    const r2 = revealBacLetter(s, cols);
    expect(r2.examples).toEqual({ afr: "Niger", eur: "Norvège" });
    expect(s.phase).toBe("over");
  });
});
