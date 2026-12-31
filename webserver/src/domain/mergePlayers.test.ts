import { describe, expect, it } from "vitest";

import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import { PartyStore } from "./store.js";
import type { Party, Player } from "./types.js";

/**
 * * A player who lost his token for good (dead phone) joins again under a new row.
 *   The host merges both rows: the most recent one survives (its token is the live one),
 *   points add up, pseudo and team come from whichever row the host picks.
 */
const sounds = [
  { key: "good1", label: "Good", file: "good/1.mp3", pool: "good" as const },
  { key: "bad1", label: "Bad", file: "bad/1.mp3", pool: "bad" as const },
];
const catalog: LoadedBuzzSoundCatalog = {
  sounds,
  byKey: new Map(sounds.map((s) => [s.key, s])),
  defaultBuzzerKey: "good1",
};

function setup(teams: boolean): { store: PartyStore; party: Party; events: unknown[] } {
  const events: unknown[] = [];
  const store = new PartyStore((_id, _party, meta) => events.push(meta), catalog);
  const party = store.createParty({
    maxPlayers: null,
    maxTeams: teams ? 3 : null,
    closedAfterStart: false,
    allowRename: true,
    allowTeamChange: true,
  });
  const add = (p: Partial<Player> & { id: string }): void => {
    party.players.set(p.id, {
      displayName: p.id,
      avatarKey: "base/a.png",
      buzzSoundKey: "good1",
      teamId: null,
      score: 0,
      joinedAt: 0,
      ...p,
    });
  };
  add({ id: "ancien", displayName: "Grand Duc", teamId: teams ? 1 : null, score: 12, joinedAt: 1000 });
  add({ id: "nouveau", displayName: "Grand Duc 2", teamId: teams ? 2 : null, score: 3, joinedAt: 5000 });
  add({ id: "autre", displayName: "Autre", score: 7, joinedAt: 2000 });
  return { store, party, events };
}

describe("fusion de deux joueurs (animateur)", () => {
  it("garde le plus récent, additionne les points, applique le pseudo et l'équipe choisis", () => {
    const { store, party, events } = setup(true);
    const res = store.adminMergePlayers(party, {
      playerIds: ["ancien", "nouveau"],
      displayNameFrom: "ancien",
      teamFrom: "nouveau",
    });
    expect(res).toEqual({ survivorId: "nouveau", removedId: "ancien" });
    expect(party.players.has("ancien")).toBe(false);
    expect(party.players.get("nouveau")).toMatchObject({ displayName: "Grand Duc", teamId: 2, score: 15 });
    expect(party.players.get("autre")?.score).toBe(7);
    expect(events).toContainEqual({ kind: "player_kicked", playerId: "ancien" });
  });

  it("l'ordre des deux sélecteurs ne change pas le survivant", () => {
    const { store, party } = setup(false);
    const res = store.adminMergePlayers(party, {
      playerIds: ["nouveau", "ancien"],
      displayNameFrom: "nouveau",
      teamFrom: "nouveau",
    });
    expect(res.survivorId).toBe("nouveau");
    expect(party.players.get("nouveau")).toMatchObject({ displayName: "Grand Duc 2", teamId: null, score: 15 });
  });

  it("transfère l'état de la question en cours sans doublon", () => {
    const { store, party } = setup(false);
    party.buzzOrder = ["ancien", "autre", "nouveau"];
    party.readyPlayers.add("ancien");
    party.quizPicksThisQuestion = new Map([["ancien", 2]]);
    party.quizHandPlayerId = "ancien";
    party.decidedBuzzWinnerId = "ancien";
    store.adminMergePlayers(party, { playerIds: ["ancien", "nouveau"], displayNameFrom: "nouveau", teamFrom: "nouveau" });
    expect(party.buzzOrder).toEqual(["nouveau", "autre"]);
    expect([...party.readyPlayers]).toEqual(["nouveau"]);
    expect(party.quizPicksThisQuestion.get("nouveau")).toBe(2);
    expect(party.quizPicksThisQuestion.has("ancien")).toBe(false);
    expect(party.quizHandPlayerId).toBe("nouveau");
    expect(party.decidedBuzzWinnerId).toBe("nouveau");
  });

  it("refuse deux fois le même joueur, un joueur absent, ou un pseudo venu d'un tiers", () => {
    const { store, party } = setup(false);
    const merge = (ids: [string, string], from = ids[0]) =>
      () => store.adminMergePlayers(party, { playerIds: ids, displayNameFrom: from, teamFrom: ids[1] });
    expect(merge(["ancien", "ancien"])).toThrow(/différents/);
    expect(merge(["ancien", "fantome"])).toThrow(/n'est plus dans la partie/);
    expect(merge(["ancien", "nouveau"], "autre")).toThrow(/un des deux joueurs/);
    expect(party.players.size).toBe(3);
  });
});
