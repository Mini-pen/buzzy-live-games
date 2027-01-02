import { gameKindOfManche, type MancheGameKind } from "./mancheGameKind.js";
import { pendingLexiconArbitrations } from "./lexiconListRound.js";
import { currentBacLetter, pendingBacArbitrations } from "./lexiconBacRound.js";
import type { LexiconBacRound, LexiconChainRound, LexiconListRound, PackRound, QuizPack } from "../games/pack.js";
import {
  isLexiconListRound,
  isLexiconChainRound,
  isLexiconBacRound,
  lexiconValidEntryIds,
  isAudioBlindRound,
  isFreeBuzzRound,
  isImageBuzzRound,
  isProgressiveGuessRound,
  isQuizRound,
  isVideoRound,
  progressiveGuessDecode,
} from "../games/pack.js";
import { withBasePath } from "../basePath.js";
import { canonicalYoutubeEmbedIframeSrc } from "./youtubeEmbed.js";
import { visibleBuzzGapMs } from "./broadcastDisplay.js";
import { buildManchePodium } from "./manchePodium.js";
import { publicSnapshotForParty } from "./partyLogic.js";
import {
  isQuestionRevealed,
  readyPhaseHidesQuestion,
  shouldWithholdNextQuestion,
} from "./questionReveal.js";
import { resolveQuizAnswerMode, resolveSpeedBonusEnabled } from "./quizAnswerMode.js";
import type {
  Party,
  PartyGameBoardAudioBlind,
  PartyGameBoardLexiconBac,
  PartyGameBoardLexiconChain,
  PartyGameBoardLexiconList,
  PartyGameBoardQuiz,
  PartyGameBoardReadyHold,
  PartyGameBoardSurface,
  PartyPublicSnapshot,
} from "./types.js";

function deriveBuzzQuizQueueDetail(
  party: Party,
  board: PartyGameBoardSurface | null,
): PartyPublicSnapshot["buzzQuizQueueDetail"] {
  if (board === null || board.kind !== "quiz") return undefined;
  const ci = board.correctChoiceIndex;
  if (typeof ci !== "number" || ci < 0 || ci >= board.choices.length) return undefined;
  return party.buzzOrder.map((playerId) => {
    const rawIx = party.buzzQuizGuess.get(playerId);
    const choiceIndex =
      typeof rawIx === "number" &&
      rawIx >= 0 &&
      rawIx < board.choices.length
        ? rawIx
        : -1;
    const letter = choiceIndex >= 0 ? String.fromCharCode(65 + choiceIndex) : "?";
    const choiceLabel = choiceIndex >= 0 ? board.choices[choiceIndex]! : "—";
    const correct = choiceIndex === ci;
    return {
      playerId,
      choiceIndex,
      letter,
      choiceLabel,
      correct,
    };
  });
}

/** * Finds a scanned pack whose `QuizPack.id` matches `party.loadedPackId`. */
export function quizPackFromLoadedId(
  packs: Map<string, QuizPack>,
  loadedId: string | null,
): QuizPack | null {
  if (loadedId === null || loadedId === "") return null;
  for (const pack of packs.values()) {
    if (pack.id === loadedId) return pack;
  }
  return null;
}

/** * Editor lookup: the map key (disk basename or imported id), then `QuizPack.id`. */
export function findPackByKeyOrId(packs: Map<string, QuizPack>, key: string): QuizPack | null {
  if (key === "") return null;
  const direct = packs.get(key);
  if (direct !== undefined) return direct;
  return quizPackFromLoadedId(packs, key);
}

function questionCountForRound(round: PackRound | undefined): number {
  if (round === undefined) return 1;
  if (isQuizRound(round)) return Math.max(1, round.questions.length);
  if (isAudioBlindRound(round)) return Math.max(1, round.tracks.length);
  if (isImageBuzzRound(round)) return Math.max(1, round.slides.length);
  return 1;
}

