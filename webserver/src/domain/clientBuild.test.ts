import { describe, expect, it } from "vitest";

import { buildIdFromIndexHtml, buildIdFromScriptSources, isNewBuildAvailable } from "./clientBuild.js";

describe("version du client", () => {
  it("lit l'identifiant de build dans index.html et dans le script de la page", () => {
    const html = '<script type="module" crossorigin src="/buzzy-live-games/assets/index-DID0P0-Q.js"></script>';
    expect(buildIdFromIndexHtml(html)).toBe("index-DID0P0-Q.js");
    expect(buildIdFromScriptSources(["https://x/y.js", "https://h/buzzy-live-games/assets/index-DID0P0-Q.js"])).toBe(
      "index-DID0P0-Q.js",
    );
    expect(buildIdFromIndexHtml("<html></html>")).toBeNull();
  });

  it("ne propose de recharger que si les deux versions sont connues et différentes", () => {
    expect(isNewBuildAvailable("index-A.js", "index-B.js")).toBe(true);
    expect(isNewBuildAvailable("index-A.js", "index-A.js")).toBe(false);
    expect(isNewBuildAvailable(null, "index-B.js")).toBe(false);
    expect(isNewBuildAvailable("index-A.js", null)).toBe(false);
  });
});
