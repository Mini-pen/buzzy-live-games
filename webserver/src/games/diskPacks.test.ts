import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

import { collectQuizTextLimitIssues } from "../domain/quizTextLimits.js";
import { isQuizRound, scanQuizPacks, type DiskPackIssue } from "./pack.js";

/**
 * * Packs dropped into `games/` skip the ZIP importer, so nothing checked them:
 *   an invalid file just disappeared at startup. These tests are the gate for
 *   anything committed to the repository.
 */
const REPO_GAMES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "games");

/**
 * * Known files the schema cannot read yet. Listed on purpose so that any NEW invalid pack fails.
 *   INCERTAIN: Jarvis, 2026-12-31, CultureG_quizz = 121 questions ouvertes (`answer`, sans `choices`) :
 *   aucun type de manche ne les lit, donc le pack n'apparaît pas sur le site. À trancher par Minipen.
 */
const KNOWN_UNREADABLE = new Set(["CultureG_quizz.json"]);

describe("packs du dépôt (games/)", () => {
  test("chaque fichier qui ressemble à un pack est valide et les id sont uniques", async () => {
    const issues: DiskPackIssue[] = [];
    const packs = await scanQuizPacks(REPO_GAMES_DIR, (issue) => issues.push(issue));
    const unexpected = issues.filter((i) => !(i.kind === "invalid_pack" && KNOWN_UNREADABLE.has(i.file)));
    expect(unexpected).toEqual([]);
    expect(packs.size).toBeGreaterThan(0);
  });

  test("les QCM respectent les limites de texte du serveur", async () => {
    const packs = await scanQuizPacks(REPO_GAMES_DIR);
    const problems: string[] = [];
    for (const [key, pack] of packs) {
      if (!pack.rounds.some(isQuizRound)) continue;
      for (const issue of collectQuizTextLimitIssues(pack)) problems.push(`${key} : ${issue.message}`);
    }
    expect(problems).toEqual([]);
  });

  test("le pack mangas-animes-v1 est indexé avec ses 9 manches de 12 questions", async () => {
    const packs = await scanQuizPacks(REPO_GAMES_DIR);
    const pack = [...packs.values()].find((p) => p.id === "mangas-animes-v1");
    expect(pack?.rounds).toHaveLength(9);
    for (const round of pack!.rounds) {
      if (!isQuizRound(round)) throw new Error(`manche ${round.id} : pas un QCM`);
      expect(round.questions).toHaveLength(12);
    }
  });
});

describe("scanQuizPacks · signalement des packs écartés", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const pack = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: id,
    version: 1,
    rounds: [
      {
        id: "r",
        title: "R",
        questions: [{ id: "q1", prompt: "Q ?", choices: ["A", "B"], correctIndex: 0, points: 1, ...extra }],
      },
    ],
  });

  test("signale un pack invalide, un JSON illisible et un id en double, ignore le reste", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "packs-"));
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "ok.json"), JSON.stringify(pack("same")));
    await writeFile(path.join(dir, "sub", "copy.json"), JSON.stringify(pack("same")));
    await writeFile(path.join(dir, "bad.json"), JSON.stringify(pack("bad", { correctIndex: -1 })));
    await writeFile(path.join(dir, "broken.json"), "{ pas du json");
    await writeFile(path.join(dir, "catalog.json"), JSON.stringify({ sounds: [] }));
    await writeFile(path.join(dir, "images.json"), JSON.stringify({ a001: { b64: "x".repeat(600_000) } }));

    const issues: DiskPackIssue[] = [];
    const packs = await scanQuizPacks(dir, (i) => issues.push(i));

    expect([...packs.keys()].sort()).toEqual(["ok", "sub/copy"]);
    const summary = issues.map((i) => `${i.kind} ${i.file}`).sort();
    expect(summary).toEqual(["duplicate_id ok.json", "invalid_pack bad.json", "invalid_pack broken.json"]);
    expect(issues.find((i) => i.file === "bad.json")?.message).toContain("correctIndex");
  });

  test("sans callback, le comportement reste celui d'avant (packs invalides ignorés)", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "packs-"));
    await writeFile(path.join(dir, "bad.json"), JSON.stringify(pack("bad", { choices: [] })));
    await expect(scanQuizPacks(dir)).resolves.toEqual(new Map());
  });
});
