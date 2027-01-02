/**
 * * Quiz pack model shared by the server and the browser.
 *   No `node:` import: the client bundle pulls this file in.
 *   Disk loading stays in `pack.ts`.
 */

import { z } from "zod";

/** * Skip huge JSON blobs (e.g. data exports) mistaken for quiz packs. */
export const MAX_QUIZ_PACK_JSON_BYTES = 520_000;

/** * HTTPS, localhost http, root-relative path, or `games/…` (normalized to `/games/…`). */
export const optionalPublicUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes(".."), {
    message: "PUBLIC_URL_REJECTED",
  })
  .refine((s) => !/^\s*javascript:/iu.test(s), {
    message: "PUBLIC_URL_REJECTED",
  })
  .refine(
    (s) =>
      s.startsWith("/") ||
      /^https:\/\/[^/\s]+/iu.test(s) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/\S+/iu.test(s) ||
      /^games\/[a-zA-Z0-9][a-zA-Z0-9_./@-]*$/u.test(s),
    {
      message: "PUBLIC_URL_REJECTED",
    },
  )
  .transform((s): string => (s.startsWith("games/") ? `/${s}` : s));

const questionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  choices: z.array(z.string()).min(2),
  correctIndex: z.number().int().nonnegative(),
  points: z.number().int().positive(),
  imageUrl: optionalPublicUrlSchema.optional(),
});

export const quizRoundSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    questions: z.array(questionSchema).min(1),
  })
  .strict();

/** * Classic video segment (`videoUrl`). No `kind` field (legacy packs). */
export const videoRoundSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    videoUrl: z.string().min(1),
  })
  .strict();

/** * Buzzer-only prompts; index is host-advanced, optional soft cap for player display. */
export const freeBuzzRoundSchema = z
  .object({
    kind: z.literal("free_buzz"),
    id: z.string().min(1),
    title: z.string().min(1),
    playerPrompt: z.string().min(1),
    plannedQuestionCount: z.number().int().positive().nullable().optional(),
  })
  .strict();

const imageBuzzSlideSchema = z.object({
  id: z.string().min(1),
  imageUrl: optionalPublicUrlSchema,
  /** * Optional caption; when absent the client shows a generic oral-answer hint. */
  prompt: z.string().min(1).optional(),
  /** * Points when the host validates a correct oral answer (default 1 if omitted). */
  points: z.number().int().positive().optional(),
});

/** * One image per step; players buzz and answer out loud (no on-screen choices). */
export const imageBuzzRoundSchema = z
  .object({
    kind: z.literal("image_buzz"),
    id: z.string().min(1),
    title: z.string().min(1),
    slides: z.array(imageBuzzSlideSchema).min(1),
  })
  .strict();

/** * Path suffix must look like an audio asset (streaming URLs without suffix may use localhost HTTP for dev). */
function pathnameEndsWithKnownAudioSuffix(pathWithoutQuery: string): boolean {
  const p = pathWithoutQuery.trim();
  return /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|webm)$/iu.test(p);
}

export const audioPublicUrlSchema = optionalPublicUrlSchema.superRefine((s, ctx) => {
  if (/^http:\/\/(localhost|127\.0\.0\.1)/iu.test(s)) return;
  const qIx = s.indexOf("?");
  const withoutQuery = qIx >= 0 ? s.slice(0, qIx) : s;
  let pathPortion = withoutQuery;
  try {
    if (!s.startsWith("/")) pathPortion = new URL(s).pathname;
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "AUDIO_PUBLIC_URL_REJECTED" });
    return;
  }
  if (!pathnameEndsWithKnownAudioSuffix(pathPortion)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "AUDIO_PUBLIC_URL_REJECTED" });
  }
});

const audioBlindTrackSchema = z.object({
  id: z.string().min(1),
  audioUrl: audioPublicUrlSchema,
  revealTitle: z.string().min(1),
  revealArtist: z.string().min(1).optional(),
});

export const audioBlindRoundSchema = z
  .object({
    kind: z.literal("audio_blind"),
    id: z.string().min(1),
    title: z.string().min(1),
    tracks: z.array(audioBlindTrackSchema).min(1),
  })
  .strict();

