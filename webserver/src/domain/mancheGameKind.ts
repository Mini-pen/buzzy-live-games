/**
 * * Game type of a manche, its icon and label. Shared by the server (tutorial choice, snapshot)
 *   and the client (icons). No runtime import from the pack schema, so the client bundle stays small.
 *   A pack round carries its own type; a QCM round also depends on the manche's answer mode,
 *   because the rules differ (and so does the tutorial).
 */

export type MancheGameKind =
  | "quiz"
  | "quiz_speed"
  | "quiz_everyone"
  | "audio_blind"
  | "progressive_guess"
  | "image_buzz"
  | "free_buzz"
  | "video"
  | "lexicon_list"
  | "lexicon_chain"
  | "lexicon_bac";

export interface GameKindMeta {
  icon: string;
  label: string;
}

// INCERTAIN: Jarvis, 2026-12-31, icônes et libellés des types de manche, à confirmer par Minipen
export const GAME_KIND_META: Record<MancheGameKind, GameKindMeta> = {
  quiz: { icon: "📝", label: "QCM" },
  quiz_speed: { icon: "⚡", label: "QCM · Rapidité" },
  quiz_everyone: { icon: "🙋", label: "QCM · Tout le monde répond" },
  audio_blind: { icon: "🎵", label: "Blind test" },
  progressive_guess: { icon: "🔍", label: "Indices progressifs" },
  image_buzz: { icon: "🖼️", label: "Images" },
  free_buzz: { icon: "🔔", label: "Buzz libre" },
  video: { icon: "🎬", label: "Vidéo" },
  lexicon_list: { icon: "✍️", label: "Le plus de mots" },
  lexicon_chain: { icon: "🥔", label: "Patate chaude" },
  lexicon_bac: { icon: "🔤", label: "Petit bac" },
};

/** * Manches that are not pack rounds (scripted media / pauses). */
export const NON_PACK_MANCHE_META: Record<string, GameKindMeta> = {
  youtube: { icon: "▶️", label: "YouTube" },
  direct_video: { icon: "🎬", label: "Vidéo" },
  iframe: { icon: "🌐", label: "Page web" },
  transition: { icon: "⏸️", label: "Transition" },
};

export function isMancheGameKind(value: unknown): value is MancheGameKind {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(GAME_KIND_META, value);
}

/** * Icon and label for a manche row: its game type when known, else its manche kind. */
export function mancheMeta(mancheKind: string, gameKind: string | null | undefined): GameKindMeta {
  if (isMancheGameKind(gameKind)) return GAME_KIND_META[gameKind];
  return NON_PACK_MANCHE_META[mancheKind] ?? { icon: "🎲", label: mancheKind };
}

type QuizMode = "speed" | "everyone" | null | undefined;

/** * Structural round type (pack schema union): `kind` first, then the field each kind owns. */
export function gameKindOfRound(round: unknown, quizMode?: QuizMode): MancheGameKind | null {
  if (typeof round !== "object" || round === null) return null;
  const r = round as { kind?: unknown; questions?: unknown; videoUrl?: unknown };
  if (r.kind === "audio_blind") return "audio_blind";
  if (r.kind === "progressive_guess") return "progressive_guess";
  if (r.kind === "image_buzz") return "image_buzz";
  if (r.kind === "free_buzz") return "free_buzz";
  if (r.kind === "lexicon_list") return "lexicon_list";
  if (r.kind === "lexicon_chain") return "lexicon_chain";
  if (r.kind === "lexicon_bac") return "lexicon_bac";
  if (typeof r.videoUrl === "string") return "video";
  if (Array.isArray(r.questions)) {
    if (quizMode === "speed") return "quiz_speed";
    if (quizMode === "everyone") return "quiz_everyone";
    return "quiz";
  }
  return null;
}

/** * Game type of a scripted manche, read from the pack round it plays. */
export function gameKindOfManche(
  manche: {
    kind: string;
    packBasename: string | null;
    savedRoundIndex: number;
    quizMode?: QuizMode;
  },
  packs: ReadonlyMap<string, { rounds: readonly unknown[] }>,
): MancheGameKind | null {
  if (manche.kind !== "pack_quiz" || manche.packBasename === null) return null;
  const pack = packs.get(manche.packBasename.replace(/\.json$/u, ""));
  if (pack === undefined || pack.rounds.length === 0) return null;
  const round = pack.rounds[manche.savedRoundIndex] ?? pack.rounds[0];
  return gameKindOfRound(round, manche.quizMode);
}
