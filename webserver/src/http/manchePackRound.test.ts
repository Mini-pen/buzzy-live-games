import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import type { AppConfig } from "../config.js";
import { PartyStore } from "../domain/store.js";
import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import type { QuizPack } from "../games/pack.js";
import { PackEditorStore } from "../games/packEditor.js";
import { ImportedPackStore } from "../games/zipPackImporter.js";
import { registerPartyRoutes } from "./routesParty.js";

/**
 * * A party manche plays ONE pack round and nothing advances to the next one, so before this fix
 *   rounds 2+ of a multi-round pack (e.g. mangas-animes-v1) could never be played.
 */
const sounds = [
  { key: "bz1", label: "Buzz 1", file: "buzzers/1.mp3", pool: "neutral" as const },
  { key: "good1", label: "Good", file: "good/1.mp3", pool: "good" as const },
  { key: "bad1", label: "Bad", file: "bad/1.mp3", pool: "bad" as const },
];
const buzzCatalog: LoadedBuzzSoundCatalog = {
  sounds,
  byKey: new Map(sounds.map((s) => [s.key, s])),
  defaultBuzzerKey: "bz1",
};

const config: AppConfig = {
  host: "127.0.0.1",
  port: 0,
  publicUrl: "http://127.0.0.1:3000",
  jwtSecret: "test-secret",
  basePath: "",
  partySweepMaxAgeMs: 60_000,
  partySweepIntervalMs: 60_000,
  gamesDir: "games",
  corsOrigin: false,
  maxZipPackBytes: 1024,
  maxEditorImageBytes: 1024,
  autoPlayQuestionDurationMs: 1000,
  autoPlayRoundDurationMs: 1000,
  autoPlayTransitionDurationMs: 1000,
  readyTimeoutMs: 1000,
};

const question = (id: string) => ({
  id,
  prompt: `Question ${id} ?`,
  choices: ["A", "B", "C", "D"],
  correctIndex: 0,
  points: 1,
});

const pack: QuizPack = {
  id: "trois-manches-v1",
  title: "Trois manches",
  version: 1,
  rounds: [
    { id: "r1", title: "Première", questions: [question("a-001"), question("a-002")] },
    { id: "r2", title: "Deuxième", questions: [question("b-001")] },
    { id: "r3", title: "Troisième", questions: [question("c-001"), question("c-002"), question("c-003")] },
  ],
};

async function withApp(run: (app: FastifyInstance, store: PartyStore) => Promise<void>): Promise<void> {
  const store = new PartyStore(() => {}, buzzCatalog);
  const app = Fastify({ logger: false });
  await registerPartyRoutes(app, {
    store,
    packs: new Map([["trois_manches", pack]]),
    importedPacks: new ImportedPackStore(),
    packEditor: new PackEditorStore(),
    config,
    buzzCatalog,
  });
  await app.ready();
  try {
    await run(app, store);
  } finally {
    await app.close();
  }
}

async function createParty(app: FastifyInstance): Promise<{ partyId: string; auth: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/parties",
    payload: { playersUnlimited: true, teamsUnlimited: true, closedAfterStart: false, allowRename: true, allowTeamChange: true },
  });
  expect(res.statusCode, res.body).toBe(201);
  const body = res.json<{ partyId: string; adminToken: string }>();
  return { partyId: body.partyId, auth: `Bearer ${body.adminToken}` };
}

describe("manche de partie · choix de la manche du pack", () => {
  it("/api/packs liste les manches de chaque pack", async () => {
    await withApp(async (app) => {
      const res = await app.inject({ method: "GET", url: "/api/packs" });
      const listed = res.json<{ packs: { id: string; rounds: unknown[] }[] }>();
      expect(listed.packs.find((p) => p.id === pack.id)?.rounds).toEqual([
        { title: "Première", itemCount: 2, gameKind: "quiz" },
        { title: "Deuxième", itemCount: 1, gameKind: "quiz" },
        { title: "Troisième", itemCount: 3, gameKind: "quiz" },
      ]);
    });
  });

  it("lance la manche du pack demandée, pas la première", async () => {
    await withApp(async (app, store) => {
      const { partyId, auth } = await createParty(app);
      for (const packRoundIndex of [0, 1, 2]) {
        const add = await app.inject({
          method: "POST",
          url: `/api/parties/${partyId}/host/manche/add`,
          headers: { authorization: auth },
          payload: { kind: "pack_quiz", title: `M${packRoundIndex}`, packBasename: "trois_manches", packRoundIndex },
        });
        expect(add.statusCode).toBe(200);
      }
      const party = store.get(partyId)!;
      expect(party.mancheScript.map((m) => m.savedRoundIndex)).toEqual([0, 1, 2]);

      const third = party.mancheScript[2]!;
      const launch = await app.inject({
        method: "POST",
        url: `/api/parties/${partyId}/host/manche/launch`,
        headers: { authorization: auth },
        payload: { id: third.id, mode: "normal", skipIntro: true },
      });
      expect(launch.statusCode).toBe(200);
      expect(party.currentRoundIndex).toBe(2);
    });
  });

  it("sans packRoundIndex, garde la première manche (comportement d'avant)", async () => {
    await withApp(async (app, store) => {
      const { partyId, auth } = await createParty(app);
      await app.inject({
        method: "POST",
        url: `/api/parties/${partyId}/host/manche/add`,
        headers: { authorization: auth },
        payload: { kind: "pack_quiz", title: "Tout", packBasename: "trois_manches" },
      });
      expect(store.get(partyId)!.mancheScript[0]?.savedRoundIndex).toBe(0);
    });
  });

  it("refuse une manche du pack qui n'existe pas", async () => {
    await withApp(async (app) => {
      const { partyId, auth } = await createParty(app);
      const res = await app.inject({
        method: "POST",
        url: `/api/parties/${partyId}/host/manche/add`,
        headers: { authorization: auth },
        payload: { kind: "pack_quiz", title: "Trop loin", packBasename: "trois_manches", packRoundIndex: 3 },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toBe("BAD_ROUND");
    });
  });
});

describe("option « reprise de partie » à la création", () => {
  it("est exposée aux joueurs quand elle est cochée, absente sinon", async () => {
    await withApp(async (app) => {
      const base = { playersUnlimited: true, teamsUnlimited: true, closedAfterStart: false, allowRename: true, allowTeamChange: true };
      for (const [payload, expected] of [
        [{ ...base, allowPlayerResume: true }, true],
        [{ ...base, allowPlayerResume: false }, false],
        [base, false],
      ] as const) {
        const created = await app.inject({ method: "POST", url: "/api/parties", payload });
        expect(created.statusCode).toBe(201);
        const { joinCode } = created.json<{ joinCode: string }>();
        const meta = await app.inject({ method: "GET", url: `/api/parties/meta-by-code/${joinCode}` });
        expect(meta.json<{ snapshot: { allowPlayerResume: boolean } }>().snapshot.allowPlayerResume).toBe(expected);
      }
    });
  });
});
