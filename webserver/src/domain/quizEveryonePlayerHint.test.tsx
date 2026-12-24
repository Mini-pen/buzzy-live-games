// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import type { QuizPack } from "../games/pack.js";
import { partySnapshotWithGame } from "./partySnapshotPresenter.js";
import { releaseRenderedScreens, showPartyScreen } from "./renderPartyScreen.js";
import { PartyStore } from "./store.js";

const buzzCatalog: LoadedBuzzSoundCatalog = {
  defaultBuzzerKey: "good1",
  sounds: [
    { key: "good1", label: "Good", pool: "good", file: "buzzers/good1.mp3" },
    { key: "bad1", label: "Bad", pool: "bad", file: "buzzers/bad1.mp3" },
  ],
  byKey: new Map([
    ["good1", { key: "good1", label: "Good", pool: "good", file: "buzzers/good1.mp3" }],
    ["bad1", { key: "bad1", label: "Bad", pool: "bad", file: "buzzers/bad1.mp3" }],
  ]),
};

afterEach(async () => {
  await releaseRenderedScreens();
});

describe("message « Choisis d'abord une réponse ! » (§4.9)", () => {
  it("s'affiche en mode Tout le monde quand le joueur valide sans choix", async () => {
    vi.useFakeTimers();
    const store = new PartyStore(() => {}, buzzCatalog);
    const party = store.createParty({
      maxPlayers: null,
      maxTeams: null,
      closedAfterStart: false,
      allowRename: true,
      allowTeamChange: true,
    });
  const player = store.joinPlayer(party, "Alice", null, "base/kawaii_01_couettes.png", "good1");
    const pack: QuizPack = {
      id: "pack-hint",
      basename: "pack-hint",
      title: "Pack",
      rounds: [
        {
          title: "Manche",
          questions: [{ prompt: "Q", choices: ["A", "B"], correctIndex: 0, points: 1 }],
        },
      ],
    };
    const packs = new Map([[pack.basename, pack]]);
    store.hostAppendManche(party, {
      kind: "pack_quiz",
      title: pack.title,
      packBasename: pack.basename,
      iframeUrl: null,
      youtubeEmbedUrl: null,
      directVideoUrl: null,
      savedRoundIndex: 0,
      savedQuestionIndex: 0,
      transitionKind: null,
      transitionDurationMs: null,
    });
    const mancheId = party.mancheScript[0]!.id;
    store.adminSetMancheQuizMode(party, mancheId, "everyone", false);
    store.adminSetCountdownDuration(party, 0);
    party.buzzGraceWindowMs = 0;
    store.hostLaunchManche(party, mancheId, "normal", true, packs);
    store.adminSetBuzzOpen(party, true);

    const snap = partySnapshotWithGame(party, packs, "player");
    const phone = await showPartyScreen(`/party/${party.id}/play`, snap, player.id);
    const buzz = phone.querySelector("button.bz-buzz-btn");
    expect(buzz).not.toBeNull();
    buzz?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    const hint = phone.querySelector(".bz-quiz-choice-hint");
    expect(hint?.textContent).toBe("Choisis d'abord une réponse !");
  });
});