const progressiveGuessClueSchema = z
  .object({
    id: z.string().min(1).optional(),
    imageUrl: optionalPublicUrlSchema,
    points: z.number().int().positive(),
  })
  .strict();

const progressiveGuessRevealSchema = z
  .object({
    answer: z.string().min(1).max(200),
    imageUrl: optionalPublicUrlSchema,
  })
  .strict();

const progressiveGuessItemSchema = z
  .object({
    id: z.string().min(1),
    playerPrompt: z.string().min(1).max(480).optional(),
    clues: z.array(progressiveGuessClueSchema).min(2),
    reveal: progressiveGuessRevealSchema,
  })
  .strict();

/** * Succession d’images puis écran révélation (réponse figurant dans le JSON). */
export const progressiveGuessRoundSchema = z
  .object({
    kind: z.literal("progressive_guess"),
    id: z.string().min(1),
    title: z.string().min(1),
    items: z.array(progressiveGuessItemSchema).min(1),
  })
  .strict();

export type ProgressiveGuessRound = z.infer<typeof progressiveGuessRoundSchema>;
export type ProgressiveGuessItem = ProgressiveGuessRound["items"][number];

export function progressiveGuessTotalFlatSteps(round: ProgressiveGuessRound): number {
  return round.items.reduce((acc, it) => acc + it.clues.length + 1, 0);
}

export function progressiveGuessDecode(
  round: ProgressiveGuessRound,
  flatQi: number,
): { item: ProgressiveGuessItem; clueIndex: number | null } | null {
  let offset = 0;
  for (const item of round.items) {
    const span = item.clues.length + 1;
    const local = flatQi - offset;
    if (local >= 0 && local < span) {
      if (local < item.clues.length) return { item, clueIndex: local };
      return { item, clueIndex: null };
    }
    offset += span;
  }
  return null;
}

/**
 * * Lexicon (cahier des charges §4.11): tagged words shared by the lexicon rounds of a pack.
 *   `variants` are other accepted spellings (official names, old names, acronyms).
 */
const lexiconTagSchema = z
  .object({
    id: z.string().min(1).max(120),
    label: z.string().min(1).max(200),
    source: z.string().max(2000).optional(),
    note: z.string().max(2000).optional(),
  })
  .strict();

const lexiconEntrySchema = z
  .object({
    id: z.string().min(1).max(120),
    label: z.string().min(1).max(120),
    variants: z.array(z.string().min(1).max(160)).max(40).default([]),
    tags: z.array(z.string().min(1).max(120)).max(200).default([]),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const lexiconSchema = z
  .object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(200),
    referential: z.record(z.string(), z.unknown()).optional(),
    tags: z.array(lexiconTagSchema).max(2000).default([]),
    entries: z.array(lexiconEntrySchema).min(1).max(5000),
  })
  .strict();

/** * Valid answers of a lexicon round: entries having all of `all`, one of `any`, none of `none`. */
export const lexiconCriteriaSchema = z
  .object({
    all: z.array(z.string().min(1)).max(20).default([]),
    any: z.array(z.string().min(1)).max(20).default([]),
    none: z.array(z.string().min(1)).max(20).default([]),
  })
  .strict();

/** * « Le plus de mots » : everyone types as many valid words as possible before the timer ends. */
export const lexiconListRoundSchema = z
  .object({
    kind: z.literal("lexicon_list"),
    id: z.string().min(1),
    title: z.string().min(1),
    /** * Instruction shown to everyone, e.g. « Citez un maximum de pays d'Afrique ». */
    prompt: z.string().min(1).max(160),
    lexiconId: z.string().min(1),
    criteria: lexiconCriteriaSchema.default({ all: [], any: [], none: [] }),
    durationSec: z.number().int().min(10).max(600).default(90),
    scoring: z.enum(["rarity", "flat"]).default("rarity"),
    /** * Default of the manche setting (§4.11): small spelling mistakes accepted. */
    spellingTolerance: z.boolean().default(true),
  })
  .strict();

/**
 * * Patate chaude (§4.11, règles de Minipen du 02/01/2027): each player in turn types a new valid
 *   word before his time runs out; the last one still in the game wins.
 */
