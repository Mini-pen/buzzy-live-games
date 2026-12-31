import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Dirent } from "node:fs";

import {
  MAX_QUIZ_PACK_JSON_BYTES,
  quizPackSchema,
  validatePackInvariants,
  type QuizPack,
} from "./packModel.js";

export * from "./packModel.js";

/** * Parses and validates a quiz JSON pack from disk. */
export async function loadQuizPackPath(absPath: string): Promise<QuizPack> {
  const raw = await readFile(absPath, "utf8");
  const json: unknown = JSON.parse(raw);
  const parsed = quizPackSchema.parse(json);
  validatePackInvariants(parsed);
  return parsed;
}

/** * Loads `basename` relative to packsDir (`foo` → `foo.json`; subfolders allowed). */
export async function loadQuizPackFile(packsDir: string, basename: string): Promise<QuizPack> {
  const normalized = basename.replace(/\\/gu, "/").replace(/^\//u, "").replace(/\.json$/iu, "");
  const filePath = path.join(packsDir, `${normalized}.json`);
  return loadQuizPackPath(filePath);
}

async function listJsonPackAbsolutePaths(dir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(inner: string): Promise<void> {
    let dirents: Dirent[];
    try {
      dirents = await readdir(inner, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      const full = path.join(inner, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) results.push(full);
    }
  }

  await walk(dir);
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

/**
 * * Problem found while indexing `games/`: a file that looks like a pack (object with a `rounds`
 *   array) but fails validation, or two packs sharing the same `id`. Other JSON (sound catalogue…)
 *   is not a pack and is never reported.
 */
export interface DiskPackIssue {
  kind: "invalid_pack" | "too_large" | "duplicate_id";
  /** * Path relative to `packsDir`, with `/` separators. */
  file: string;
  message: string;
}

function looksLikeQuizPack(json: unknown): boolean {
  return (
    typeof json === "object" &&
    json !== null &&
    !Array.isArray(json) &&
    Array.isArray((json as { rounds?: unknown }).rounds)
  );
}

function issueMessage(err: unknown): string {
  if (err instanceof Error && Array.isArray((err as { issues?: unknown }).issues)) {
    const issues = (err as unknown as { issues: { path?: unknown[]; message?: string }[] }).issues;
    return issues
      .slice(0, 5)
      .map((i) => `${(i.path ?? []).join(".") || "(racine)"} : ${i.message ?? "invalide"}`)
      .join(" ; ");
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * * Indexes packs by path relative to `packsDir` without `.json` (e.g. `guess_by_color/quiz_with_images`).
 *   Invalid packs are still skipped (the server must start), but `onIssue` lets the caller report
 *   them instead of losing them silently.
 */
export async function scanQuizPacks(
  packsDir: string,
  onIssue?: (issue: DiskPackIssue) => void,
): Promise<Map<string, QuizPack>> {
  const paths = await listJsonPackAbsolutePaths(packsDir);
  const out = new Map<string, QuizPack>();
  const report = (issue: DiskPackIssue): void => onIssue?.(issue);
  await Promise.all(
    paths.map(async (filePath): Promise<void> => {
      const rel = path.relative(packsDir, filePath).replace(/\\/gu, "/");
      let byteSize = 0;
      try {
        const st = await stat(filePath);
        if (!st.isFile()) return;
        byteSize = st.size;
      } catch {
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(await readFile(filePath, "utf8"));
      } catch (err) {
        report({ kind: "invalid_pack", file: rel, message: `JSON illisible : ${issueMessage(err)}` });
        return;
      }
      // * Sound catalogue, image banks and other non-pack JSON are not packs: never reported.
      if (!looksLikeQuizPack(json)) return;
      if (byteSize > MAX_QUIZ_PACK_JSON_BYTES) {
        report({
          kind: "too_large",
          file: rel,
          message: `${byteSize} octets (max ${MAX_QUIZ_PACK_JSON_BYTES})`,
        });
        return;
      }

      try {
        const pack = quizPackSchema.parse(json);
        validatePackInvariants(pack);
        out.set(rel.replace(/\.json$/iu, ""), pack);
      } catch (err) {
        report({ kind: "invalid_pack", file: rel, message: issueMessage(err) });
      }
    }),
  );

  const filesById = new Map<string, string[]>();
  for (const [key, pack] of out) {
    filesById.set(pack.id, [...(filesById.get(pack.id) ?? []), `${key}.json`]);
  }
  for (const [id, files] of filesById) {
    if (files.length > 1) {
      const sorted = [...files].sort((a, b) => a.localeCompare(b));
      report({
        kind: "duplicate_id",
        file: sorted[0] ?? "",
        message: `id « ${id} » partagé par ${sorted.join(", ")}`,
      });
    }
  }
  return out;
}