function deriveLexiconBacBoard(
  party: Party,
  pack: QuizPack,
  round: LexiconBacRound,
  ri: number,
  audience: "player" | "host",
): PartyGameBoardLexiconBac {
  const key = `${party.activeMancheId ?? ""}:${ri}`;
  const st = party.lexiconBac?.key === key ? party.lexiconBac : null;
  const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
  const board: PartyGameBoardLexiconBac = {
    kind: "lexicon_bac",
    packTitle: pack.title,
    roundIndex: ri,
    roundTitle: round.title,
    roundNumberHuman: ri + 1,
    prompt: round.prompt ?? null,
    columns: round.columns.map((c) => ({ id: c.id, label: c.label })),
    phase: st?.phase ?? "ready",
    letter: st ? currentBacLetter(st) : null,
    letterNumber: st && st.letters.length > 0 ? st.letterIndex + 1 : 0,
    letterCount: st && st.letters.length > 0 ? st.letters.length : round.letterCount,
    durationSec: round.durationSec,
    startedAt: st?.startedAt ?? null,
    endsAt: st?.endsAt ?? null,
    stopSec: round.stopSec,
    stoppedBy: st?.stoppedBy ?? null,
    spellingTolerance: typeof item?.spellingTolerance === "boolean" ? item.spellingTolerance : round.spellingTolerance,
    filled: [...party.players.keys()].map((playerId) => ({ playerId, filled: st?.answers.get(playerId)?.size ?? 0 })),
    results: st?.results ?? [],
    points: [...(st?.points ?? new Map<string, number>())].map(([playerId, points]) => ({ playerId, points })),
  };
  if (audience === "host" && st?.phase === "arbitration") board.pending = pendingBacArbitrations(st);
  return board;
}

function deriveLexiconChainBoard(
  party: Party,
  pack: QuizPack,
  round: LexiconChainRound,
  ri: number,
): PartyGameBoardLexiconChain {
  const lexicon = (pack.lexicons ?? []).find((l) => l.id === round.lexiconId);
  const totalValid = lexicon ? lexiconValidEntryIds(lexicon, round.criteria).size : 0;
  const key = `${party.activeMancheId ?? ""}:${ri}`;
  const st = party.lexiconChain?.key === key ? party.lexiconChain : null;
  const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
  return {
    kind: "lexicon_chain",
    packTitle: pack.title,
    roundIndex: ri,
    roundTitle: round.title,
    roundNumberHuman: ri + 1,
    prompt: round.prompt,
    lexiconTitle: lexicon?.title ?? round.lexiconId,
    phase: st?.phase ?? "ready",
    turnSec: typeof item?.chainTurnSec === "number" ? item.chainTurnSec : round.turnSec,
    allowRetry: typeof item?.chainAllowRetry === "boolean" ? item.chainAllowRetry : round.allowRetry,
    spellingTolerance: typeof item?.spellingTolerance === "boolean" ? item.spellingTolerance : round.spellingTolerance,
    totalValid,
    remaining: totalValid - (st?.said.length ?? 0),
    order: st?.order ?? [],
    alive: st?.alive ?? [],
    eliminated: (st?.eliminated ?? []).map((e) => ({ playerId: e.playerId, reason: e.reason })),
    currentPlayerId: st?.currentPlayerId ?? null,
    turnStartedAt: st?.turnStartedAt ?? null,
    turnEndsAt: st?.turnEndsAt ?? null,
    turnSerial: st?.turnSerial ?? 0,
    said: (st?.said ?? []).map((w) => ({ label: w.label, playerId: w.playerId })),
    lastAttempt: st?.lastAttempt ?? null,
    winners: st?.winners ?? [],
    exhausted: st?.exhausted ?? false,
    points: [...(st?.points ?? new Map<string, number>())].map(([playerId, points]) => ({ playerId, points })),
  };
}