export const lexiconChainRoundSchema = z
  .object({
    kind: z.literal("lexicon_chain"),
    id: z.string().min(1),
    title: z.string().min(1),
    prompt: z.string().min(1).max(160),
    lexiconId: z.string().min(1),
    criteria: lexiconCriteriaSchema.default({ all: [], any: [], none: [] }),
    /** * Time per turn (5 s by default). */
    turnSec: z.number().int().min(2).max(60).default(5),
    /** * « Droit à l'erreur » : a wrong answer does not eliminate, the player keeps his time. */
    allowRetry: z.boolean().default(false),
    spellingTolerance: z.boolean().default(true),
  })
  .strict();

/** * Petit bac (§4.11): 2 to 6 columns, each its own lexicon and criteria; a drawn letter. */
export const lexiconBacColumnSchema = z
  .object({
    id: z.string().min(1).max(60),
    label: z.string().min(1).max(40),
    lexiconId: z.string().min(1),
    criteria: lexiconCriteriaSchema.default({ all: [], any: [], none: [] }),
  })
  .strict();

export const lexiconBacRoundSchema = z
  .object({
    kind: z.literal("lexicon_bac"),
    id: z.string().min(1),
    title: z.string().min(1),
    prompt: z.string().min(1).max(160).optional(),
    columns: z.array(lexiconBacColumnSchema).min(2).max(6),
    letterCount: z.number().int().min(1).max(10).default(3),
    durationSec: z.number().int().min(15).max(600).default(60),
    /** * « Stop ! » : time left once a player has filled every column. */
    stopSec: z.number().int().min(3).max(60).default(10),
    spellingTolerance: z.boolean().default(true),
  })
  .strict();

export const roundSchema = z.union([
  lexiconBacRoundSchema,
  lexiconListRoundSchema,
  lexiconChainRoundSchema,
  freeBuzzRoundSchema,
  imageBuzzRoundSchema,
  audioBlindRoundSchema,
  progressiveGuessRoundSchema,
  videoRoundSchema,
  quizRoundSchema,
]);

export type QuizRound = z.infer<typeof quizRoundSchema>;
export type VideoRound = z.infer<typeof videoRoundSchema>;
export type FreeBuzzRound = z.infer<typeof freeBuzzRoundSchema>;
export type ImageBuzzRound = z.infer<typeof imageBuzzRoundSchema>;
export type AudioBlindRound = z.infer<typeof audioBlindRoundSchema>;
export type LexiconListRound = z.infer<typeof lexiconListRoundSchema>;
export type LexiconChainRound = z.infer<typeof lexiconChainRoundSchema>;
export type LexiconBacRound = z.infer<typeof lexiconBacRoundSchema>;
export type Lexicon = z.infer<typeof lexiconSchema>;
export type LexiconCriteria = z.infer<typeof lexiconCriteriaSchema>;
export type PackRound = z.infer<typeof roundSchema>;
export type QuizQuestion = z.infer<typeof questionSchema>;

/** * Legacy video round: has `videoUrl` and no explicit `kind`. */
export function isVideoRound(r: PackRound): r is VideoRound {
  return "videoUrl" in r && !("kind" in r);
}

export function isFreeBuzzRound(r: PackRound): r is FreeBuzzRound {
  return (r as { kind?: string }).kind === "free_buzz";
}

export function isImageBuzzRound(r: PackRound): r is ImageBuzzRound {
  return (r as { kind?: string }).kind === "image_buzz";
}

export function isProgressiveGuessRound(r: PackRound): r is ProgressiveGuessRound {
  return (r as { kind?: string }).kind === "progressive_guess";
}

export function isLexiconListRound(r: PackRound): r is LexiconListRound {
  return (r as { kind?: string }).kind === "lexicon_list";
}

export function isLexiconChainRound(r: PackRound): r is LexiconChainRound {
  return (r as { kind?: string }).kind === "lexicon_chain";
}

export function isLexiconBacRound(r: PackRound): r is LexiconBacRound {
  return (r as { kind?: string }).kind === "lexicon_bac";
}

