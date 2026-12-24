import { describe, expect, it } from "vitest";

import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import type { QuizPack } from "../games/pack.js";
import { partySnapshotWithGame } from "./partySnapshotPresenter.js";
import { PartyStore } from "./store.js";
import type { Party } from "./types.js";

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

function twoQuestionPack(): QuizPack {
  return {
    id: "pack-cdc",
    basename: "pack-cdc",
    title: "Pack CDC",
    rounds: [
      {
        title: "Manche",
        questions: [
          { prompt: "Q1", choices: ["Bonne", "Fausse"], correctIndex: 0, points: 5 },
          { prompt: "Q2", choices: ["A2", "B2"], correctIndex: 1, points: 5 },
        ],
      },
    ],
  };
}

interface Launched {
  store: PartyStore;
  party: Party;
  pack: QuizPack;
  packs: Map<string, QuizPack>;
  mancheId: string;
  alice: string;
  bob: string;
}

function launchQuizManche(
  quizMode: "speed" | "everyone",
  speedBonusEnabled: boolean,
  opts?: { ready?: boolean },
): Launched {
  const store = new PartyStore(() => {}, buzzCatalog);
  const party = store.createParty({
    maxPlayers: null,
    maxTeams: null,
    closedAfterStart: false,
    allowRename: true,
    allowTeamChange: true,
  });
  const alice = store.joinPlayer(party, "Alice", null, "base/kawaii_01_couettes.png", "good1").id;
  const bob = store.joinPlayer(party, "Bob", null, "base/animal_01_renard.png", "good1").id;
  const pack = twoQuestionPack();
  const packs = new Map<string, QuizPack>([[pack.basename, pack]]);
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
  store.adminSetMancheQuizMode(party, mancheId, quizMode, speedBonusEnabled);
  store.adminSetCountdownDuration(party, 0);
  store.adminSetNextQuestionCountdownSec(party, 0);
  if (opts?.ready === true) {
    store.adminSetReadyCheckEnabled(party, true, pack);
  }
  party.autoAdvanceQuizWhenAllBuzzed = false;
  party.buzzGraceWindowMs = 0;
  store.hostLaunchManche(party, mancheId, "normal", true, packs);
  store.adminSetBuzzOpen(party, true);
  return { store, party, pack, packs, mancheId, alice, bob };
}

describe("mode Rapidité — main et file buzzOrder (§4.9)", () => {
  it("ne laisse répondre que le joueur qui a la main, puis passe la main après une erreur", () => {
    const { store, party, pack, alice, bob } = launchQuizManche("speed", false);
    store.buzz(party, alice, Date.now());
    store.buzz(party, bob, Date.now());
    expect(party.buzzOrder).toEqual([alice, bob]);
    expect(party.quizHandPlayerId).toBe(alice);

    try {
      store.submitQuizAnswer(party, bob, 0, pack);
      throw new Error("expected QUIZ_NO_HAND");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("QUIZ_NO_HAND");
    }

    store.submitQuizAnswer(party, alice, 1, pack);
    expect(party.quizLockedOutPlayerIds?.has(alice)).toBe(true);
    expect(party.quizHandPlayerId).toBe(bob);

    try {
      store.buzz(party, alice, Date.now());
      throw new Error("expected QUIZ_LOCKED_OUT");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("QUIZ_LOCKED_OUT");
    }

    store.submitQuizAnswer(party, bob, 0, pack);
    expect(party.quizSpeedWinnerId).toBe(bob);
    expect(party.players.get(bob)?.score).toBe(5);
  });

  it("enregistre le buzz sans figer un choix QCM avant la réponse en Rapidité", () => {
    const { store, party, alice } = launchQuizManche("speed", false);
    store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "speed" });
    expect(party.buzzOrder).toEqual([alice]);
    expect(party.quizPicksThisQuestion?.has(alice)).not.toBe(true);
    expect(party.buzzQuizGuess.has(alice)).not.toBe(true);
  });
});