function deriveLexiconListBoard(
  party: Party,
  pack: QuizPack,
  round: LexiconListRound,
  ri: number,
  audience: "player" | "host",
): PartyGameBoardLexiconList {
  const lexicon = (pack.lexicons ?? []).find((l) => l.id === round.lexiconId);
  const validIds = lexicon ? lexiconValidEntryIds(lexicon, round.criteria) : new Set<string>();
  const key = `${party.activeMancheId ?? ""}:${ri}`;
  const state = party.lexiconList?.key === key ? party.lexiconList : null;
  const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
  const counts = [...party.players.keys()].map((playerId) => ({
    playerId,
    valid: (state?.words.get(playerId) ?? []).filter((w) => w.status === "valid").length,
  }));
  const board: PartyGameBoardLexiconList = {
    kind: "lexicon_list",
    packTitle: pack.title,
    roundIndex: ri,
    roundTitle: round.title,
    roundNumberHuman: ri + 1,
    prompt: round.prompt,
    lexiconTitle: lexicon?.title ?? round.lexiconId,
    phase: state?.phase ?? "ready",
    durationSec: round.durationSec,
    startedAt: state?.startedAt ?? null,
    endsAt: state?.endsAt ?? null,
    spellingTolerance: typeof item?.spellingTolerance === "boolean" ? item.spellingTolerance : round.spellingTolerance,
    scoring: round.scoring,
    totalValid: validIds.size,
    counts,
  };
  if (audience === "host" && state?.phase === "arbitration") {
    board.pending = pendingLexiconArbitrations(state).map((p) => ({
      normalized: p.normalized,
      example: p.example,
      count: p.playerIds.length,
    }));
  }
  if (state?.phase === "revealed" && state.reveal) board.reveal = state.reveal;
  return board;
}

