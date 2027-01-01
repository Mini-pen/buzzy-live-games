import { describe, expect, it } from "vitest";

import type { Lexicon } from "../games/packModel.js";
import { lexiconValidEntryIds } from "../games/packModel.js";
import { buildLexiconIndex, editDistance, matchAnswer, normalizeAnswer } from "./lexiconMatch.js";

const lexicon: Lexicon = {
  id: "pays",
  title: "Pays",
  tags: [{ id: "continent:afrique", label: "Afrique" }, { id: "continent:europe", label: "Europe" }],
  entries: [
    { id: "pays-bas", label: "Pays-Bas", variants: ["Hollande"], tags: ["continent:europe"] },
    { id: "tchequie", label: "Tchéquie", variants: ["République tchèque"], tags: ["continent:europe"] },
    { id: "bresil", label: "Brésil", variants: [], tags: [] },
    { id: "mali", label: "Mali", variants: [], tags: ["continent:afrique"] },
    { id: "malte", label: "Malte", variants: [], tags: ["continent:europe"] },
    { id: "cote-d-ivoire", label: "Côte d’Ivoire", variants: [], tags: ["continent:afrique"] },
    { id: "birmanie", label: "Birmanie", variants: ["Myanmar"], tags: [] },
    { id: "autriche", label: "Autriche", variants: [], tags: ["continent:europe"] },
    { id: "australie", label: "Australie", variants: [], tags: [] },
  ],
};
const index = buildLexiconIndex(lexicon);
const all = new Set(lexicon.entries.map((e) => e.id));
const afrique = lexiconValidEntryIds(lexicon, { all: ["continent:afrique"], any: [], none: [] });

describe("normalisation (§4.11, règle 1)", () => {
  it("retire casse, accents, tirets, apostrophes et article de tête", () => {
    expect(normalizeAnswer("Les Pays-Bas")).toBe("pays bas");
    expect(normalizeAnswer("  PAYS   BAS ")).toBe("pays bas");
    expect(normalizeAnswer("Côte-d'Ivoire")).toBe("cote d ivoire");
    expect(normalizeAnswer("la Tchéquie")).toBe("tchequie");
    expect(normalizeAnswer("Œuf")).toBe("oeuf");
  });
});

describe("reconnaissance (§4.11, critères d'acceptation 2 et 3)", () => {
  it("reconnaît les variantes et la forme officielle, quelle que soit l'écriture", () => {
    for (const raw of ["les pays-bas", "Pays Bas", "PAYS-BAS", "Hollande"]) {
      expect(matchAnswer(raw, index, all, true)).toMatchObject({ status: "valid", entryId: "pays-bas", label: "Pays-Bas" });
    }
    expect(matchAnswer("Tchequie", index, all, true)).toMatchObject({ entryId: "tchequie", corrected: false });
    expect(matchAnswer("République tchèque", index, all, false)).toMatchObject({ entryId: "tchequie" });
    expect(matchAnswer("cote d'ivoire", index, all, false)).toMatchObject({ entryId: "cote-d-ivoire" });
    expect(matchAnswer("Myanmar", index, all, false)).toMatchObject({ entryId: "birmanie", label: "Birmanie" });
  });

  it("tolère une faute avec l'option, l'envoie en arbitrage sans l'option", () => {
    expect(matchAnswer("Brezil", index, all, true)).toMatchObject({ status: "valid", entryId: "bresil", corrected: true });
    expect(matchAnswer("Brezil", index, all, false)).toEqual({ status: "unknown", normalized: "brezil" });
  });

  it("ne corrige pas une saisie à égale distance de deux entrées", () => {
    // « Malie » est à une faute de « Mali » (ajout) et de « Malte » (substitution).
    expect(editDistance("malie", "mali", 2)).toBe(1);
    expect(editDistance("malie", "malte", 2)).toBe(1);
    expect(matchAnswer("Malie", index, all, true)).toEqual({ status: "unknown", normalized: "malie" });
  });

  it("ne tolère aucune faute sous 5 caractères", () => {
    expect(matchAnswer("Malo", index, all, true).status).toBe("unknown");
  });

  it("refuse une entrée connue hors de la catégorie, sans arbitrage", () => {
    expect(matchAnswer("Brésil", index, afrique, true)).toEqual({ status: "off_criteria", entryId: "bresil", label: "Brésil" });
    expect(matchAnswer("Mali", index, afrique, true)).toMatchObject({ status: "valid", entryId: "mali" });
  });

  it("envoie l'inconnu en arbitrage", () => {
    expect(matchAnswer("Atlantide", index, all, true)).toEqual({ status: "unknown", normalized: "atlantide" });
    expect(matchAnswer("   ", index, all, true)).toEqual({ status: "unknown", normalized: "" });
  });
});