describe("mode Tout le monde répond — validations et bonus (§4.9)", () => {
  it("exige un choix avant de valider", () => {
    const { store, party, alice } = launchQuizManche("everyone", false);
    try {
      store.buzz(party, alice, Date.now(), { quizMode: "everyone", choicesLen: 2 });
      throw new Error("expected QUIZ_CHOICE_REQUIRED");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("QUIZ_CHOICE_REQUIRED");
    }
  });

  it("refuse une seconde validation par joueur", () => {
    const { store, party, alice } = launchQuizManche("everyone", false);
    store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    try {
      store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
      throw new Error("expected QUIZ_ALREADY_VALIDATED");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("QUIZ_ALREADY_VALIDATED");
    }
  });

  it("attribue le +1 au premier bon validateur quand le bonus est actif", () => {
    const { store, party, pack, alice, bob } = launchQuizManche("everyone", true);
    store.buzz(party, alice, Date.now(), { choiceIndex: 1, choicesLen: 2, quizMode: "everyone" });
    store.buzz(party, bob, Date.now() + 5, { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.scoreEveryoneQuizIfNeeded(party, pack);
    expect(party.players.get(alice)?.score).toBe(0);
    expect(party.players.get(bob)?.score).toBe(6);
  });

  it("n'ajoute pas de +1 quand le bonus est désactivé", () => {
    const { store, party, pack, alice, bob } = launchQuizManche("everyone", false);
    store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.buzz(party, bob, Date.now() + 5, { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.scoreEveryoneQuizIfNeeded(party, pack);
    expect(party.players.get(alice)?.score).toBe(5);
    expect(party.players.get(bob)?.score).toBe(5);
  });

  it("donne le +1 au premier bon si le premier validateur avait tort", () => {
    const { store, party, pack, alice, bob } = launchQuizManche("everyone", true);
    store.buzz(party, alice, Date.now(), { choiceIndex: 1, choicesLen: 2, quizMode: "everyone" });
    store.buzz(party, bob, Date.now() + 2, { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.scoreEveryoneQuizIfNeeded(party, pack);
    expect(party.players.get(bob)?.score).toBe(6);
  });
});

describe("écran d'attente snapshot (§4.9 / §4.5)", () => {
  it("expose l'intermission Rapidité avec gagnant et bonne réponse pendant le Prêt ?", () => {
    const { store, party, pack, packs, alice } = launchQuizManche("speed", false, { ready: true });
    store.buzz(party, alice, Date.now());
    store.submitQuizAnswer(party, alice, 0, pack);
    store.adminAdvanceCue(party, pack);
    expect(party.readyPhaseStartedAt).not.toBeNull();
    const snap = partySnapshotWithGame(party, packs, "broadcast");
    expect(snap.gameBoard?.kind).toBe("ready_hold");
    expect(snap.quizIntermission?.mode).toBe("speed");
    expect(snap.quizIntermission?.winnerName).toBe("Alice");
    expect(snap.quizIntermission?.correctAnswerLabel).toBe("Bonne");
  });

  it("expose l'histogramme Tout le monde avec pourcentages et plus rapide", () => {
    const { store, party, pack, packs, alice, bob } = launchQuizManche("everyone", true);
    store.buzz(party, alice, Date.now(), { choiceIndex: 0, choicesLen: 2, quizMode: "everyone" });
    store.buzz(party, bob, Date.now() + 3, { choiceIndex: 1, choicesLen: 2, quizMode: "everyone" });
    store.adminAdvanceCue(party, pack);
    const snap = partySnapshotWithGame(party, packs, "broadcast");
    expect(snap.quizIntermission?.mode).toBe("everyone");
    expect(snap.quizIntermission?.fastestCorrectName).toBe("Alice");
    expect(snap.quizIntermission?.bars).toHaveLength(2);
    expect(snap.quizIntermission?.bars[0]).toMatchObject({ votes: 1, percent: 50, correct: true });
    expect(snap.quizIntermission?.bars[1]).toMatchObject({ votes: 1, percent: 50, correct: false });
  });

  it("publie le même mode QCM sur tout le snapshot joueur", () => {
    const { store, party, packs, alice } = launchQuizManche("speed", false);
    expect(party.mancheScript[0]?.quizMode).toBe("speed");
    store.buzz(party, alice, Date.now());
    const snap = partySnapshotWithGame(party, packs, "player");
    expect(snap.quizAnswerMode).toBe("speed");
  });
});

describe("configuration manche QCM", () => {
  it("écrit mode et bonus sur l'entrée du mancheScript", () => {
    const store = new PartyStore(() => {}, buzzCatalog);
    const party = store.createParty({
      maxPlayers: null,
      maxTeams: null,
      closedAfterStart: false,
      allowRename: true,
      allowTeamChange: true,
    });
    store.hostAppendManche(party, {
      kind: "pack_quiz",
      title: "Quiz",
      packBasename: "pack-cdc",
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
    expect(party.mancheScript[0]?.quizMode).toBe("everyone");
    expect(party.mancheScript[0]?.speedBonusEnabled).toBe(true);
    store.adminSetMancheQuizMode(party, mancheId, "speed", true);
    expect(party.mancheScript[0]?.quizMode).toBe("speed");
    expect(party.mancheScript[0]?.speedBonusEnabled).toBe(false);
  });
});