function deriveGameBoard(
  party: Party,
  pack: QuizPack | null,
  audience: "player" | "host",
): PartyGameBoardSurface | null {
  if (party.activeMancheId === null) return null;
  const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
  if (item === undefined) return null;

  if (item.kind === "transition") {
    if (item.transitionKind === null || item.transitionDurationMs === null) return null;
    return {
      kind: "transition",
      transitionKind: item.transitionKind,
      title: item.title,
      durationMs: item.transitionDurationMs,
      startedAt: party.autoPlay.currentItemStartedAt ?? Date.now(),
    };
  }

  if (party.state !== "round_active") return null;

  if (item.kind === "iframe") {
    if (typeof item.iframeUrl !== "string" || item.iframeUrl.trim() === "")
      return null;
    return {
      kind: "iframe",
      title: item.title,
      url: withBasePath(item.iframeUrl),
      replaySerial: party.videoReplaySerial,
    };
  }

  if (item.kind === "youtube") {
    if (
      typeof item.youtubeEmbedUrl !== "string" ||
      item.youtubeEmbedUrl.trim() === ""
    )
      return null;
    const embedUrl = canonicalYoutubeEmbedIframeSrc(item.youtubeEmbedUrl);
    if (embedUrl === null) return null;
    return {
      kind: "youtube",
      title: item.title,
      embedUrl,
      replaySerial: party.videoReplaySerial,
    };
  }

  if (item.kind === "direct_video") {
    if (
      typeof item.directVideoUrl !== "string" ||
      item.directVideoUrl.trim() === ""
    )
      return null;
    return {
      kind: "video",
      packTitle: item.title,
      roundIndex: 0,
      roundTitle: item.title,
      roundNumberHuman: 1,
      videoUrl: withBasePath(item.directVideoUrl),
      replaySerial: party.videoReplaySerial,
    };
  }

  if (pack === null) return null;

  const lexRi = party.currentRoundIndex;
  const lexRound = lexRi === null ? undefined : pack.rounds[lexRi];
  if (lexRi !== null && lexRound !== undefined && isLexiconListRound(lexRound)) {
    return deriveLexiconListBoard(party, pack, lexRound, lexRi, audience);
  }
  if (lexRi !== null && lexRound !== undefined && isLexiconChainRound(lexRound)) {
    return deriveLexiconChainBoard(party, pack, lexRound, lexRi);
  }
  if (lexRi !== null && lexRound !== undefined && isLexiconBacRound(lexRound)) {
    return deriveLexiconBacBoard(party, pack, lexRound, lexRi, audience);
  }

  if (readyPhaseHidesQuestion(party)) return deriveReadyHold(party, pack);

  const held = shouldWithholdNextQuestion(party) ? party.questionHold ?? null : null;
  const ri = held ? held.roundIndex : party.currentRoundIndex;
  const qi = held ? held.questionIndex : party.currentQuestionIndex;
  if (!isQuestionRevealed(party) && held == null) return null;
  if (
    ri === null ||
    qi === null ||
    ri < 0 ||
    qi < 0 ||
    ri >= pack.rounds.length
  )
    return null;

  const round = pack.rounds[ri];

  if (isVideoRound(round)) {
    return {
      kind: "video",
      packTitle: pack.title,
      roundIndex: ri,
      roundTitle: round.title,
      roundNumberHuman: ri + 1,
      videoUrl: withBasePath(round.videoUrl),
      replaySerial: party.videoReplaySerial,
    };
  }

  if (isFreeBuzzRound(round)) {
    const planned =
      round.plannedQuestionCount === undefined ? null : round.plannedQuestionCount;
    return {
      kind: "free_buzz",
      packTitle: pack.title,
      roundIndex: ri,
      roundTitle: round.title,
      roundNumberHuman: ri + 1,
      questionNumberHuman: qi + 1,
      plannedQuestionCount: planned,
      prompt: round.playerPrompt,
    };
  }

  if (isImageBuzzRound(round)) {
    if (qi >= round.slides.length) return null;
    const slide = round.slides[qi];
    const url = slide.imageUrl.trim();
    if (url === "") return null;
    const awardPoints =
      typeof slide.points === "number" && slide.points > 0 ? slide.points : 1;
    const base = {
      kind: "image_buzz" as const,
      packTitle: pack.title,
      roundIndex: ri,
      roundTitle: round.title,
      roundNumberHuman: ri + 1,
      slideIndexHuman: qi + 1,
      slideCount: round.slides.length,
      imageUrl: withBasePath(url),
      awardPoints,
    };
    const cap = slide.prompt?.trim();
    return cap !== undefined && cap !== "" ? { ...base, prompt: cap } : base;
  }

  if (isAudioBlindRound(round)) {
    if (qi >= round.tracks.length) return null;
    const t = round.tracks[qi];
    const base: PartyGameBoardAudioBlind = {
      kind: "audio_blind",
      packTitle: pack.title,
      roundIndex: ri,
      roundTitle: round.title,
      roundNumberHuman: ri + 1,
      trackIndexHuman: qi + 1,
      trackCount: round.tracks.length,
      audioUrl:
        audience === "host" || party.allowPlayerAudioControl
          ? withBasePath(t.audioUrl)
          : "",
      replaySerial: party.videoReplaySerial,
    };
    if (audience === "host") {
      return {
        ...base,
        revealTitle: t.revealTitle,
        ...(t.revealArtist !== undefined ? { revealArtist: t.revealArtist } : {}),
      };
    }
    return base;
  }

  if (isProgressiveGuessRound(round)) {
    const decoded = progressiveGuessDecode(round, qi);
    if (decoded === null) return null;
    const puzzleIdx = round.items.indexOf(decoded.item);
    if (puzzleIdx < 0) return null;
    const baseMeta = {
      packTitle: pack.title,
      roundIndex: ri,
      roundTitle: round.title,
      roundNumberHuman: ri + 1,
      puzzleIndexHuman: puzzleIdx + 1,
      puzzleCount: round.items.length,
    };
    if (decoded.clueIndex !== null) {
      const clue = decoded.item.clues[decoded.clueIndex];
      if (clue === undefined) return null;
      const url = clue.imageUrl.trim();
      if (url === "") return null;
      const clueBase = {
        kind: "progressive_guess" as const,
        phase: "clue" as const,
        ...baseMeta,
        clueIndexHuman: decoded.clueIndex + 1,
        clueCount: decoded.item.clues.length,
        imageUrl: withBasePath(url),
        awardPoints: clue.points,
      };
      const pr = decoded.item.playerPrompt?.trim();
      return pr !== undefined && pr !== "" ? { ...clueBase, playerPrompt: pr } : clueBase;
    }
    const revImg = decoded.item.reveal.imageUrl.trim();
    const ans = decoded.item.reveal.answer.trim();
    return {
      kind: "progressive_guess",
      phase: "reveal",
      ...baseMeta,
      answer: ans,
      revealImageUrl: withBasePath(revImg),
    };
  }

  if (!isQuizRound(round)) return null;
  if (qi >= round.questions.length) return null;
  const question = round.questions[qi];
  const surface: PartyGameBoardQuiz = {
    kind: "quiz",
    packTitle: pack.title,
    roundIndex: ri,
    roundTitle: round.title,
    roundNumberHuman: ri + 1,
    questionIndexInRound: qi,
    questionCount: round.questions.length,
    prompt: question.prompt,
    choices: [...question.choices],
    points: question.points,
  };
  if (question.imageUrl !== undefined && question.imageUrl.trim() !== "") {
    surface.imageUrl = withBasePath(question.imageUrl.trim());
  }
  const result = party.quizResult ?? null;
  const resultPublic =
    held != null &&
    result != null &&
    held.roundIndex === ri &&
    held.questionIndex === qi;
  if (audience === "host" || resultPublic) surface.correctChoiceIndex = question.correctIndex;
  if (resultPublic && result) surface.choiceCounts = result.counts;
  return surface;
}