/** * Classic multi-choice quiz round (`questions` array, no explicit `kind`). */
export function isQuizRound(r: PackRound): r is QuizRound {
  return (
    !isVideoRound(r) &&
    !isFreeBuzzRound(r) &&
    !isImageBuzzRound(r) &&
    !isAudioBlindRound(r) &&
    !isProgressiveGuessRound(r) &&
    !isLexiconListRound(r) &&
    !isLexiconChainRound(r) &&
    !isLexiconBacRound(r)
  );
}

export function isAudioBlindRound(r: PackRound): r is AudioBlindRound {
  return (r as { kind?: string }).kind === "audio_blind";
}

export const quizPackSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  version: z.number().int().positive(),
  rounds: z.array(roundSchema).min(1),
  lexicons: z.array(lexiconSchema).max(20).optional(),
});

export type QuizPack = z.infer<typeof quizPackSchema>;

/** * Entry ids matching a lexicon round's criteria (its valid answers). */
export function lexiconValidEntryIds(lexicon: Lexicon, criteria: LexiconCriteria): Set<string> {
  const out = new Set<string>();
  for (const e of lexicon.entries) {
    const tags = new Set(e.tags);
    if (!criteria.all.every((t) => tags.has(t))) continue;
    if (criteria.any.length > 0 && !criteria.any.some((t) => tags.has(t))) continue;
    if (criteria.none.some((t) => tags.has(t))) continue;
    out.add(e.id);
  }
  return out;
}

export function validatePackInvariants(parsed: QuizPack): void {
  const lexicons = new Map((parsed.lexicons ?? []).map((l) => [l.id, l]));
  for (const lex of parsed.lexicons ?? []) {
    const ids = new Set<string>();
    for (const e of lex.entries) {
      if (ids.has(e.id)) throw new Error(`Lexique ${lex.id} : entrée ${e.id} en double`);
      ids.add(e.id);
    }
  }
  for (const r of parsed.rounds) {
    if (isLexiconBacRound(r)) {
      const ids = new Set<string>();
      for (const col of r.columns) {
        if (ids.has(col.id)) throw new Error(`Manche ${r.id} : colonne ${col.id} en double`);
        ids.add(col.id);
        const lex = lexicons.get(col.lexiconId);
        if (!lex) throw new Error(`Manche ${r.id}, colonne ${col.id} : lexique inconnu ${col.lexiconId}`);
        const known = new Set([...lex.tags.map((t) => t.id), ...lex.entries.flatMap((e) => e.tags)]);
        for (const t of [...col.criteria.all, ...col.criteria.any, ...col.criteria.none]) {
          if (!known.has(t)) throw new Error(`Manche ${r.id}, colonne ${col.id} : étiquette inconnue ${t}`);
        }
        if (lexiconValidEntryIds(lex, col.criteria).size === 0) {
          throw new Error(`Manche ${r.id}, colonne ${col.id} : aucune réponse valide`);
        }
      }
      continue;
    }
    if (isLexiconListRound(r) || isLexiconChainRound(r)) {
      const lex = lexicons.get(r.lexiconId);
      if (!lex) throw new Error(`Manche ${r.id} : lexique inconnu ${r.lexiconId}`);
      const known = new Set([...lex.tags.map((t) => t.id), ...lex.entries.flatMap((e) => e.tags)]);
      for (const t of [...r.criteria.all, ...r.criteria.any, ...r.criteria.none]) {
        if (!known.has(t)) throw new Error(`Manche ${r.id} : étiquette inconnue ${t}`);
      }
      if (lexiconValidEntryIds(lex, r.criteria).size === 0) {
        throw new Error(`Manche ${r.id} : aucune réponse valide pour ce critère`);
      }
      continue;
    }
    if (
      isVideoRound(r) ||
      isFreeBuzzRound(r) ||
      isImageBuzzRound(r) ||
      isAudioBlindRound(r) ||
      isProgressiveGuessRound(r)
    ) {
      continue;
    }
    if (!isQuizRound(r)) continue;
    for (const q of r.questions) {
      if (q.correctIndex >= q.choices.length) {
        throw new Error(`Question ${q.id}: correctIndex out of bounds`);
      }
    }
  }
}

