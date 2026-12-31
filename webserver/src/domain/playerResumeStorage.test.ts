import { describe, expect, it } from "vitest";

import {
  forgetPlayerToken,
  listPlayerTokenPartyIds,
  playerIdFromToken,
  playerTokenKey,
  readPlayerToken,
  rememberPlayerToken,
  resumablePlayerName,
  type TokenBucket,
} from "./playerResumeStorage.js";

class MemoryBucket implements TokenBucket {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** * Unsigned JWT-shaped token: only `sub` matters client-side. */
function tokenFor(sub: string): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256" })}.${b64({ pid: "p", sub })}.sig`;
}

const PARTY = "0E67053B-03E1-4622-AF86-59C1756BAA7F";

describe("reprise de partie joueur · stockage du jeton", () => {
  it("option active : le jeton survit à la fermeture de l'onglet (nouvelle session)", () => {
    const local = new MemoryBucket();
    rememberPlayerToken(new MemoryBucket(), local, PARTY, "tok-1", true);
    const newTab = new MemoryBucket();
    expect(readPlayerToken(newTab, local, PARTY)).toBe("tok-1");
    expect(newTab.getItem(playerTokenKey(PARTY))).toBe("tok-1");
  });

  it("option inactive : rien de durable, comme avant", () => {
    const local = new MemoryBucket();
    const session = new MemoryBucket();
    rememberPlayerToken(session, local, PARTY, "tok-1", false);
    expect(readPlayerToken(session, local, PARTY)).toBe("tok-1");
    expect(readPlayerToken(new MemoryBucket(), local, PARTY)).toBeNull();
  });

  it("option inactive : efface une ancienne copie durable de la même partie", () => {
    const local = new MemoryBucket();
    local.setItem(playerTokenKey(PARTY), "vieux");
    rememberPlayerToken(new MemoryBucket(), local, PARTY, "neuf", false);
    expect(local.length).toBe(0);
  });

  it("la copie de l'onglet passe avant la copie durable, et la casse de l'id est normalisée", () => {
    const local = new MemoryBucket();
    const session = new MemoryBucket();
    local.setItem(playerTokenKey(PARTY), "durable");
    session.setItem(`partygames:playerJwt:${PARTY}`, "onglet");
    expect(readPlayerToken(session, local, PARTY.toLowerCase())).toBe("onglet");
    expect(session.getItem(playerTokenKey(PARTY))).toBe("onglet");
    expect(session.length).toBe(1);
  });

  it("oublier un joueur l'efface partout ; la liste fusionne onglet et durable", () => {
    const local = new MemoryBucket();
    const session = new MemoryBucket();
    rememberPlayerToken(session, local, PARTY, "a", true);
    rememberPlayerToken(session, local, "autre-partie", "b", false);
    expect(listPlayerTokenPartyIds(session, local)).toEqual(["0e67053b-03e1-4622-af86-59c1756baa7f", "autre-partie"]);
    forgetPlayerToken(session, local, PARTY);
    expect(readPlayerToken(new MemoryBucket(), local, PARTY)).toBeNull();
    expect(listPlayerTokenPartyIds(session, local)).toEqual(["autre-partie"]);
  });

  it("sans localStorage, se replie sur l'onglet seul", () => {
    const session = new MemoryBucket();
    rememberPlayerToken(session, null, PARTY, "a", true);
    expect(readPlayerToken(session, null, PARTY)).toBe("a");
  });
});

describe("reprise de partie joueur · pseudo proposé", () => {
  const players = [
    { id: "p1", displayName: "Grand Duc" },
    { id: "p2", displayName: "Eladrielle" },
  ];

  it("retrouve le pseudo du joueur derrière le jeton", () => {
    expect(playerIdFromToken(tokenFor("p2"))).toBe("p2");
    expect(resumablePlayerName(tokenFor("p2"), players)).toBe("Eladrielle");
  });

  it("ne propose rien si le joueur n'est plus dans la partie ou si le jeton est illisible", () => {
    expect(resumablePlayerName(tokenFor("p9"), players)).toBeNull();
    expect(resumablePlayerName("pas-un-jwt", players)).toBeNull();
  });
});
