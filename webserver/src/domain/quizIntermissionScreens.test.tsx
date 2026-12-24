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

function packTwoQuestions(): QuizPack {
  return {
    id: "pack-ui",
    basename: "pack-ui",
    title: "Pack",
    rounds: [
      {
        title: "Manche",
        questions: [
          { prompt: "Q1", choices: ["Verte", "Orange"], correctIndex: 0, points: 1 },
          { prompt: "Q2", choices: ["X", "Y"], correctIndex: 0, points: 1 },
        ],
      },
    ],
  };
}

afterEach(async () => {
  await releaseRenderedScreens();
});

describe("écran d'attente diffusion (§4.9)", () => {
  it("affiche le gagnant Rapidité et la bonne réponse sous le pseudo", async () => {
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
    const pack = packTwoQuestions();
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
    store.adminSetNextQuestionCountdownSec(party, 8);
    party.buzzGraceWindowMs = 0;
    party.autoAdvanceQuizWhenAllBuzzed = false;
    store.hostLaunchManche(party, mancheId, "normal", true, packs);
    store.adminSetBuzzOpen(party, true);
    store.buzz(party, alice, Date.now());
    store.submitQuizAnswer(party, alice, 0, pack);
    store.adminAdvanceCue(party, pack);

    const snap = partySnapshotWithGame(party, packs, "broadcast");
    const broadcast = await showPartyScreen(`/party/${party.id}/broadcast`, snap);
    expect(broadcast.querySelector(".bz-quiz-intermission-winner")?.textContent).toBe("Alice");
    expect(broadcast.querySelector(".bz-quiz-intermission-answer")?.textContent).toBe("Verte");
    expect(broadcast.querySelector(".bz-broadcast--with-sidebar")).not.toBeNull();
  });

  it("affiche l'histogramme orange/vert avec stats et le plus rapide au-dessus du vert", async () => {
    vi.useFakeTimers();
    const store = new PartyStore(() => {}, buzzCatalog);
    const party = store.createParty({
      maxPlayers: null,
      maxTeams: null,
      closedAfterStart: false,
      allowRename: true,
      allowTeamChange: true,
    });
    const alice = store.joinPlayer(party, "Zoé", null, "base/kawaii_01_couettes.png", "good1").id;
    const bob = store.joinPlayer(party, "Bob", null, "base/animal_01_renard.png", "good1").id;
    const pack = packTwoQuestions();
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
    store.adminSetMancheQuizMode(party, mancheId, "everyone", true);
    store.adminSetCountdownDuration(party, 0);
    store.adminSetNextQuestionCountdownSec(party, 8);
    party.buzzGraceWindowMs = 0;
    party.autoAdvanceQuizWhenAllBuzzed = false;
    store.hostLaunchManche(party, mancheId, "normal", true, packs);
    store.adminSetBuzzOpen(party, true);
    store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.buzz(party, bob, Date.now() + 4, { choiceIndex: 1, choicesLen: 2, quizMode: "everyone" });
    store.adminAdvanceCue(party, pack);

    const snap = partySnapshotWithGame(party, packs, "broadcast");
    const broadcast = await showPartyScreen(`/party/${party.id}/broadcast`, snap);
    const bars = broadcast.querySelectorAll(".bz-quiz-bar");
    expect(bars).toHaveLength(2);
    expect(broadcast.querySelector(".bz-quiz-bar--correct")).not.toBeNull();
    expect(broadcast.querySelector(".bz-quiz-bar--other")).not.toBeNull();
    expect(broadcast.textContent).toContain("50%");
    expect(broadcast.textContent).toContain("1 vote");
    expect(broadcast.querySelector(".bz-quiz-bar-fastest")?.textContent?.trim()).toBe("Zoé");
  });
});