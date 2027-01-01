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

/** * « Le plus de mots » de bout en bout par l'API (§4.11, critères d'acceptation 4 et 5). */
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
    { kind: "lexicon_list", id: "afrique", title: "L'Afrique", prompt: "Pays d'Afrique", lexiconId: "pays", criteria: { all: ["afrique"] }, durationSec: 30 },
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

describe("« Le plus de mots » par l'API", () => {
  it("chrono, mots privés, arbitrage groupé, points à la rareté, révélation", async () => {
    await withApp(async (app, store) => {
      const created = await app.inject({
        method: "POST", url: "/api/parties",
        payload: { playersUnlimited: true, teamsUnlimited: true, closedAfterStart: false, allowRename: true, allowTeamChange: true },
      });
      const { partyId, adminToken } = created.json<{ partyId: string; adminToken: string }>();
      const H = { authorization: `Bearer ${adminToken}` };
      const party = store.get(partyId)!;
      const tokens: Record<string, string> = {};
      for (const name of ["Alice", "Bob", "Chloé"]) {
        const p = store.joinPlayer(party, name, undefined, undefined, undefined);
        tokens[name] = app.jwt.sign({ pid: party.id, sub: p.id });
      }
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/manche/add`, headers: H,
        payload: { kind: "pack_quiz", title: "Afrique", packBasename: "geo", packRoundIndex: 0 } });
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/manche/launch`, headers: H,
        payload: { id: party.mancheScript[0]!.id, mode: "normal", skipIntro: true } });

      const send = (who: string, text: string) =>
        app.inject({ method: "POST", url: `/api/parties/${partyId}/me/lexicon/word`, headers: { authorization: `Bearer ${tokens[who]}` }, payload: { text } });
      expect((await send("Alice", "Mali")).statusCode).toBe(409); // chrono pas lancé

      expect((await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/start`, headers: H })).statusCode).toBe(200);
      const first = await send("Alice", "mali");
      expect(first.json<{ word: { status: string; label: string } }>().word).toMatchObject({ status: "valid", label: "Mali" });
      expect((await send("Alice", "Brezil")).json<{ word: { status: string } }>().word.status).toBe("off_criteria");
      await send("Bob", "Niger");
      await send("Alice", "Niger");
      for (const who of ["Alice", "Bob", "Chloé"]) await send(who, "Wakanda");

      // * Pendant le chrono : des compteurs, jamais les mots.
      const live = await app.inject({ method: "GET", url: `/api/parties/${partyId}` });
      const board = live.json<{ gameBoard: { kind: string; phase: string; counts: { valid: number }[] } }>().gameBoard;
      expect(board.kind).toBe("lexicon_list");
      expect(board.phase).toBe("playing");
      expect(JSON.stringify(live.json())).not.toContain("Niger");

      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/end`, headers: H });
      const host = await app.inject({ method: "GET", url: `/api/parties/${partyId}`, headers: H });
      const pending = host.json<{ gameBoard: { pending: { normalized: string; count: number }[] } }>().gameBoard.pending;
      expect(pending).toEqual([{ normalized: "wakanda", example: "Wakanda", count: 3 }]);
      await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/decide`, headers: H, payload: { normalized: "wakanda", accept: false } });

      const revealed = await app.inject({ method: "POST", url: `/api/parties/${partyId}/host/lexicon/reveal`, headers: H });
      const rb = revealed.json<{ gameBoard: { reveal: { missed: string[]; foundCount: number; totalValid: number } } }>().gameBoard;
      expect(rb.reveal.missed).toEqual(["Kenya"]);
      expect([rb.reveal.foundCount, rb.reveal.totalValid]).toEqual([2, 3]);
      const scores = Object.fromEntries([...party.players.values()].map((p) => [p.displayName, p.score]));
      expect(scores).toEqual({ Alice: 3 + 2, Bob: 2, Chloé: 0 });

      const mine = await app.inject({ method: "GET", url: `/api/parties/${partyId}/me/lexicon/words`, headers: { authorization: `Bearer ${tokens.Chloé}` } });
      expect(mine.json<{ words: { status: string; decision?: string }[] }>().words).toMatchObject([{ status: "unknown", decision: "refused" }]);
    });
  });
});
