import Fastify, { type FastifyInstance } from "fastify";
import fastifyJwt from "@fastify/jwt";
import { describe, expect, it } from "vitest";

import type { AppConfig } from "../config.js";
import { PartyStore } from "../domain/store.js";
import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import { quizPackSchema, validatePackInvariants, type QuizPack } from "../games/pack.js";
import { PackEditorStore } from "../games/packEditor.js";
import { ImportedPackStore } from "../games/zipPackImporter.js";
import { registerPartyRoutes } from "./routesParty.js";

/** * Patate chaude de bout en bout par l'API, avec la vraie minuterie de tour (§4.11). */
const sounds = [
  { key: "bz1", label: "Buzz", file: "buzzers/1.mp3", pool: "neutral" as const },
  { key: "good1", label: "Good", file: "good/1.mp3", pool: "good" as const },
  { key: "bad1", label: "Bad", file: "bad/1.mp3", pool: "bad" as const },
];
const buzzCatalog: LoadedBuzzSoundCatalog = { sounds, byKey: new Map(sounds.map((s) => [s.key, s])), defaultBuzzerKey: "bz1" };
const config: AppConfig = {
  host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1:3000", jwtSecret: "test-secret", basePath: "",
  partySweepMaxAgeMs: 60_000, partySweepIntervalMs: 60_000, gamesDir: "games", corsOrigin: false,
  maxZipPackBytes: 1024, maxEditorImageBytes: 1024, autoPlayQuestionDurationMs: 1000, autoPlayRoundDurationMs: 1000,
  autoPlayTransitionDurationMs: 1000, readyTimeoutMs: 1000,
};

const pack: QuizPack = quizPackSchema.parse({
  id: "geo-test-v1",
  title: "Géo test",
  version: 1,
  lexicons: [
    {
      id: "pays",
      title: "Pays",
      tags: [{ id: "afrique", label: "Afrique" }],
      entries: [
        { id: "mali", label: "Mali", tags: ["afrique"] },
        { id: "niger", label: "Niger", tags: ["afrique"] },
        { id: "kenya", label: "Kenya", tags: ["afrique"] },
        { id: "bresil", label: "Brésil" },
      ],
    },
  ],
  rounds: [
    { kind: "lexicon_chain", id: "patate", title: "Patate", prompt: "Pays d'Afrique", lexiconId: "pays", criteria: { all: ["afrique"] }, turnSec: 2 },
  ],
});
validatePackInvariants(pack);

async function withApp(run: (app: FastifyInstance, store: PartyStore) => Promise<void>): Promise<void> {
  const store = new PartyStore(() => {}, buzzCatalog);
  const app = Fastify({ logger: false });
  await app.register(fastifyJwt, { secret: config.jwtSecret });
  await registerPartyRoutes(app, {
    store, packs: new Map([["geo", pack]]), importedPacks: new ImportedPackStore(),
    packEditor: new PackEditorStore(), config, buzzCatalog,
  });
  await app.ready();
  try {
    await run(app, store);
  } finally {
    await app.close();
  }
}

describe("patate chaude par l'API", () => {
  it("tours, droit à l'erreur par manche, élimination au temps écoulé, vainqueur et points", async () => {
    await withApp(async (app, store) => {
      const created = await app.inject({
        method: "POST", url: "/api/parties",
        payload: { playersUnlimited: true, teamsUnlimited: true, closedAfterStart: false, allowRename: true, allowTeamChange: true },
      });
      const { partyId, adminToken } = created.json<{ partyId: string; adminToken: string }>();
      const H = { authorization: `Bearer ${adminToken}` };
      const party = store.get(partyId)!;
      const tok: Record<string, string> = {};
      const idOf: Record<string, string> = {};
      for (const name of ["Alice", "Bob", "Chloé"]) {
        const p = store.joinPlayer(party, name, undefined, undefined, undefined);
        tok[name] = app.jwt.sign({ pid: party.id, sub: p.id });
        idOf[p.id] = name;
      }
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/manche/add`, headers: H,
        payload: { kind: "pack_quiz", title: "Patate", packBasename: "geo", packRoundIndex: 0, chainAllowRetry: true, chainTurnSec: 2 } });
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/manche/launch`, headers: H,
        payload: { id: party.mancheScript[0]!.id, mode: "normal", skipIntro: true } });
      const start = await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/chain-start`, headers: H });
      expect(start.statusCode).toBe(200);
      const board = () => party.lexiconChain!;
      const current = () => idOf[board().currentPlayerId ?? ""]!;
      const send = (who: string, text: string) =>
        app.inject({ method: "POST", url: `/api/parties/${partyId}/me/lexicon/chain-word`, headers: { authorization: `Bearer ${tok[who]}` }, payload: { text } });

      const first = current();
      const other = ["Alice", "Bob", "Chloé"].find((n) => n !== first)!;
      expect((await send(other, "Mali")).statusCode).toBe(409); // pas son tour
      // * Droit à l'erreur activé pour cette manche : refus, il garde son temps.
      expect((await send(first, "Brésil")).json<{ attempt: { outcome: string } }>().attempt.outcome).toBe("rejected");
      expect(current()).toBe(first);
      expect((await send(first, "Mali")).json<{ attempt: { outcome: string } }>().attempt.outcome).toBe("accepted");
      const second = current();
      expect(second).not.toBe(first);
      // * Le deuxième ne répond pas : éliminé par la minuterie (2 s + 0,4 s de marge).
      await new Promise((r) => setTimeout(r, 2_700));
      expect(board().eliminated.map((e) => idOf[e.playerId])).toEqual([second]);
      const third = current();
      expect([first, second]).not.toContain(third);
      await send(third, "Niger");
      expect(current()).toBe(first);
      await new Promise((r) => setTimeout(r, 2_700));
      // * Plus qu'un joueur : fin, vainqueur, points ajoutés aux scores.
      expect(board().phase).toBe("over");
      expect(board().winners.map((w) => idOf[w])).toEqual([third]);
      const scores = Object.fromEntries([...party.players.values()].map((p) => [p.displayName, p.score]));
      expect(scores[first]).toBe(1);
      expect(scores[third]).toBe(1 + 5);
      expect(scores[second]).toBe(0);
      const snap = await app.inject({ method: "GET", url: `/api/parties/${partyId}` });
      expect(snap.json<{ gameBoard: { kind: string; said: { label: string }[] } }>().gameBoard).toMatchObject({
        kind: "lexicon_chain",
        said: [{ label: "Mali" }, { label: "Niger" }],
      });
    });
  }, 15_000);
});
