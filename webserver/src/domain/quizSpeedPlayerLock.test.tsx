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

describe("verrouillage des choix en Rapidité (§4.9)", () => {
  it("n'offre pas de boutons de choix tant que le joueur n'a pas la main", async () => {
    vi.useFakeTimers();
    const store = new PartyStore(() => {}, buzzCatalog);
    const party = store.createParty({
      maxPlayers: null,
      maxTeams: null,
      closedAfterStart: false,
      allowRename: true,
      allowTeamChange: true,
    });
    const alice = store.joinPlayer(party, "Alice", null, "base/kawaii_01_couettes.png", "good1");
    const bob = store.joinPlayer(party, "Bob", null, "base/animal_01_renard.png", "good1");
    const pack: QuizPack = {
      id: "pack-lock",
      basename: "pack-lock",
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
    store.adminSetMancheQuizMode(party, mancheId, "speed", false);
    store.adminSetCountdownDuration(party, 0);
    party.buzzGraceWindowMs = 0;
    store.hostLaunchManche(party, mancheId, "normal", true, packs);
    store.adminSetBuzzOpen(party, true);
    store.buzz(party, alice.id, Date.now());
    store.buzz(party, bob.id, Date.now());

    const snapBob = partySnapshotWithGame(party, packs, "player");
    const bobScreen = await showPartyScreen(`/party/${party.id}/play`, snapBob, bob.id);
    expect(bobScreen.querySelector(".bz-qna-answers button")).toBeNull();

    const snapAlice = partySnapshotWithGame(party, packs, "player");
    const aliceScreen = await showPartyScreen(`/party/${party.id}/play`, snapAlice, alice.id);
    expect(aliceScreen.querySelectorAll(".bz-qna-answers button").length).toBe(2);
  });
});