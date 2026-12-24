import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/**
 * * CDC §2.9 / §4.9 : la colonne joueurs/scores occupe au moins 20 % de la largeur
 *   sur l'écran de diffusion.
 */

const stylesheet = readFileSync(new URL("../../client/src/styles/buzzy.css", import.meta.url), "utf8");

function ruleBody(selector: string): string {
  const needle = `${selector} {`;
  const start = stylesheet.indexOf(needle);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const open = stylesheet.indexOf("{", start);
  const close = stylesheet.indexOf("}", open);
  return stylesheet.slice(open, close + 1);
}

describe("broadcast sidebar width (CDC ≥ 20%)", () => {
  it("reserves at least 20% for the ranking column on live broadcast", () => {
    expect(ruleBody(".bz-broadcast--with-sidebar")).toMatch(/minmax\(20vw,\s*24%\)/u);
  });

  it("keeps the admin preview miniature aligned on 20%", () => {
    expect(ruleBody(".bz-broadcast--preview.bz-broadcast--with-sidebar")).toMatch(/minmax\(20%,\s*24%\)/u);
    expect(ruleBody(".bz-broadcast--preview .bz-bc-footer")).toContain("min-width: 20%");
  });
});