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
    ["good1", { key: "good1", label: "Good", pool: "good", file: "buzzers/bad1.mp3" }],
    ["bad1", { key: "bad1", label: "Bad", pool: "bad", file: "buzzers/bad1.mp3" }],
  ]),
};

afterEach(async () => {
  await releaseRenderedScreens();
});

describe("Prêt ? avec écran résultats QCM (§4.5 / §4.9)", () => {
  it("garde l'intermission et les marques prêt sur le téléphone", async () => {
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
    store.joinPlayer(party, "Bob", null, "base/animal_01_renard.png", "good1");
    const pack: QuizPack = {
      id: "pack-ready-q",
      basename: "pack-ready-q",
      title: "Pack",
      rounds: [
        {
          title: "Manche",
          questions: [
            { prompt: "Q1", choices: ["OK", "No"], correctIndex: 0, points: 2 },
            { prompt: "Q2", choices: ["A", "B"], correctIndex: 0, points: 2 },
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
    store.adminSetMancheQuizMode(party, mancheId, "speed", false);
    store.adminSetReadyCheckEnabled(party, true, pack);
    store.adminSetCountdownDuration(party, 0);
    store.adminSetNextQuestionCountdownSec(party, 0);
    party.buzzGraceWindowMs = 0;
    party.autoAdvanceQuizWhenAllBuzzed = false;
    store.hostLaunchManche(party, mancheId, "normal", true, packs);
    store.adminSetBuzzOpen(party, true);
    store.buzz(party, alice, Date.now());
    store.submitQuizAnswer(party, alice, 0, pack);
    store.adminAdvanceCue(party, pack);
    store.playerSetReady(party, alice, true);

    const snap = partySnapshotWithGame(party, packs, "player");
    expect(snap.quizIntermission?.winnerName).toBe("Alice");
    expect(snap.gameBoard?.kind).toBe("ready_hold");

    const phone = await showPartyScreen(`/party/${party.id}/play`, snap, alice);
    expect(phone.querySelector(".bz-quiz-intermission-winner")?.textContent).toBe("Alice");
    expect(phone.querySelector(".bz-ready-roster .bz-ready-mark.is-ready")).not.toBeNull();
    expect(phone.querySelector(".bz-ready-roster .bz-ready-mark.is-waiting")).not.toBeNull();
    expect(phone.textContent).not.toContain("Q2");
  });
});