function deriveReadyHold(party: Party, pack: QuizPack): PartyGameBoardReadyHold {
  let questionNumberHuman = 1;
  let questionCount = 1;
  let roundNumberHuman = 1;
  const roundIndex = party.currentRoundIndex;
  const questionIndex = party.currentQuestionIndex;
  if (roundIndex !== null && roundIndex >= 0 && roundIndex < pack.rounds.length) {
    roundNumberHuman = roundIndex + 1;
    const round = pack.rounds[roundIndex];
    if (round !== undefined && isQuizRound(round)) {
      questionCount = Math.max(1, round.questions.length);
      questionNumberHuman = (questionIndex ?? 0) + 1;
    }
  }
  return {
    kind: "ready_hold",
    tagline: party.readyPhaseTagline ?? "",
    questionNumberHuman,
    questionCount,
    roundNumberHuman,
  };
}

/** * Assembles REST/socket snapshots with playable surfaces (`gameBoard`). */
/** * Game type of the manche being played (for the player tutorial and its « ? » button). */
function activeGameKindOf(party: Party, packs: Map<string, QuizPack>): MancheGameKind | null {
  if (party.state !== "round_active" || party.activeMancheId === null) return null;
  const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
  return item === undefined ? null : gameKindOfManche(item, packs);
}

export function partySnapshotWithGame(
  party: Party,
  packs: Map<string, QuizPack>,
  audience: "player" | "host",
): PartyPublicSnapshot {
  const pack = quizPackFromLoadedId(packs, party.loadedPackId);
  const base = publicSnapshotForParty(party);
  const gameBoard = deriveGameBoard(party, pack, audience);
  const roundIndex = party.currentRoundIndex;
  const manchePodium =
    party.mancheResultOpen === true
      ? buildManchePodium({
          players: [...party.players.values()].map((player) => ({
            id: player.id,
            displayName: player.displayName,
            score: player.score,
            teamId: player.teamId,
          })),
          maxTeams: party.maxTeams,
          mancheNumber: (roundIndex ?? 0) + 1,
          questionCount: questionCountForRound(
            pack !== null && roundIndex !== null ? pack.rounds[roundIndex] : undefined,
          ),
        })
      : undefined;
  const hostSound =
    audience === "host"
      ? {
          soundBuzzerHostConfig: {
            allowedGoodKeys: [...party.buzzSound.allowedGoodKeys],
            allowedBadKeys: [...party.buzzSound.allowedBadKeys],
          },
          playVerdictSounds: party.buzzSound.playVerdictSounds,
          autoOpenBuzzOnCueAdvance: party.autoOpenBuzzOnCueAdvance === true,
          autoAdvanceQuizWhenAllBuzzed: party.autoAdvanceQuizWhenAllBuzzed === true,
          buzzGraceWindowMs: party.buzzGraceWindowMs,
        }
      : {};
  const buzzQuizQueueDetail =
    audience === "host" ? deriveBuzzQuizQueueDetail(party, gameBoard) : undefined;
  const readyFields = {
    readyPlayers: party.readyPlayers ? [...party.readyPlayers] : [],
    readyPhaseStartedAt: party.readyPhaseStartedAt,
    countdownStartedAt: party.countdownStartedAt,
    countdownDurationSec: party.countdownDurationSec,
    appliedCountdownDurationSec: party.appliedCountdownDurationSec,
    nextQuestionCountdownSec: party.nextQuestionCountdownSec,
    appliedNextQuestionCountdownSec: party.appliedNextQuestionCountdownSec,
    nextQuestionCountdownStartedAt: party.nextQuestionCountdownStartedAt,
    pointAward: party.pointAward,
    readyCheckEnabled: party.readyCheckEnabled === true,
    readyTimeoutSec: party.readyTimeoutSec,
    winnerDisplay: party.winnerDisplay,
    liveRoundPausedAt: party.liveRoundPausedAt ?? null,
  };
  const hostExtraFields =
    audience === "host"
      ? {
          winnerScreenMode: party.winnerScreenMode,
        }
      : {};

  const gapMs = visibleBuzzGapMs(party.highlightBuzzWinner, party.lastBuzzGapMs);
  const broadcastGap = gapMs !== null ? { buzzTimeGapMs: gapMs } : {};
  const quizAnswerMode = resolveQuizAnswerMode(party);
  const quizIntermission = deriveQuizIntermission(party, pack);

  return {
    ...base,
    ...hostSound,
    ...readyFields,
    ...hostExtraFields,
    ...broadcastGap,
    gameBoard,
    enableFamilyAvatars: party.enableFamilyAvatars === true,
    enableTestPacks: party.enableTestPacks === true,
    mancheScript: base.mancheScript.map((item) => ({ ...item, gameKind: gameKindOfManche(item, packs) })),
    tutorialsEnabled: party.enableTutorials !== false,
    activeGameKind: activeGameKindOf(party, packs),
    quizAnswerMode,
    speedBonusEnabled: resolveSpeedBonusEnabled(party),
    quizHandPlayerId: party.quizHandPlayerId ?? null,
    quizLockedOutPlayerIds: [...(party.quizLockedOutPlayerIds ?? [])],
    quizValidatedPlayerIds: [...(party.quizValidationsThisQuestion?.keys() ?? [])],
    quizIntermission,
    ...(manchePodium !== undefined ? { manchePodium } : {}),
    ...(buzzQuizQueueDetail !== undefined ? { buzzQuizQueueDetail } : {}),
  };
}

