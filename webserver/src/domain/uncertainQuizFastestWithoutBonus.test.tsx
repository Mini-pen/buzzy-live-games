// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import type { QuizPack } from "../games/pack.js";
import { partySnapshotWithGame } from "./partySnapshotPresenter.js";
import { releaseRenderedScreens, showPartyScreen } from "./renderPartyScreen.js";
import { PartyStore } from "./store.js";

/**
 * * CHOIX INCERTAIN — pseudo « plus rapide » sur le diagramme quand le bonus +1 est désactivé (§4.9 point ouvert 4).
 *   Comportement actuel : le pseudo s'affiche dès qu'un validateur correct existe.
 */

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

describe("CHOIX INCERTAIN — pseudo le plus rapide sans bonus", () => {
  it("affiche quand même le pseudo au-dessus de la barre verte", async () => {
    vi.useFakeTimers();
    const store = new PartyStore(() => {}, buzzCatalog);
    const party = store.createParty({
      maxPlayers: null,
      maxTeams: null,
      closedAfterStart: false,
      allowRename: true,
      allowTeamChange: true,
    });
    const alice = store.joinPlayer(party, "Alice", null, "base/kawaii_01_couettes.png", "good1").id;
    const pack: QuizPack = {
      id: "p",
      basename: "p",
      title: "P",
      rounds: [
        {
          title: "M",
          questions: [
            { prompt: "Q", choices: ["Oui", "Non"], correctIndex: 0, points: 1 },
            { prompt: "Q2", choices: ["A", "B"], correctIndex: 0, points: 1 },
          ],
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
    store.adminSetNextQuestionCountdownSec(party, 5);
    party.buzzGraceWindowMs = 0;
    store.hostLaunchManche(party, mancheId, "normal", true, packs);
    store.adminSetBuzzOpen(party, true);
    store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.adminAdvanceCue(party, pack);
    const snap = partySnapshotWithGame(party, packs, "broadcast");
    const broadcast = await showPartyScreen(`/party/${party.id}/broadcast`, snap);
    expect(broadcast.querySelector(".bz-quiz-bar-fastest")?.textContent?.trim()).toBe("Alice");
  });
});