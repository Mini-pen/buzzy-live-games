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

/** * Petit bac de bout en bout par l'API (§4.11, critère d'acceptation 6). */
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
  id: "bac-test-v1",
  title: "Bac test",
  version: 1,
  lexicons: [
    {
      id: "pays",
      title: "Pays",
      tags: [{ id: "afrique", label: "Afrique" }, { id: "europe", label: "Europe" }],
      entries: [
        { id: "mali", label: "Mali", tags: ["afrique"] },
        { id: "maroc", label: "Maroc", tags: ["afrique"] },
        { id: "malte", label: "Malte", tags: ["europe"] },
        { id: "monaco", label: "Monaco", tags: ["europe"] },
      ],
    },
  ],
  rounds: [
    {
      kind: "lexicon_bac", id: "bac", title: "Petit bac", letterCount: 3, durationSec: 60,
      columns: [
        { id: "afr", label: "Afrique", lexiconId: "pays", criteria: { all: ["afrique"] } },
        { id: "eur", label: "Europe", lexiconId: "pays", criteria: { all: ["europe"] } },
      ],
    },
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

describe("petit bac par l'API", () => {
  it("lettre jouable, cases privées, Stop, arbitrage, points, exemple, fin", async () => {
    await withApp(async (app, store) => {
      const created = await app.inject({
        method: "POST", url: "/api/parties",
        payload: { playersUnlimited: true, teamsUnlimited: true, closedAfterStart: false, allowRename: true, allowTeamChange: true },
      });
      const { partyId, adminToken } = created.json<{ partyId: string; adminToken: string }>();
      const H = { authorization: `Bearer ${adminToken}` };
      const party = store.get(partyId)!;
      const tok: Record<string, string> = {};
      for (const name of ["Alice", "Bob"]) {
        const p = store.joinPlayer(party, name, undefined, undefined, undefined);
        tok[name] = app.jwt.sign({ pid: party.id, sub: p.id });
      }
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/manche/add`, headers: H,
        payload: { kind: "pack_quiz", title: "Bac", packBasename: "geo", packRoundIndex: 0 } });
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/manche/launch`, headers: H,
        payload: { id: party.mancheScript[0]!.id, mode: "normal", skipIntro: true } });
      expect((await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/bac-next`, headers: H })).statusCode).toBe(200);
      const st = party.lexiconBac!;
      // * Seule la lettre M est jouable dans les deux colonnes : une seule lettre tirée.
      expect(st.letters).toEqual(["M"]);
      const cell = (who: string, columnId: string, text: string) =>
        app.inject({ method: "POST", url: `/api/parties/${partyId}/me/lexicon/bac-cell`, headers: { authorization: `Bearer ${tok[who]}` }, payload: { columnId, text } });
      const stop = (who: string) => app.inject({ method: "POST", url: `/api/parties/${partyId}/me/lexicon/bac-stop`, headers: { authorization: `Bearer ${tok[who]}` } });
      expect((await cell("Alice", "afr", "Mali")).json<{ cell: { status: string } }>().cell.status).toBe("valid");
      expect((await stop("Alice")).statusCode).toBe(409);
      await cell("Alice", "eur", "Mordor");
      await cell("Bob", "afr", "Mali");
      expect((await stop("Alice")).statusCode).toBe(200);
      expect(st.stoppedBy).not.toBeNull();
      const live = await app.inject({ method: "GET", url: `/api/parties/${partyId}` });
      expect(JSON.stringify(live.json())).not.toContain("Mordor");
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/bac-end`, headers: H });
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/bac-decide`, headers: H, payload: { columnId: "eur", normalized: "mordor", accept: false } });
      const rev = await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/bac-reveal`, headers: H });
      const board = rev.json<{ gameBoard: { phase: string; results: { examples: Record<string, string> }[] } }>().gameBoard;
      expect(board.phase).toBe("over");
      expect(board.results[0]?.examples).toEqual({ eur: "Malte" });
      const scores = Object.fromEntries([...party.players.values()].map((p) => [p.displayName, p.score]));
      expect(scores).toEqual({ Alice: 1, Bob: 1 });
    });
  });
});