/**
 * * Speed / everyone results while the previous quiz is held.
 *   During « Prêt ? », `gameBoard` stays `ready_hold` (historical tests); this field still carries the results
 *   so the UI can keep the victory screen. Legacy manches (no `quizMode`) omit it.
 */
function deriveQuizIntermission(
  party: Party,
  pack: QuizPack | null,
): PartyPublicSnapshot["quizIntermission"] {
  const mode = resolveQuizAnswerMode(party);
  if (mode !== "speed" && mode !== "everyone") return null;
  if (party.buzzWindowOpen) return null;
  const result = party.quizResult ?? null;
  const held = party.questionHold ?? null;
  if (result === null || held === null || pack === null) return null;
  const showingHold =
    shouldWithholdNextQuestion(party) ||
    readyPhaseHidesQuestion(party) ||
    party.nextQuestionCountdownStartedAt !== null;
  if (!showingHold) return null;
  const round = pack.rounds[held.roundIndex];
  if (round === undefined || !isQuizRound(round)) return null;
  const question = round.questions[held.questionIndex];
  if (question === undefined) return null;
  const totalVotes = result.counts.reduce((sum, count) => sum + (count > 0 ? count : 0), 0);
  const winnerId = result.winnerPlayerId ?? null;
  const fastestId = result.fastestCorrectPlayerId ?? null;
  const nameOf = (playerId: string | null): string | null => {
    if (playerId === null) return null;
    return party.players.get(playerId)?.displayName ?? null;
  };
  return {
    mode,
    winnerName: nameOf(winnerId),
    correctAnswerLabel: result.correctAnswerLabel ?? question.choices[question.correctIndex] ?? "",
    fastestCorrectName: nameOf(fastestId),
    bars: question.choices.map((label, choiceIndex) => {
      const votes = result.counts[choiceIndex] ?? 0;
      const percent = totalVotes === 0 ? 0 : Math.round((votes / totalVotes) * 100);
      return {
        choiceIndex,
        label,
        votes,
        percent,
        correct: choiceIndex === question.correctIndex,
      };
    }),
  };
}
