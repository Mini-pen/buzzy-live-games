import {
  CHAIN_GRACE_MS,
  createChainState,
  dropChainPlayer,
  startChain,
  submitChainWord,
  timeoutChainTurn,
  type ChainAttempt,
  type ChainState,
} from "./lexiconChainRound.js";
import {
  LEXICON_GRACE_MS,
  createLexiconListState,
  decideLexiconWord,
  endLexiconList,
  revealLexiconList,
  startLexiconList,
  submitLexiconWord,
  type LexiconReveal,
  type LexiconWord,
} from "./lexiconListRound.js";
import { buildLexiconIndex, type LexiconIndex } from "./lexiconMatch.js";
import {
  BAC_GRACE_MS,
  bacLetterForms,
  createBacState,
  decideBacCell,
  drawBacLetters,
  endBacLetter,
  revealBacLetter,
  startBacLetter,
  stopBac,
  submitBacCell,
  type BacCell,
  type BacColumnRuntime,
  type BacState,
} from "./lexiconBacRound.js";
import { gameKindOfManche } from "./mancheGameKind.js";
import { randomUUID, timingSafeEqual } from "node:crypto";

import { nanoid } from "nanoid";

import type { LoadedBuzzSoundCatalog } from "../games/buzzSoundCatalog.js";
import {
  defaultBuzzSoundPolicyFromCatalog,
  isBuzzerClipForPlayerChoice,
  resolveBuzzSoundPublicUrl,
} from "../games/buzzSoundCatalog.js";
import type { Lexicon, LexiconBacRound, QuizPack } from "../games/pack.js";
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
  progressiveGuessTotalFlatSteps,
} from "../games/pack.js";
import { resolveJoinAvatarKey, requireParsedAvatarKey } from "../avatars/catalog.js";
import {
  currentSpeedHandPlayerId,
  fastestCorrectPlayerId,
  lockedOutSet,
  resolveQuizAnswerMode,
  resolveSpeedBonusEnabled,
} from "./quizAnswerMode.js";
import { randomJoinCode, randomSecretHex } from "./codes.js";
import { defaultBroadcastViewMode } from "./broadcastDisplay.js";
import {
  BUZZER_COUNTDOWN_DEFAULT_SEC,
  BUZZER_COUNTDOWN_MAX_SEC,
  BUZZER_COUNTDOWN_MIN_SEC,
  isValidNextQuestionCountdownSec,
  isValidReadyTimeoutSec,
  NEXT_QUESTION_COUNTDOWN_DEFAULT_SEC,
  pointTeamLabel,
  READY_TIMEOUT_DEFAULT_SEC,
} from "./nextQuestionCountdown.js";
import { evaluateJoin, normalizeTeamChoice, publicSnapshotForParty } from "./partyLogic.js";
import { buildQuizChoiceCounts } from "./questionReveal.js";
import { pickReadyPhaseTagline } from "./readyPhaseTaglines.js";
import { quizPackFromLoadedId } from "./partySnapshotPresenter.js";
import type {
  BroadcastViewMode,
  ChatEntry,
  MancheCatalogItem,
  Party,
  PartyPublicSnapshot,
  Player,
  PendingBuzz,
} from "./types.js";
import { computeEstimatedTimestamp, rankBuzzByEstimatedTime } from "./clockSync.js";

function resetBuzzQueueState(party: Party, opts?: { keepWinnerHighlight?: boolean }): void {
  party.buzzOrder = [];
  party.buzzQuizGuess.clear();
  party.pendingBuzzQueue = [];
  party.buzzWindowFirstBuzzAt = null;
  if (opts?.keepWinnerHighlight === true) return;
  party.lastBuzzGapMs = null;
  party.decidedBuzzWinnerId = null;
}
export interface CreatePartyOpts {
  maxPlayers: number | null;
  maxTeams: number | null;
  closedAfterStart: boolean;
  allowRename: boolean;
  allowTeamChange: boolean;
  /** * Player resume across visits (see `Party.allowPlayerResume`). Off when omitted. */
  allowPlayerResume?: boolean;
  /** * Tutorials at manche start. On when omitted (previous behaviour). */
  enableTutorials?: boolean;
  /** * Initial next-question pause. Omitted values use the default (5 s). */
  nextQuestionCountdownSec?: number;
  enableTestPacks?: boolean;
  enableFamilyAvatars?: boolean;
}

/** * Optional QCM context for `buzz`; when `choicesLen >= 1`, `choiceIndex` must be in range. */
export interface QuizBuzzChoiceOpts {
  choicesLen?: number;
  choiceIndex?: number;
  quizMode?: "speed" | "everyone" | null;
  speedBonusEnabled?: boolean;
  correctIndex?: number;
  points?: number;
}

export type PartyNotifyMeta =
  | { kind: "buzz_fx"; playerId: string }
  | { kind: "answer_fx"; url: string }
  | { kind: "party_deleted" }
  | { kind: "player_kicked"; playerId: string }
  | { kind: "buzz_verdict"; playerId: string; verdict: "good" | "bad" }
  | { kind: "quiz_auto_toast"; playerId: string; correct: boolean }
  | { kind: "tutorial"; gameKind: string; canSkip: boolean }
  | { kind: "buzz_decision" };

export type PartyNotifier = (
  partyId: string,
  party: Party,
  meta?: PartyNotifyMeta | PartyNotifyMeta[],
) => void;

function inferChatAllows(party: Party): boolean {
  return party.state === "lobby" || party.state === "between_rounds";
}

export class PartyStore {
  private readonly parties = new Map<string, Party>();

  private readonly indexByJoinCode = new Map<string, string>();

  /** * One timer per party so the grace window closes without a second buzz. */
  private readonly graceFinalizeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** * « Le plus de mots » : ends the timer server-side, then broadcasts the arbitration screen. */
  private readonly lexiconTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** * Petit bac : one letter timer per party. */
  private readonly bacTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** * Column runtimes (index, valid answers, forms) per petit bac round object. */
  private readonly bacColumns = new WeakMap<LexiconBacRound, BacColumnRuntime[]>();

  /** * Patate chaude : one turn timer per party. */
  private readonly chainTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** * Recognition index per lexicon object (packs are immutable once loaded). */
  private readonly lexiconIndexes = new WeakMap<Lexicon, LexiconIndex>();

  constructor(
    private readonly notify: PartyNotifier,
    private readonly buzzCatalog: LoadedBuzzSoundCatalog,
  ) {}

  sweep(maxAgeMs: number, now = Date.now()): number {
    let removed = 0;
    for (const id of [...this.parties.keys()]) {
      const p = this.parties.get(id)!;
      if (now - p.updatedAt > maxAgeMs) {
        this.erase(id);
        removed += 1;
      }
    }
    return removed;
  }

  private erase(id: string): void {
    const party = this.parties.get(id);
    if (!party) return;
    this.clearGraceFinalizeTimer(id);
    this.clearLexiconTimer(id);
    this.clearChainTimer(id);
    this.clearBacTimer(id);
    this.indexByJoinCode.delete(party.joinCode.toUpperCase());
    this.parties.delete(id);
  }

  /**
   * * Arms one timer until `Date.now()` reaches the grace deadline.
   *   `setTimeout` can run about 1 ms early. A callback that misses the check
   *   schedules the remainder instead of leaving the buzz parked.
   */
  private scheduleGraceFinalize(party: Party): void {
    if (this.graceFinalizeTimers.has(party.id)) return;
    if (party.liveRoundPausedAt != null) return;
    if (party.buzzWindowFirstBuzzAt === null || party.pendingBuzzQueue.length === 0) return;
    const remaining = party.buzzGraceWindowMs - (Date.now() - party.buzzWindowFirstBuzzAt);
    if (remaining <= 0) {
      if (this.maybeFinalizeBuzzDecision(party)) return;
      // * The wall clock stepped back between the two reads. One millisecond later the check runs again.
      const retry = setTimeout(() => {
        this.graceFinalizeTimers.delete(party.id);
        this.scheduleGraceFinalize(party);
      }, 1);
      this.graceFinalizeTimers.set(party.id, retry);
      return;
    }
    // * The callback drops its own id before arming again, so a short timer cannot block the retry.
    const timer = setTimeout(() => {
      this.graceFinalizeTimers.delete(party.id);
      this.scheduleGraceFinalize(party);
    }, remaining);
    this.graceFinalizeTimers.set(party.id, timer);
  }

  private clearGraceFinalizeTimer(partyId: string): void {
    const timer = this.graceFinalizeTimers.get(partyId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.graceFinalizeTimers.delete(partyId);
  }

  /** * Drops the parked buzz and the timer that would otherwise close the old window. */
  private clearBuzzQueue(party: Party, opts?: { keepWinnerHighlight?: boolean }): void {
    this.clearGraceFinalizeTimer(party.id);
    resetBuzzQueueState(party, opts);
  }

  broadcast(party: Party): void {
    this.notify(party.id, party);
  }

  /** * Validates optional buzzer catalogue key ; falls back to catalog default when absent. */
  normalizeBuzzerKey(raw: unknown): string {
    if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
      return this.buzzCatalog.defaultBuzzerKey;
    }
    const k = String(raw).trim();
    const hit = this.buzzCatalog.byKey.get(k);
    if (!hit) {
      throw Object.assign(new Error("Buzz sound inconnu."), { code: "BUZZ_SOUND_INVALID" });
    }
    if (!isBuzzerClipForPlayerChoice(hit)) {
      throw Object.assign(
        new Error("Ce clip n’est pas un son de buzzer (choisir uniquement la palette buzzers)."),
        { code: "BUZZ_SOUND_INVALID" },
      );
    }
    return k;
  }

  adminUpdateBuzzSoundPolicy(
    party: Party,
    next: {
      allowedGoodKeys: string[];
      allowedBadKeys: string[];
      playPlayerBuzzTone?: boolean;
      echoPlayerBuzzOnHost?: boolean;
    },
  ): void {
    if (next.allowedGoodKeys.length < 1 || next.allowedBadKeys.length < 1) {
      throw Object.assign(new Error("Choisir au moins un son bon et un son mauvais."), {
        code: "BAD_SOUND_POLICY",
      });
    }
    const g = [...new Set(next.allowedGoodKeys)];
    const b = [...new Set(next.allowedBadKeys)];
    for (const key of [...g, ...b]) {
      if (!this.buzzCatalog.byKey.has(key)) {
        throw Object.assign(new Error("Buzz sound inconnu."), { code: "BUZZ_SOUND_INVALID" });
      }
    }
    
    let buzzSoundMode = party.buzzSound.buzzSoundMode;
    if (next.playPlayerBuzzTone !== undefined || next.echoPlayerBuzzOnHost !== undefined) {
      const players = next.playPlayerBuzzTone ?? (party.buzzSound.buzzSoundMode === "players" || party.buzzSound.buzzSoundMode === "both");
      const animation = next.echoPlayerBuzzOnHost ?? (party.buzzSound.buzzSoundMode === "animation" || party.buzzSound.buzzSoundMode === "both");
      if (players && animation) buzzSoundMode = "both";
      else if (players) buzzSoundMode = "players";
      else if (animation) buzzSoundMode = "animation";
      else buzzSoundMode = "players";
    }
    
    party.buzzSound = {
      allowedGoodKeys: g,
      allowedBadKeys: b,
      buzzSoundMode,
      playVerdictSounds: party.buzzSound.playVerdictSounds,
    };
    this.touch(party);
    this.broadcast(party);
  }

  private touch(party: Party): void {
    party.updatedAt = Date.now();
  }

  get(partyId: string): Party | undefined {
    return this.parties.get(partyId);
  }

  getAllParties(): Party[] {
    return [...this.parties.values()];
  }

  getByJoinCode(code: string): Party | undefined {
    const normalized = code.trim().toUpperCase();
    const id = this.indexByJoinCode.get(normalized);
    if (id === undefined) return undefined;
    return this.parties.get(id);
  }

  /** * Base snapshot shape used by presenters; realtime uses `partySnapshotWithGame`. */
  snapshot(party: Party): PartyPublicSnapshot {
    return publicSnapshotForParty(party);
  }

  createParty(opts: CreatePartyOpts): Party {
    let joinCode = "";
    for (let i = 0; i < 40; i += 1) {
      joinCode = randomJoinCode().toUpperCase();
      if (!this.indexByJoinCode.has(joinCode)) break;
    }
    if (this.indexByJoinCode.has(joinCode)) {
      throw new Error("JOIN_CODE_EXHAUSTED");
    }
    const pol = defaultBuzzSoundPolicyFromCatalog(this.buzzCatalog);
    const pauseSec = opts.nextQuestionCountdownSec ?? NEXT_QUESTION_COUNTDOWN_DEFAULT_SEC;
    if (!isValidNextQuestionCountdownSec(pauseSec)) {
      throw Object.assign(new Error("Durée entre 0 et 30 secondes."), { code: "INVALID_DURATION" });
    }
    const party: Party = {
      id: randomUUID(),
      joinCode,
      adminToken: randomSecretHex(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      state: "lobby",
      hasStartedRound: false,
      maxPlayers: opts.maxPlayers,
      maxTeams: opts.maxTeams,
      closedAfterStart: opts.closedAfterStart,
      allowRename: opts.allowRename,
      allowTeamChange: opts.allowTeamChange,
      allowPlayerResume: opts.allowPlayerResume === true,
      enableTutorials: opts.enableTutorials !== false,
      players: new Map(),
      buzzOrder: [],
      buzzQuizGuess: new Map(),
      buzzWindowOpen: false,
      autoOpenBuzzOnCueAdvance: false,
      autoAdvanceQuizWhenAllBuzzed: false,
      chat: [],
      currentRoundIndex: null,
      currentQuestionIndex: null,
      loadedPackId: null,
      videoReplaySerial: 0,
      allowPlayerAudioControl: false,
      buzzSound: {
        allowedGoodKeys: pol.allowedGoodKeys,
        allowedBadKeys: pol.allowedBadKeys,
        buzzSoundMode: "both",
        playVerdictSounds: true,
      },
      mancheScript: [],
      activeMancheId: null,
      autoPlay: {
        enabled: false,
        paused: false,
        currentScriptIndex: 0,
        currentItemStartedAt: null,
        waitingForManualAction: false,
        scheduledAdvanceAt: null,
        pendingScriptUpdates: null,
      },
      seenGameKinds: new Set(),
      countdownDurationSec: BUZZER_COUNTDOWN_DEFAULT_SEC,
      appliedCountdownDurationSec: BUZZER_COUNTDOWN_DEFAULT_SEC,
      nextQuestionCountdownSec: pauseSec,
      appliedNextQuestionCountdownSec: pauseSec,
      nextQuestionCountdownStartedAt: null,
      pointAward: null,
      pendingPointAward: null,
      winnerScreenMode: "question",
      readyCheckEnabled: false,
      readyTimeoutSec: READY_TIMEOUT_DEFAULT_SEC,
      readyPlayers: new Set(),
      readyPhaseStartedAt: null,
      countdownStartedAt: null,
      winnerDisplay: null,
      mancheResultOpen: false,
      buzzGraceWindowMs: 500,
      clockSync: new Map(),
      pendingBuzzQueue: [],
      buzzWindowFirstBuzzAt: null,
      buzzWindowOpenedAt: null,
      lastBuzzGapMs: null,
      broadcastShowRanking: true,
      broadcastShowScores: true,
      playerShowScores: true,
      highlightBuzzWinner: true,
      broadcastViewModeGlobal: defaultBroadcastViewMode(opts.maxTeams),
      decidedBuzzWinnerId: null,
      questionHold: null,
      questionRevealed: false,
      quizResult: null,
      quizPicksThisQuestion: new Map(),
      readyPhaseTagline: null,
      lastReadyPhaseTagline: null,
      enableTestPacks: opts.enableTestPacks === true,
      enableFamilyAvatars: opts.enableFamilyAvatars === true,
      quizLockedOutPlayerIds: new Set(),
      quizHandPlayerId: null,
      quizValidationsThisQuestion: new Map(),
      quizEveryoneScored: false,
      quizSpeedWinnerId: null,
    };
    this.parties.set(party.id, party);
    this.indexByJoinCode.set(joinCode, party.id);
    this.broadcast(party);
    return party;
  }

  joinParty(
    joinCodeRaw: string,
    displayNameRaw: string,
    teamIdRaw: unknown,
    avatarKeyRaw?: unknown,
    buzzSoundKeyRaw?: unknown,
  ): { party: Party; player: Player } {
    const party =
      this.getByJoinCode(joinCodeRaw.trim()) ??
      null;
    if (!party) {
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    }
    const player = this.joinPlayer(
      party,
      displayNameRaw,
      teamIdRaw,
      avatarKeyRaw,
      buzzSoundKeyRaw,
    );
    return { party, player };
  }

  /** * Adds a participant to an already-resolved party row (used by HTTP join by party id). */
  joinPlayer(
    party: Party,
    displayNameRaw: string,
    teamIdRaw: unknown,
    avatarKeyRaw: unknown | undefined,
    buzzSoundKeyRaw?: unknown | undefined,
  ): Player {
    const canonical = this.parties.get(party.id);
    if (!canonical) {
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    }
    const displayName = displayNameRaw.trim().slice(0, 48);
    if (displayName.length < 2) {
      throw Object.assign(new Error("INVALID_NAME"), { code: "INVALID_NAME" });
    }
    const teamRes = normalizeTeamChoice(teamIdRaw, canonical.maxTeams);
    if (!teamRes.ok) {
      throw Object.assign(new Error(teamRes.code), { code: teamRes.code });
    }
    const joinRes = evaluateJoin({
      closedAfterStart: canonical.closedAfterStart,
      hasStartedRound: canonical.hasStartedRound,
      maxPlayers: canonical.maxPlayers,
      playerCount: canonical.players.size,
    });
    if (!joinRes.ok) {
      throw Object.assign(new Error(joinRes.code), { code: joinRes.code });
    }
    const avatarKeyResolved = resolveJoinAvatarKey(displayName, avatarKeyRaw, {
      includeFamilyAvatars: canonical.enableFamilyAvatars === true,
    });
    if (avatarKeyResolved === "") {
      throw Object.assign(new Error("AVATAR_CATALOG_EMPTY"), {
        code: "AVATAR_CATALOG_EMPTY",
      });
    }
    const buzzSoundKey = this.normalizeBuzzerKey(buzzSoundKeyRaw);
    const player: Player = {
      id: randomUUID(),
      displayName,
      avatarKey: avatarKeyResolved,
      buzzSoundKey,
      teamId: teamRes.teamId,
      score: 0,
      joinedAt: Date.now(),
    };
    canonical.players.set(player.id, player);
    this.notePlayerJoinedDuringQuestion(canonical, player.id);
    this.touch(canonical);
    this.broadcast(canonical);
    return player;
  }

  /**
   * * A joiner during the ready phase stays not ready: the phase keeps waiting for them.
   *   A joiner while the buzzer is already open counts as ready and can answer immediately.
   *   INCERTAIN: a joiner during the pre-buzzer countdown (ready phase already over) counts as ready and only waits for the buzzer to open.
   */
  notePlayerJoinedDuringQuestion(party: Party, playerId: string): void {
    if (!party.readyCheckEnabled) return;
    const waitingForReady =
      party.readyPhaseStartedAt !== null &&
      party.countdownStartedAt === null &&
      !party.buzzWindowOpen &&
      party.nextQuestionCountdownStartedAt === null;
    if (waitingForReady) return;
    const pastReady =
      (party.countdownStartedAt !== null && !party.buzzWindowOpen) || party.buzzWindowOpen;
    if (!pastReady) return;
    party.readyPlayers.add(playerId);
  }

  verifyAdminToken(
    party: Party | undefined,
    candidate: string | null | undefined,
  ): boolean {
    if (!party || candidate === undefined || candidate === null || candidate === "") return false;
    const a = Buffer.from(candidate.trim(), "utf8");
    const b = Buffer.from(party.adminToken, "utf8");
    if (a.length !== b.length) return false;
    try {
      return timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  /** * Notifies then removes the party from memory (irreversible for connected clients). */
  adminDeleteParty(party: Party): void {
    this.notify(party.id, party, { kind: "party_deleted" });
    this.erase(party.id);
  }

  /** * Removes a connected player ; disconnect / UI rely on realtime `party:kicked`. */
  adminKickPlayer(party: Party, playerIdRaw: string): void {
    const playerId = playerIdRaw.trim();
    if (!party.players.has(playerId)) {
      throw Object.assign(new Error("Ce joueur n'est plus dans la partie."), {
        code: "PLAYER_GONE",
      });
    }
    this.dropFromChain(party, playerId);
    party.players.delete(playerId);
    party.readyPlayers.delete(playerId);
    party.buzzOrder = party.buzzOrder.filter((id) => id !== playerId);
    party.buzzQuizGuess.delete(playerId);
    if (this.readyPhaseIsWaiting(party) && this.everyoneConnectedIsReady(party)) {
      this.releaseBuzzerAfterReady(party);
    }
    this.touch(party);
    this.notify(party.id, party, { kind: "player_kicked", playerId });
  }

  // ---------------------------------------------------------------------------------------------
  // * « Le plus de mots » (`lexicon_list`, cahier des charges §4.11)
  // ---------------------------------------------------------------------------------------------

  private clearLexiconTimer(partyId: string): void {
    const t = this.lexiconTimers.get(partyId);
    if (t !== undefined) clearTimeout(t);
    this.lexiconTimers.delete(partyId);
  }

  /** * Active lexicon round, its lexicon, recognition index, valid answers and state. */
  private lexiconListContext(party: Party, pack: QuizPack) {
    if (party.state !== "round_active" || party.activeMancheId === null) {
      throw Object.assign(new Error("Aucune manche en cours."), { code: "BAD_PHASE" });
    }
    const ri = party.currentRoundIndex;
    const round = ri === null ? undefined : pack.rounds[ri];
    if (round === undefined || !isLexiconListRound(round)) {
      throw Object.assign(new Error("Cette manche n'est pas un jeu de mots."), { code: "BAD_ROUND" });
    }
    const lexicon = (pack.lexicons ?? []).find((l) => l.id === round.lexiconId);
    if (!lexicon) throw Object.assign(new Error("Lexique introuvable."), { code: "BAD_ROUND" });
    let index = this.lexiconIndexes.get(lexicon);
    if (index === undefined) {
      index = buildLexiconIndex(lexicon);
      this.lexiconIndexes.set(lexicon, index);
    }
    const key = `${party.activeMancheId}:${ri}`;
    if (party.lexiconList?.key !== key) party.lexiconList = createLexiconListState(key);
    const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
    const spellingTolerance =
      typeof item?.spellingTolerance === "boolean" ? item.spellingTolerance : round.spellingTolerance;
    return {
      round,
      lexicon,
      index,
      validIds: lexiconValidEntryIds(lexicon, round.criteria),
      state: party.lexiconList,
      spellingTolerance,
    };
  }

  hostLexiconStart(party: Party, pack: QuizPack): void {
    const ctx = this.lexiconListContext(party, pack);
    startLexiconList(ctx.state, Date.now(), ctx.round.durationSec);
    this.clearLexiconTimer(party.id);
    const timer = setTimeout(() => {
      this.lexiconTimers.delete(party.id);
      if (party.lexiconList !== ctx.state || ctx.state.phase !== "playing") return;
      endLexiconList(ctx.state, Date.now());
      this.touch(party);
      this.broadcast(party);
    }, ctx.round.durationSec * 1000 + LEXICON_GRACE_MS);
    this.lexiconTimers.set(party.id, timer);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Host « Terminer maintenant » : stops the timer early. */
  hostLexiconEnd(party: Party, pack: QuizPack): void {
    const ctx = this.lexiconListContext(party, pack);
    if (ctx.state.phase !== "playing") {
      throw Object.assign(new Error("Le chrono ne tourne pas."), { code: "BAD_PHASE" });
    }
    this.clearLexiconTimer(party.id);
    endLexiconList(ctx.state, Date.now());
    this.touch(party);
    this.broadcast(party);
  }

  hostLexiconDecide(party: Party, pack: QuizPack, normalized: string, accept: boolean): void {
    const ctx = this.lexiconListContext(party, pack);
    decideLexiconWord(ctx.state, normalized, accept);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Scores the manche (points added to each player) and shows the reveal to everyone. */
  hostLexiconReveal(party: Party, pack: QuizPack): LexiconReveal {
    const ctx = this.lexiconListContext(party, pack);
    const teamsOn = party.maxTeams !== null && party.maxTeams >= 2;
    const reveal = revealLexiconList(ctx.state, {
      scoring: ctx.round.scoring,
      validIds: ctx.validIds,
      labels: new Map(ctx.lexicon.entries.map((e) => [e.id, e.label])),
      teamOf: (playerId) => (teamsOn ? party.players.get(playerId)?.teamId ?? null : null),
    });
    for (const row of reveal.perPlayer) {
      const player = party.players.get(row.playerId);
      if (player) player.score += row.points;
    }
    this.touch(party);
    this.broadcast(party);
    return reveal;
  }

  playerLexiconSubmit(party: Party, pack: QuizPack, playerId: string, text: string): LexiconWord {
    if (!party.players.has(playerId)) {
      throw Object.assign(new Error("Ce joueur n'est plus dans la partie."), { code: "PLAYER_GONE" });
    }
    const ctx = this.lexiconListContext(party, pack);
    const word = submitLexiconWord(
      ctx.state,
      playerId,
      text,
      { index: ctx.index, validIds: ctx.validIds, spellingTolerance: ctx.spellingTolerance },
      Date.now(),
    );
    this.touch(party);
    this.broadcast(party);
    return word;
  }

  // * Petit bac (`lexicon_bac`, §4.11) ---------------------------------------------------------

  private clearBacTimer(partyId: string): void {
    const t = this.bacTimers.get(partyId);
    if (t !== undefined) clearTimeout(t);
    this.bacTimers.delete(partyId);
  }

  private lexiconBacContext(party: Party, pack: QuizPack) {
    if (party.state !== "round_active" || party.activeMancheId === null) {
      throw Object.assign(new Error("Aucune manche en cours."), { code: "BAD_PHASE" });
    }
    const ri = party.currentRoundIndex;
    const round = ri === null ? undefined : pack.rounds[ri];
    if (round === undefined || !isLexiconBacRound(round)) {
      throw Object.assign(new Error("Cette manche n'est pas un petit bac."), { code: "BAD_ROUND" });
    }
    let columns = this.bacColumns.get(round);
    if (columns === undefined) {
      columns = round.columns.map((col) => {
        const lexicon = (pack.lexicons ?? []).find((l) => l.id === col.lexiconId);
        if (!lexicon) throw Object.assign(new Error("Lexique introuvable."), { code: "BAD_ROUND" });
        let index = this.lexiconIndexes.get(lexicon);
        if (index === undefined) {
          index = buildLexiconIndex(lexicon);
          this.lexiconIndexes.set(lexicon, index);
        }
        const validIds = lexiconValidEntryIds(lexicon, col.criteria);
        const letterForms = new Map(lexicon.entries.map((e) => [e.id, bacLetterForms(e)]));
        return {
          id: col.id,
          label: col.label,
          index,
          validIds,
          labels: new Map(lexicon.entries.map((e) => [e.id, e.label])),
          letterForms,
          validForms: lexicon.entries
            .filter((e) => validIds.has(e.id))
            .flatMap((e) => (letterForms.get(e.id) ?? []).map((form) => ({ entryId: e.id, form }))),
        };
      });
      this.bacColumns.set(round, columns);
    }
    const key = `${party.activeMancheId}:${ri}`;
    if (party.lexiconBac?.key !== key) party.lexiconBac = createBacState(key);
    const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
    return {
      round,
      columns,
      state: party.lexiconBac,
      spellingTolerance: typeof item?.spellingTolerance === "boolean" ? item.spellingTolerance : round.spellingTolerance,
    };
  }

  /** * Arms the end of the current letter (re-armed when « Stop ! » shortens it). */
  private armBacTimer(party: Party, state: BacState): void {
    this.clearBacTimer(party.id);
    if (state.phase !== "playing" || state.endsAt === null) return;
    const endsAt = state.endsAt;
    const timer = setTimeout(() => {
      this.bacTimers.delete(party.id);
      if (party.lexiconBac !== state || state.phase !== "playing" || state.endsAt !== endsAt) return;
      endBacLetter(state, Date.now());
      this.touch(party);
      this.broadcast(party);
    }, Math.max(0, endsAt + BAC_GRACE_MS - Date.now()));
    this.bacTimers.set(party.id, timer);
  }

  /** * First letter, or the next one after a reveal. */
  hostBacNext(party: Party, pack: QuizPack): void {
    const ctx = this.lexiconBacContext(party, pack);
    const letters = ctx.state.phase === "ready" ? drawBacLetters(ctx.columns, ctx.round.letterCount) : null;
    startBacLetter(ctx.state, letters, Date.now(), ctx.round.durationSec);
    this.armBacTimer(party, ctx.state);
    this.touch(party);
    this.broadcast(party);
  }

  hostBacEnd(party: Party, pack: QuizPack): void {
    const ctx = this.lexiconBacContext(party, pack);
    if (ctx.state.phase !== "playing") throw Object.assign(new Error("Pas de lettre en cours."), { code: "BAD_PHASE" });
    this.clearBacTimer(party.id);
    endBacLetter(ctx.state, Date.now());
    this.touch(party);
    this.broadcast(party);
  }

  hostBacDecide(party: Party, pack: QuizPack, columnId: string, normalized: string, accept: boolean): void {
    const ctx = this.lexiconBacContext(party, pack);
    decideBacCell(ctx.state, columnId, normalized, accept);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Scores the letter and adds its points to the players' scores right away. */
  hostBacReveal(party: Party, pack: QuizPack): void {
    const ctx = this.lexiconBacContext(party, pack);
    const result = revealBacLetter(ctx.state, ctx.columns);
    for (const [playerId, cells] of Object.entries(result.grids)) {
      const pts = Object.values(cells).reduce((sum, c) => sum + c.points, 0);
      const player = party.players.get(playerId);
      if (player && pts > 0) player.score += pts;
    }
    this.touch(party);
    this.broadcast(party);
  }

  playerBacCell(party: Party, pack: QuizPack, playerId: string, columnId: string, text: string): BacCell | null {
    if (!party.players.has(playerId)) {
      throw Object.assign(new Error("Ce joueur n'est plus dans la partie."), { code: "PLAYER_GONE" });
    }
    const ctx = this.lexiconBacContext(party, pack);
    const column = ctx.columns.find((c) => c.id === columnId);
    if (!column) throw Object.assign(new Error("Colonne inconnue."), { code: "VALIDATION" });
    const cell = submitBacCell(ctx.state, playerId, column, text, ctx.spellingTolerance, Date.now());
    this.touch(party);
    this.broadcast(party);
    return cell;
  }

  playerBacStop(party: Party, pack: QuizPack, playerId: string): void {
    const ctx = this.lexiconBacContext(party, pack);
    stopBac(ctx.state, playerId, ctx.columns.map((c) => c.id), Date.now(), ctx.round.stopSec);
    this.armBacTimer(party, ctx.state);
    this.touch(party);
    this.broadcast(party);
  }

  /** * The player's own cells for the current letter (private until the reveal). */
  playerBacCells(party: Party, pack: QuizPack, playerId: string): Record<string, BacCell> {
    const ctx = this.lexiconBacContext(party, pack);
    return Object.fromEntries(ctx.state.answers.get(playerId) ?? new Map<string, BacCell>());
  }

  // * Patate chaude (`lexicon_chain`, §4.11, règles de Minipen du 02/01/2027) ------------------

  private clearChainTimer(partyId: string): void {
    const t = this.chainTimers.get(partyId);
    if (t !== undefined) clearTimeout(t);
    this.chainTimers.delete(partyId);
  }

  private lexiconChainContext(party: Party, pack: QuizPack) {
    if (party.state !== "round_active" || party.activeMancheId === null) {
      throw Object.assign(new Error("Aucune manche en cours."), { code: "BAD_PHASE" });
    }
    const ri = party.currentRoundIndex;
    const round = ri === null ? undefined : pack.rounds[ri];
    if (round === undefined || !isLexiconChainRound(round)) {
      throw Object.assign(new Error("Cette manche n'est pas une patate chaude."), { code: "BAD_ROUND" });
    }
    const lexicon = (pack.lexicons ?? []).find((l) => l.id === round.lexiconId);
    if (!lexicon) throw Object.assign(new Error("Lexique introuvable."), { code: "BAD_ROUND" });
    let index = this.lexiconIndexes.get(lexicon);
    if (index === undefined) {
      index = buildLexiconIndex(lexicon);
      this.lexiconIndexes.set(lexicon, index);
    }
    const key = `${party.activeMancheId}:${ri}`;
    if (party.lexiconChain?.key !== key) party.lexiconChain = createChainState(key);
    const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
    const turnSec = typeof item?.chainTurnSec === "number" ? item.chainTurnSec : round.turnSec;
    return {
      round,
      index,
      validIds: lexiconValidEntryIds(lexicon, round.criteria),
      state: party.lexiconChain,
      turnMs: turnSec * 1000,
      allowRetry: typeof item?.chainAllowRetry === "boolean" ? item.chainAllowRetry : round.allowRetry,
      spellingTolerance: typeof item?.spellingTolerance === "boolean" ? item.spellingTolerance : round.spellingTolerance,
    };
  }

  /** * Arms the timer of the current turn; when it fires, the player is eliminated (if still due). */
  private armChainTimer(party: Party, pack: QuizPack): void {
    this.clearChainTimer(party.id);
    const state = party.lexiconChain;
    if (!state || state.phase !== "playing" || state.turnEndsAt === null) {
      if (state?.phase === "over") this.awardChainPoints(party, state);
      return;
    }
    const serial = state.turnSerial;
    const delay = Math.max(0, state.turnEndsAt + CHAIN_GRACE_MS - Date.now());
    const timer = setTimeout(() => {
      this.chainTimers.delete(party.id);
      if (party.lexiconChain !== state || state.turnSerial !== serial) return;
      try {
        const ctx = this.lexiconChainContext(party, pack);
        if (timeoutChainTurn(state, Date.now(), ctx.turnMs, ctx.validIds.size)) {
          this.touch(party);
          this.armChainTimer(party, pack);
          this.broadcast(party);
        } else {
          this.armChainTimer(party, pack);
        }
      } catch {
        /* * Manche changed meanwhile: nothing to do. */
      }
    }, delay + 5);
    this.chainTimers.set(party.id, timer);
  }

  /** * Adds the manche points to the players once, when the patate chaude is over. */
  private awardChainPoints(party: Party, state: ChainState): void {
    if (state.awarded) return;
    state.awarded = true;
    for (const [playerId, pts] of state.points) {
      const player = party.players.get(playerId);
      if (player) player.score += pts;
    }
  }

  /** * Pack of the running patate chaude, for kicks/merges that do not carry the pack map. */
  private readonly lastChainPack = new Map<string, QuizPack>();

  hostChainStart(party: Party, pack: QuizPack): void {
    const ctx = this.lexiconChainContext(party, pack);
    this.lastChainPack.set(party.id, pack);
    startChain(ctx.state, [...party.players.keys()], Date.now(), ctx.turnMs);
    this.touch(party);
    this.armChainTimer(party, pack);
    this.broadcast(party);
  }

  playerChainSubmit(party: Party, pack: QuizPack, playerId: string, text: string): ChainAttempt {
    const ctx = this.lexiconChainContext(party, pack);
    const attempt = submitChainWord(
      ctx.state,
      playerId,
      text,
      { index: ctx.index, validIds: ctx.validIds, spellingTolerance: ctx.spellingTolerance, allowRetry: ctx.allowRetry, turnMs: ctx.turnMs },
      Date.now(),
    );
    this.touch(party);
    if (attempt.outcome !== "rejected") this.armChainTimer(party, pack);
    this.broadcast(party);
    return attempt;
  }

  /** * Kick / merge during a patate chaude: the game goes on without that player. */
  private dropFromChain(party: Party, playerId: string, packs?: Map<string, QuizPack>): void {
    const state = party.lexiconChain;
    if (!state || state.phase !== "playing") return;
    const pack = packs ? quizPackFromLoadedId(packs, party.loadedPackId) : this.lastChainPack.get(party.id) ?? null;
    if (!pack) return;
    try {
      const ctx = this.lexiconChainContext(party, pack);
      dropChainPlayer(state, playerId, Date.now(), ctx.turnMs, ctx.validIds.size);
      this.armChainTimer(party, pack);
    } catch {
      /* * Not a chain round any more. */
    }
  }

  /** * The player's own words and their status (never broadcast: words stay private until the reveal). */
  playerLexiconWords(party: Party, pack: QuizPack, playerId: string): LexiconWord[] {
    const ctx = this.lexiconListContext(party, pack);
    const decisions = ctx.state.decisions;
    return (ctx.state.words.get(playerId) ?? []).map((w) =>
      w.status === "unknown" && decisions.has(w.normalized)
        ? { ...w, decision: decisions.get(w.normalized) }
        : w,
    );
  }

  /**
   * * Host merge of two players, for a player who lost his token for good (dead phone, cleared
   *   browser) and joined again. The most recent player survives: his token is the live one.
   *   Points add up; pseudo and team come from the player the host picked. The older player is
   *   removed like a kick, and his in-flight state for the current question goes to the survivor
   *   when the survivor has none.
   *   INCERTAIN: Jarvis, 2026-12-31, fusion de joueurs (survivant = plus récent, points additionnés,
   *   avatar et son de buzz du survivant), à confirmer par Minipen
   */
  adminMergePlayers(
    party: Party,
    opts: { playerIds: [string, string]; displayNameFrom: string; teamFrom: string },
  ): { survivorId: string; removedId: string } {
    const [idA, idB] = opts.playerIds.map((id) => id.trim()) as [string, string];
    if (idA === idB) {
      throw Object.assign(new Error("Choisis deux joueurs différents."), { code: "BAD_MERGE" });
    }
    const a = party.players.get(idA);
    const b = party.players.get(idB);
    if (a === undefined || b === undefined) {
      throw Object.assign(new Error("Ce joueur n'est plus dans la partie."), { code: "PLAYER_GONE" });
    }
    const pickFrom = (id: string): Player => {
      const trimmed = id.trim();
      if (trimmed === a.id) return a;
      if (trimmed === b.id) return b;
      throw Object.assign(new Error("Le pseudo et l'équipe viennent d'un des deux joueurs."), {
        code: "BAD_MERGE",
      });
    };
    const nameSource = pickFrom(opts.displayNameFrom);
    const teamSource = pickFrom(opts.teamFrom);
    const [older, survivor] = a.joinedAt <= b.joinedAt ? [a, b] : [b, a];
    const removedId = older.id;

    survivor.score += older.score;
    survivor.displayName = nameSource.displayName;
    survivor.teamId = teamSource.teamId;

    const moveEntry = <V>(map: Map<string, V> | undefined): void => {
      if (map === undefined) return;
      const value = map.get(removedId);
      if (value !== undefined && !map.has(survivor.id)) map.set(survivor.id, value);
      map.delete(removedId);
    };
    moveEntry(party.buzzQuizGuess);
    moveEntry(party.quizPicksThisQuestion);
    moveEntry(party.quizValidationsThisQuestion);
    party.clockSync.delete(removedId);
    if (party.readyPlayers.delete(removedId)) party.readyPlayers.add(survivor.id);
    if (party.quizLockedOutPlayerIds?.delete(removedId) === true) {
      party.quizLockedOutPlayerIds.add(survivor.id);
    }
    party.buzzOrder = [...new Set(party.buzzOrder.map((id) => (id === removedId ? survivor.id : id)))];
    const seenPending = new Set<string>();
    party.pendingBuzzQueue = party.pendingBuzzQueue
      .map((p) => (p.playerId === removedId ? { ...p, playerId: survivor.id } : p))
      .filter((p) => (seenPending.has(p.playerId) ? false : (seenPending.add(p.playerId), true)));
    if (party.quizHandPlayerId === removedId) party.quizHandPlayerId = survivor.id;
    if (party.decidedBuzzWinnerId === removedId) party.decidedBuzzWinnerId = survivor.id;

    // * The surviving row keeps playing the patate chaude in place of the removed one.
    const chain = party.lexiconChain;
    if (chain && chain.phase === "playing") {
      chain.order = chain.order.map((id) => (id === removedId ? survivor.id : id)).filter((id, i, a) => a.indexOf(id) === i);
      chain.alive = chain.alive.map((id) => (id === removedId ? survivor.id : id)).filter((id, i, a) => a.indexOf(id) === i);
      if (chain.currentPlayerId === removedId) chain.currentPlayerId = survivor.id;
      const pts = chain.points.get(removedId);
      if (pts !== undefined) {
        chain.points.set(survivor.id, (chain.points.get(survivor.id) ?? 0) + pts);
        chain.points.delete(removedId);
      }
    }
    party.players.delete(removedId);
    this.touch(party);
    this.notify(party.id, party, { kind: "player_kicked", playerId: removedId });
    return { survivorId: survivor.id, removedId };
  }

  patchPlayerSelf(
    party: Party,
    playerId: string,
    body: {
      displayName?: string | undefined;
      teamId?: number | null | undefined;
      avatarKey?: string | undefined;
      buzzSoundKey?: string | undefined;
    },
  ): Player {
    const player = party.players.get(playerId);
    if (!player)
      throw Object.assign(new Error("PLAYER_GONE"), { code: "PLAYER_GONE" });

    if (typeof body.displayName === "string") {
      const nextName = body.displayName.trim().slice(0, 48);
      if (nextName.length < 2)
        throw Object.assign(new Error("INVALID_NAME"), { code: "INVALID_NAME" });
      if (nextName !== player.displayName) {
        if (!party.allowRename)
          throw Object.assign(new Error("FORBIDDEN"), { code: "FORBIDDEN" });
        player.displayName = nextName;
      }
    }

    if (body.teamId !== undefined) {
      if (body.teamId !== player.teamId && !party.allowTeamChange) {
        throw Object.assign(new Error("FORBIDDEN"), { code: "FORBIDDEN" });
      }
      const teamChoice = normalizeTeamChoice(body.teamId, party.maxTeams);
      if (!teamChoice.ok)
        throw Object.assign(new Error(teamChoice.code), { code: teamChoice.code });
      player.teamId = teamChoice.teamId;
    }

    if (typeof body.avatarKey === "string") {
      const nextKey = requireParsedAvatarKey(body.avatarKey, {
        includeFamilyAvatars: party.enableFamilyAvatars === true,
      });
      if (nextKey !== player.avatarKey) {
        if (!party.allowRename)
          throw Object.assign(new Error("FORBIDDEN"), { code: "FORBIDDEN" });
        player.avatarKey = nextKey;
      }
    }

    if (typeof body.buzzSoundKey === "string") {
      if (!inferChatAllows(party)) {
        throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
      }
      const nk = this.normalizeBuzzerKey(body.buzzSoundKey);
      if (nk !== player.buzzSoundKey) player.buzzSoundKey = nk;
    }

    this.touch(party);
    this.broadcast(party);
    return player;
  }

  setLoadedPack(party: Party, packId: string | null): void {
    party.loadedPackId = packId;
    this.touch(party);
    this.broadcast(party);
  }

  /** * Host-visible chat bubble (pseudo player id "__host__"); allowed in any phase. */
  appendHostChat(party: Party, textRaw: string): void {
    const text = textRaw.trim().slice(0, 480);
    if (text.length === 0) {
      throw Object.assign(new Error("BAD_MESSAGE"), { code: "BAD_MESSAGE" });
    }
    const entry: ChatEntry = {
      id: nanoid(12),
      playerId: "__host__",
      displayName: "Animateur",
      text,
      at: Date.now(),
    };
    party.chat.push(entry);
    this.touch(party);
    this.broadcast(party);
  }

  appendChat(party: Party, playerId: string, senderName: string, textRaw: string): void {
    if (!inferChatAllows(party)) {
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    }
    const text = textRaw.trim().slice(0, 480);
    if (text.length === 0) {
      throw Object.assign(new Error("BAD_MESSAGE"), { code: "BAD_MESSAGE" });
    }
    const entry: ChatEntry = {
      id: nanoid(12),
      playerId,
      displayName: senderName.slice(0, 48),
      text,
      at: Date.now(),
    };
    party.chat.push(entry);
    this.touch(party);
    this.broadcast(party);
  }

  buzz(party: Party, playerId: string, clientTimestamp: number | undefined, quizChoice?: QuizBuzzChoiceOpts): void {
    if (party.liveRoundPausedAt != null) {
      throw Object.assign(new Error("La manche est en pause."), { code: "BAD_PHASE" });
    }
    if (party.state === "round_active" && !party.buzzWindowOpen) {
      this.maybeOpenBuzzAfterCountdown(party);
    }
    if (!(party.state === "round_active" && party.buzzWindowOpen)) {
      throw Object.assign(new Error("NO_BUZZ"), { code: "NO_BUZZ" });
    }
    const player = party.players.get(playerId);
    if (!player)
      throw Object.assign(new Error("PLAYER_GONE"), { code: "PLAYER_GONE" });
    
    const quizMode = quizChoice?.quizMode ?? resolveQuizAnswerMode(party);
    if (quizMode === "everyone") {
      const alreadyValidated = party.quizValidationsThisQuestion?.has(playerId) === true;
      if (alreadyValidated) {
        throw Object.assign(new Error("Réponse déjà validée pour cette question."), {
          code: "QUIZ_ALREADY_VALIDATED",
        });
      }
    }

    if (quizMode === "speed" && lockedOutSet(party).has(playerId)) {
      throw Object.assign(new Error("Tu ne peux plus buzzer sur cette question."), {
        code: "QUIZ_LOCKED_OUT",
      });
    }

    const alreadyInQueue = party.buzzOrder.some((pid) => pid === playerId);
    const alreadyPending = party.pendingBuzzQueue.some((b) => b.playerId === playerId);
    if (quizMode !== "everyone" && (alreadyInQueue || alreadyPending)) {
      return;
    }
    if (quizMode === "everyone" && (alreadyInQueue || alreadyPending)) {
      throw Object.assign(new Error("Réponse déjà validée pour cette question."), {
        code: "QUIZ_ALREADY_VALIDATED",
      });
    }

    const len = quizChoice?.choicesLen;
    const choiceRequired = typeof len === "number" && len >= 1 && quizMode !== "speed";
    if (choiceRequired) {
      const ix = quizChoice?.choiceIndex;
      if (
        typeof ix !== "number" ||
        !Number.isInteger(ix) ||
        ix < 0 ||
        ix >= len
      ) {
        throw Object.assign(
          new Error("Choix de réponse requis pour buzzer sur ce QCM."),
          { code: "QUIZ_CHOICE_REQUIRED" },
        );
      }
    }

    const nowMs = Date.now();
    const arrivedAt = nowMs;
    const sync = party.clockSync.get(playerId);
    const estimatedAt = clientTimestamp !== undefined
      ? computeEstimatedTimestamp(clientTimestamp, arrivedAt, sync, nowMs)
      : arrivedAt;

    if (party.buzzWindowOpenedAt !== null && estimatedAt < party.buzzWindowOpenedAt) {
      throw Object.assign(
        new Error("Buzz estimé avant l'ouverture de la fenêtre."),
        { code: "BUZZ_TOO_EARLY" },
      );
    }

    const pickedIndex = quizMode === "speed" ? undefined : quizChoice?.choiceIndex;
    if (typeof pickedIndex === "number") {
      if (!party.quizPicksThisQuestion) party.quizPicksThisQuestion = new Map();
      party.quizPicksThisQuestion.set(playerId, pickedIndex);
    }
    if (quizMode === "everyone" && typeof pickedIndex === "number") {
      if (!party.quizValidationsThisQuestion) party.quizValidationsThisQuestion = new Map();
      party.quizValidationsThisQuestion.set(playerId, {
        choiceIndex: pickedIndex,
        estimatedAt,
        arrivedAt,
      });
    }

    if (party.buzzGraceWindowMs === 0) {
      const ix = quizMode === "speed" ? undefined : quizChoice?.choiceIndex;
      if (typeof ix === "number" && typeof len === "number" && len >= 1) {
        party.buzzQuizGuess.set(playerId, ix);
      }
      if (party.decidedBuzzWinnerId === null) {
        party.decidedBuzzWinnerId = playerId;
      }
      party.buzzOrder.push(playerId);
      if (quizMode === "speed") {
        party.quizHandPlayerId = currentSpeedHandPlayerId(party.buzzOrder, lockedOutSet(party));
      }
      this.touch(party);
      this.broadcast(party);
      this.notify(party.id, party, { kind: "buzz_fx", playerId });
      return;
    }

    const pendingBuzz: PendingBuzz = {
      playerId,
      clientTimestamp: clientTimestamp ?? arrivedAt,
      arrivedAt,
      estimatedAt,
      quizChoiceIndex: quizChoice?.choiceIndex,
    };
    party.pendingBuzzQueue.push(pendingBuzz);

    if (party.buzzWindowFirstBuzzAt === null) {
      party.buzzWindowFirstBuzzAt = arrivedAt;
    }

    this.touch(party);
    this.broadcast(party);
    this.notify(party.id, party, { kind: "buzz_fx", playerId });
    this.scheduleGraceFinalize(party);

    console.log(`[buzz-sync] Player ${playerId} buzzed: clientTs=${clientTimestamp}, arrivedAt=${arrivedAt}, estimatedAt=${estimatedAt}, offset=${sync?.offsetMs ?? 'N/A'}, RTT=${sync?.minRttMs ?? 'N/A'}, compensation=${arrivedAt - estimatedAt}ms`);
  }

  finalizeBuzzDecision(party: Party): void {
    if (party.pendingBuzzQueue.length === 0) return;

    const ranked = rankBuzzByEstimatedTime(party.pendingBuzzQueue);
    
    console.log(`[buzz-sync] Decision for ${ranked.length} buzz(es):`);
    ranked.forEach((b, i) => {
      const timeDiff = i > 0 ? b.estimatedAt - ranked[0].estimatedAt : 0;
      console.log(`  ${i + 1}. Player ${b.playerId}: estimatedAt=${b.estimatedAt}, arrivedAt=${b.arrivedAt}, diff=${timeDiff}ms`);
    });

    for (const buzz of ranked) {
      party.buzzOrder.push(buzz.playerId);
      if (buzz.quizChoiceIndex !== undefined) {
        party.buzzQuizGuess.set(buzz.playerId, buzz.quizChoiceIndex);
      }
    }
    party.decidedBuzzWinnerId = ranked[0].playerId;
    if (resolveQuizAnswerMode(party) === "speed") {
      party.quizHandPlayerId = currentSpeedHandPlayerId(party.buzzOrder, lockedOutSet(party));
    }

    if (ranked.length >= 2) {
      const gap = ranked[1].estimatedAt - ranked[0].estimatedAt;
      party.lastBuzzGapMs = gap < 1000 && gap >= 0 ? gap : null;
    } else {
      party.lastBuzzGapMs = null;
    }

    party.pendingBuzzQueue = [];
    party.buzzWindowFirstBuzzAt = null;
    this.clearGraceFinalizeTimer(party.id);

    this.touch(party);
    this.broadcast(party);
    this.notify(party.id, party, { kind: "buzz_decision" } as PartyNotifyMeta);

    if (ranked.length >= 2) {
      const gap = ranked[1].estimatedAt - ranked[0].estimatedAt;
      if (gap < 1000) {
        console.log(`[buzz-sync] Gap between 1st and 2nd: ${gap}ms (< 1s, will be displayed)`);
      }
    }
  }

  /**
   * * One clock tick for the live round: pauses, ready timeout, buzzer countdown,
   *   and the grace window. The grace window closes here even if nobody buzzes again.
   */
  tickLiveRound(party: Party, pack: QuizPack | null): void {
    if (party.state !== "round_active") return;
    if (party.liveRoundPausedAt != null) return;
    if (party.nextQuestionCountdownStartedAt !== null) {
      this.maybeFinishNextQuestionCountdown(party, pack);
    }
    if (party.countdownStartedAt === null && party.readyPhaseStartedAt !== null) {
      this.maybeStartCountdownIfReady(party);
    }
    if (party.countdownStartedAt !== null && !party.buzzWindowOpen) {
      this.maybeOpenBuzzAfterCountdown(party);
    }
    if (party.pendingBuzzQueue.length > 0) {
      this.maybeFinalizeBuzzDecision(party);
    }
  }

  maybeFinalizeBuzzDecision(party: Party): boolean {
    if (party.buzzWindowFirstBuzzAt === null || party.pendingBuzzQueue.length === 0) {
      return false;
    }

    const nowMs = Date.now();
    const elapsedSinceFirstBuzz = nowMs - party.buzzWindowFirstBuzzAt;
    
    const allBuzzed = party.pendingBuzzQueue.length + party.buzzOrder.length >= party.players.size;
    
    if (allBuzzed || elapsedSinceFirstBuzz >= party.buzzGraceWindowMs) {
      this.finalizeBuzzDecision(party);
      return true;
    }

    return false;
  }

  resetBuzzBoard(party: Party): void {
    this.clearBuzzQueue(party);
    this.touch(party);
    this.broadcast(party);
  }

  adminSetBuzzOpen(party: Party, open: boolean): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    }
    const wasOpen = party.buzzWindowOpen;
    party.buzzWindowOpen = open;
    if (open) {
      if (party.mancheResultOpen !== true) party.winnerDisplay = null;
      this.revealHeldQuestion(party);
      party.buzzWindowOpenedAt = Date.now();
      // * Reopening the buzzer ends the previous winner highlight. Closing keeps it.
      if (!wasOpen) {
        party.decidedBuzzWinnerId = null;
        party.lastBuzzGapMs = null;
      }
    } else {
      this.clearBuzzQueue(party, { keepWinnerHighlight: true });
      party.buzzWindowOpenedAt = null;
    }
    this.touch(party);
    this.broadcast(party);
  }

  adminSetAutoOpenBuzzOnCueAdvance(party: Party, enabled: boolean): void {
    party.autoOpenBuzzOnCueAdvance = enabled;
    this.touch(party);
    this.broadcast(party);
  }

  adminSetAutoAdvanceQuizWhenAllBuzzed(party: Party, enabled: boolean): void {
    party.autoAdvanceQuizWhenAllBuzzed = enabled;
    this.touch(party);
    this.broadcast(party);
  }

  adminSetBroadcastDisplay(
    party: Party,
    patch: {
      broadcastShowRanking?: boolean;
      broadcastShowScores?: boolean;
      playerShowScores?: boolean;
      highlightBuzzWinner?: boolean;
      broadcastViewModeGlobal?: BroadcastViewMode;
    },
  ): void {
    if (
      patch.broadcastViewModeGlobal === "team" &&
      (party.maxTeams === null || party.maxTeams < 2)
    ) {
      throw Object.assign(new Error("Vue par équipe indisponible sans équipes."), {
        code: "TEAMS_DISABLED",
      });
    }
    if (patch.broadcastShowRanking !== undefined) {
      party.broadcastShowRanking = patch.broadcastShowRanking;
    }
    if (patch.broadcastShowScores !== undefined) {
      party.broadcastShowScores = patch.broadcastShowScores;
    }
    if (patch.playerShowScores !== undefined) {
      party.playerShowScores = patch.playerShowScores;
    }
    if (patch.highlightBuzzWinner !== undefined) {
      party.highlightBuzzWinner = patch.highlightBuzzWinner;
    }
    if (patch.broadcastViewModeGlobal !== undefined) {
      party.broadcastViewModeGlobal = patch.broadcastViewModeGlobal;
    }
    this.touch(party);
    this.broadcast(party);
  }

  /** * Sets one manche's projector grouping. Does not change `broadcastViewModeGlobal`. */
  adminSetMancheBroadcastView(
    party: Party,
    mancheId: string,
    mode: BroadcastViewMode | null,
  ): void {
    if (mode === "team" && (party.maxTeams === null || party.maxTeams < 2)) {
      throw Object.assign(new Error("Vue par équipe indisponible sans équipes."), {
        code: "TEAMS_DISABLED",
      });
    }
    const item = party.mancheScript.find((manche) => manche.id === mancheId);
    if (item === undefined) {
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    }
    item.broadcastViewMode = mode;
    this.touch(party);
    this.broadcast(party);
  }

  /** * Sets QCM mode and speed bonus on one manche. Non-quiz manches ignore the bonus. */
  adminSetMancheQuizMode(
    party: Party,
    mancheId: string,
    quizMode: "speed" | "everyone" | null,
    speedBonusEnabled: boolean,
  ): void {
    const item = party.mancheScript.find((manche) => manche.id === mancheId);
    if (item === undefined) {
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    }
    // INCERTAIN: FB Coding Agent, 24/12/2026, modification du mode QCM autorisée tant que la manche n'est pas la manche active en cours, à confirmer par Minipen
    if (party.activeMancheId === mancheId && party.state === "round_active") {
      throw Object.assign(new Error("Le mode QCM est figé pendant la manche."), {
        code: "BAD_PHASE",
      });
    }
    item.quizMode = quizMode;
    item.speedBonusEnabled = quizMode === "everyone" && speedBonusEnabled === true;
    this.touch(party);
    this.broadcast(party);
  }

  adminSetBuzzGraceWindow(party: Party, durationMs: number): void {
    if (durationMs < 0 || durationMs > 1000) {
      throw Object.assign(
        new Error("Grace window must be between 0 and 1000 ms."),
        { code: "VALIDATION" },
      );
    }
    party.buzzGraceWindowMs = durationMs;
    // * The armed delay was computed from the previous duration.
    this.clearGraceFinalizeTimer(party.id);
    this.scheduleGraceFinalize(party);
    this.touch(party);
    this.broadcast(party);
  }

  adminCycleBuzzSoundMode(party: Party): void {
    const current = party.buzzSound.buzzSoundMode;
    const next = current === "players" ? "animation" : current === "animation" ? "both" : "players";
    party.buzzSound.buzzSoundMode = next;
    this.touch(party);
    this.broadcast(party);
  }

  updatePlayerClockSync(party: Party, playerId: string, offsetMs: number, rttMs: number): void {
    const existing = party.clockSync.get(playerId);
    const nowMs = Date.now();
    const updated = { offsetMs, minRttMs: rttMs, lastSyncAt: nowMs };
    
    if (!existing || rttMs < existing.minRttMs) {
      party.clockSync.set(playerId, updated);
    } else {
      party.clockSync.set(playerId, { ...existing, lastSyncAt: nowMs });
    }
    
    this.touch(party);
  }

  /**
   * * Everyone mode: once every connected player has validated, score the question.
   *   Advances only when `autoAdvanceQuizWhenAllBuzzed` is on.
   */
  maybeFinishEveryoneQuiz(party: Party, pack: QuizPack): void {
    if (resolveQuizAnswerMode(party) !== "everyone") return;
    if (party.state !== "round_active" || !party.buzzWindowOpen) return;
    const totalBuzzed = party.buzzOrder.length + party.pendingBuzzQueue.length;
    if (totalBuzzed >= party.players.size && party.players.size > 0 && party.pendingBuzzQueue.length > 0) {
      this.finalizeBuzzDecision(party);
    }
    const nPlayers = party.players.size;
    if (nPlayers === 0) return;
    const validated = party.quizValidationsThisQuestion?.size ?? 0;
    if (validated < nPlayers) return;
    this.scoreEveryoneQuizIfNeeded(party, pack);
    this.touch(party);
    this.broadcast(party);
    if (!party.autoAdvanceQuizWhenAllBuzzed) return;
    try {
      this.adminAdvanceCue(party, pack);
    } catch {
      /* ROUND_EXHAUSTED */
    }
  }

  /**
   * * When `autoAdvanceQuizWhenAllBuzzed` is on and the current cue is a quiz (QCM), resolves every buzz with an
   *   automatic good/bad vs `correctIndex`, awards points, notifies verdict + toast, then advances the cue — if
   *   the manche has no next step, `adminAdvanceCue` errors are swallowed so scores still hold.
   */
  maybeAutoResolveQuizWhenEveryPlayerBuzzed(party: Party, pack: QuizPack | null): void {
    if (pack === null) return;
    if (resolveQuizAnswerMode(party) === "everyone") {
      this.maybeFinishEveryoneQuiz(party, pack);
      return;
    }
    if (resolveQuizAnswerMode(party) === "speed") return;
    if (!party.autoAdvanceQuizWhenAllBuzzed) return;
    if (party.state !== "round_active" || !party.buzzWindowOpen) return;
    
    const totalBuzzed = party.buzzOrder.length + party.pendingBuzzQueue.length;
    if (totalBuzzed >= party.players.size && party.players.size > 0 && party.pendingBuzzQueue.length > 0) {
      this.finalizeBuzzDecision(party);
    }

    const ri = party.currentRoundIndex;
    const qi = party.currentQuestionIndex;
    if (ri === null || qi === null || ri < 0 || qi < 0 || ri >= pack.rounds.length) return;
    const round = pack.rounds[ri];
    if (!isQuizRound(round)) return;
    const q = round.questions[qi];
    if (q === undefined) return;
    const ci = q.correctIndex;
    if (typeof ci !== "number" || ci < 0 || ci >= q.choices.length) return;
    const nPlayers = party.players.size;
    if (nPlayers === 0) return;
    if (party.buzzOrder.length !== nPlayers) return;
    const buzzed = new Set(party.buzzOrder);
    if (buzzed.size !== nPlayers) return;
    for (const id of party.players.keys()) {
      if (!buzzed.has(id)) return;
    }

    const orderSnapshot = [...party.buzzOrder];
    const extras: PartyNotifyMeta[] = [];
    for (const pid of orderSnapshot) {
      const guess = party.buzzQuizGuess.get(pid);
      const good = typeof guess === "number" && guess === ci;
      if (good) {
        const pl = party.players.get(pid);
        if (pl) pl.score = Math.max(0, pl.score + q.points);
        // INCERTAIN: en mode auto, le point affiché est le premier bon de la file de buzz.
        if (party.pendingPointAward === null) this.notePointAward(party, pid, q.points);
      }
      extras.push({
        kind: "buzz_verdict",
        playerId: pid,
        verdict: good ? "good" : "bad",
      });
      extras.push({ kind: "quiz_auto_toast", playerId: pid, correct: good });
      if (party.buzzSound.playVerdictSounds) {
        const keys = good ? party.buzzSound.allowedGoodKeys : party.buzzSound.allowedBadKeys;
        if (keys.length > 0) {
          const pickKey = keys[Math.floor(Math.random() * keys.length)]!;
          const sfx = this.buzzCatalog.byKey.get(pickKey);
          if (sfx) {
            const url = resolveBuzzSoundPublicUrl(sfx).trim();
            if (url !== "") extras.push({ kind: "answer_fx", url });
          }
        }
      }
    }
    this.clearBuzzQueue(party);
    this.syncActiveQuizProgressIntoScriptItem(party);
    this.touch(party);
    this.notify(party.id, party, extras);
    try {
      this.adminAdvanceCue(party, pack);
    } catch {
      /* ROUND_EXHAUSTED ou fin de manche — état déjà notifié (scores + file vide). */
    }
  }

  /** * Guess whether the current cue can use the buzz queue (QCM, oral, blind, progressive clue — not vidéo seule or reveal slide). */
  private surfaceSupportsBuzz(party: Party, pack: QuizPack): boolean {
    const ri = party.currentRoundIndex;
    const qi = party.currentQuestionIndex;
    if (ri === null || qi === null || ri < 0 || qi < 0 || ri >= pack.rounds.length) return false;
    const round = pack.rounds[ri];
    if (round === undefined) return false;
    if (isVideoRound(round)) return false;
    if (
      isQuizRound(round) ||
      isFreeBuzzRound(round) ||
      isAudioBlindRound(round) ||
      isImageBuzzRound(round)
    ) {
      return true;
    }
    if (isProgressiveGuessRound(round)) {
      const decoded = progressiveGuessDecode(round, qi);
      return decoded !== null && decoded.clueIndex !== null;
    }
    return false;
  }

  /**
   * * Clears any buzz queue, then either starts the next-question pause or applies the buzz policy.
   *   `gap: false` is the first cue of a manche (launch, video replay, script load) — no pause.
   */
  private reopenBuzzAccordingToCueAdvancePolicy(
    party: Party,
    pack: QuizPack | null,
    opts?: { gap?: boolean },
  ): void {
    this.clearBuzzQueue(party);
    party.buzzWindowOpen = false;
    this.clearReadyPhase(party);
    if (opts?.gap !== false && party.appliedNextQuestionCountdownSec > 0) {
      party.pointAward = party.pendingPointAward;
      party.pendingPointAward = null;
      party.nextQuestionCountdownStartedAt = Date.now();
      return;
    }
    party.pendingPointAward = null;
    this.openBuzzPolicyAfterGap(party, pack);
  }

  /**
   * * After the between-question pause: optional « Prêt ? », otherwise the pre-buzzer countdown when auto-open is on.
   */
  private openBuzzPolicyAfterGap(party: Party, pack: QuizPack | null): void {
    party.nextQuestionCountdownStartedAt = null;
    party.pointAward = null;
    // * A winner flag left over from « Fin de question » must not stick once the
    //   setting is « Fin de manche »: the podium is `mancheResultOpen`, not this flag.
    if (party.mancheResultOpen !== true) party.winnerDisplay = null;
    const canBuzz = pack !== null && this.surfaceSupportsBuzz(party, pack);
    if (party.readyCheckEnabled && canBuzz) {
      this.beginReadyPhase(party);
      return;
    }
    if (canBuzz && party.autoOpenBuzzOnCueAdvance) {
      this.releaseBuzzerAfterReady(party);
      return;
    }
    party.buzzWindowOpen = false;
    this.clearReadyPhase(party);
    // * Manual control keeps the buzzer closed. The first cue has no previous
    //   question to hold, so it must still be on screen — otherwise every client
    //   looks like the pack was never loaded. A held next question stays hidden
    //   until the buzzer opens.
    if (party.questionHold == null) party.questionRevealed = true;
  }

  /** * Opens the « Prêt ? » step. Every connected player starts orange. */
  private beginReadyPhase(party: Party): void {
    const tagline = pickReadyPhaseTagline(party.lastReadyPhaseTagline ?? null, Math.random());
    party.readyPhaseTagline = tagline;
    party.lastReadyPhaseTagline = tagline;
    party.readyPlayers.clear();
    party.readyPhaseStartedAt = Date.now();
    party.countdownStartedAt = null;
    party.buzzWindowOpen = false;
  }

  /** * True while players can still toggle « Prêt ? » and the buzzer countdown has not started. */
  private readyPhaseIsWaiting(party: Party): boolean {
    return (
      party.readyCheckEnabled &&
      party.readyPhaseStartedAt !== null &&
      party.countdownStartedAt === null &&
      !party.buzzWindowOpen &&
      party.nextQuestionCountdownStartedAt === null
    );
  }

  /**
   * * Drops ready marks for players who left.
   *   The roster is the connected set: only those players must be green.
   */
  private everyoneConnectedIsReady(party: Party): boolean {
    for (const id of party.readyPlayers) {
      if (!party.players.has(id)) party.readyPlayers.delete(id);
    }
    return party.players.size > 0 && party.readyPlayers.size >= party.players.size;
  }

  /** * Drops a running next-question pause without touching the §4.5 leader screen. */
  private clearNextQuestionPause(party: Party): void {
    party.nextQuestionCountdownStartedAt = null;
    party.pointAward = null;
    party.pendingPointAward = null;
  }

  /**
   * * Freezes both countdown lengths for the question that is starting.
   *   INCERTAIN: a mid-party edit applies on the next question (CDC §4.5 / CA-49), not on the question already showing.
   */
  private lockCountdownSettingsForQuestion(party: Party): void {
    party.appliedCountdownDurationSec = party.countdownDurationSec;
    party.appliedNextQuestionCountdownSec = party.nextQuestionCountdownSec;
  }

  /** * Drops the held cue the moment the buzzer opens. Closing the buzzer does not restore it. */
  private revealHeldQuestion(party: Party): void {
    party.questionHold = null;
    party.quizResult = null;
    party.questionRevealed = true;
  }

  /** * Snapshots the quiz that is leaving the screen, before the queue is cleared. */
  private captureQuizResult(
    party: Party,
    pack: QuizPack,
    roundIndex: number,
    questionIndex: number,
  ): Party["quizResult"] {
    const round = pack.rounds[roundIndex];
    if (round === undefined || !isQuizRound(round)) return null;
    const question = round.questions[questionIndex];
    if (question === undefined) return null;
    const byPlayer = new Map<string, number>();
    for (const [playerId, choiceIndex] of party.quizPicksThisQuestion ?? []) {
      byPlayer.set(playerId, choiceIndex);
    }
    for (const [playerId, choiceIndex] of party.buzzQuizGuess) {
      if (!byPlayer.has(playerId)) byPlayer.set(playerId, choiceIndex);
    }
    for (const pending of party.pendingBuzzQueue) {
      if (typeof pending.quizChoiceIndex === "number" && !byPlayer.has(pending.playerId)) {
        byPlayer.set(pending.playerId, pending.quizChoiceIndex);
      }
    }
    for (const [playerId, stamp] of party.quizValidationsThisQuestion ?? []) {
      byPlayer.set(playerId, stamp.choiceIndex);
    }
    const picks = [...byPlayer.entries()].map(([playerId, choiceIndex]) => ({
      playerId,
      choiceIndex,
    }));
    const quizMode = resolveQuizAnswerMode(party);
    const fastestId = fastestCorrectPlayerId(
      party.quizValidationsThisQuestion,
      question.correctIndex,
    );
    return {
      correctChoiceIndex: question.correctIndex,
      counts: buildQuizChoiceCounts(
        question.choices.length,
        picks.map((pick) => pick.choiceIndex),
      ),
      picks,
      quizMode,
      winnerPlayerId: party.quizSpeedWinnerId ?? null,
      fastestCorrectPlayerId: fastestId,
      correctAnswerLabel: question.choices[question.correctIndex] ?? "",
    };
  }

  /** * Clears per-question speed / everyone state when a new cue starts. */
  private resetQuizModeQuestionState(party: Party): void {
    party.quizLockedOutPlayerIds = new Set();
    party.quizHandPlayerId = null;
    party.quizValidationsThisQuestion = new Map();
    party.quizEveryoneScored = false;
    party.quizSpeedWinnerId = null;
  }

  /**
   * * Speed mode: the player with the hand submits a choice.
   *   Wrong answers lock that player out and pass the hand; a correct answer scores and closes the buzzer.
   */
  submitQuizAnswer(
    party: Party,
    playerId: string,
    choiceIndex: number,
    pack: QuizPack,
  ): void {
    if (party.liveRoundPausedAt != null) {
      throw Object.assign(new Error("La manche est en pause."), { code: "BAD_PHASE" });
    }
    if (!(party.state === "round_active" && party.buzzWindowOpen)) {
      throw Object.assign(new Error("NO_BUZZ"), { code: "NO_BUZZ" });
    }
    if (resolveQuizAnswerMode(party) !== "speed") {
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    }
    const player = party.players.get(playerId);
    if (!player) {
      throw Object.assign(new Error("PLAYER_GONE"), { code: "PLAYER_GONE" });
    }
    if (lockedOutSet(party).has(playerId)) {
      throw Object.assign(new Error("Tu ne peux plus répondre à cette question."), {
        code: "QUIZ_LOCKED_OUT",
      });
    }
    const hand = currentSpeedHandPlayerId(party.buzzOrder, lockedOutSet(party));
    party.quizHandPlayerId = hand;
    if (hand !== playerId) {
      throw Object.assign(new Error("Tu n'as pas la main."), { code: "QUIZ_NO_HAND" });
    }
    const ri = party.currentRoundIndex;
    const qi = party.currentQuestionIndex;
    if (ri === null || qi === null || ri < 0 || qi < 0 || ri >= pack.rounds.length) {
      throw Object.assign(new Error("BAD_QUESTION"), { code: "BAD_QUESTION" });
    }
    const round = pack.rounds[ri];
    if (round === undefined || !isQuizRound(round)) {
      throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
    }
    const question = round.questions[qi];
    if (question === undefined) {
      throw Object.assign(new Error("BAD_QUESTION"), { code: "BAD_QUESTION" });
    }
    if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= question.choices.length) {
      throw Object.assign(new Error("Choix de réponse requis pour buzzer sur ce QCM."), {
        code: "QUIZ_CHOICE_REQUIRED",
      });
    }
    if (!party.quizPicksThisQuestion) party.quizPicksThisQuestion = new Map();
    party.quizPicksThisQuestion.set(playerId, choiceIndex);
    party.buzzQuizGuess.set(playerId, choiceIndex);

    const extras: PartyNotifyMeta[] = [];
    if (choiceIndex === question.correctIndex) {
      player.score = Math.max(0, player.score + question.points);
      this.notePointAward(party, playerId, question.points);
      party.quizSpeedWinnerId = playerId;
      party.decidedBuzzWinnerId = playerId;
      extras.push({ kind: "buzz_verdict", playerId, verdict: "good" });
      extras.push({ kind: "quiz_auto_toast", playerId, correct: true });
      party.buzzWindowOpen = false;
      party.buzzWindowOpenedAt = null;
      this.touch(party);
      this.notify(party.id, party, extras);
      this.broadcast(party);
      // INCERTAIN: FB Coding Agent, 24/12/2026, enchaînement auto après bonne réponse Rapidité si « passer seul » / autonome, à confirmer par Minipen
      if (party.autoAdvanceQuizWhenAllBuzzed) {
        try {
          this.adminAdvanceCue(party, pack);
        } catch {
          /* ROUND_EXHAUSTED */
        }
      }
      return;
    }

    // INCERTAIN: FB Coding Agent, 24/12/2026, mauvaise réponse Rapidité = 0 point (pénalité pack non appliquée), à confirmer par Minipen
    if (!party.quizLockedOutPlayerIds) party.quizLockedOutPlayerIds = new Set();
    party.quizLockedOutPlayerIds.add(playerId);
    extras.push({ kind: "buzz_verdict", playerId, verdict: "bad" });
    extras.push({ kind: "quiz_auto_toast", playerId, correct: false });
    const nextHand = currentSpeedHandPlayerId(party.buzzOrder, party.quizLockedOutPlayerIds);
    party.quizHandPlayerId = nextHand;
    if (nextHand === null) {
      // INCERTAIN: FB Coding Agent, 24/12/2026, file vide après mauvaise réponse Rapidité : le buzzer reste ouvert pour les joueurs encore éligibles, à confirmer par Minipen
      party.decidedBuzzWinnerId = null;
    } else {
      party.decidedBuzzWinnerId = nextHand;
    }
    this.touch(party);
    this.notify(party.id, party, extras);
    this.broadcast(party);
  }

  /** * Everyone mode: award pack points, plus the optional +1 speed bonus. */
  scoreEveryoneQuizIfNeeded(party: Party, pack: QuizPack): void {
    if (resolveQuizAnswerMode(party) !== "everyone") return;
    if (party.quizEveryoneScored === true) return;
    const ri = party.currentRoundIndex;
    const qi = party.currentQuestionIndex;
    if (ri === null || qi === null || ri < 0 || qi < 0 || ri >= pack.rounds.length) return;
    const round = pack.rounds[ri];
    if (round === undefined || !isQuizRound(round)) return;
    const question = round.questions[qi];
    if (question === undefined) return;
    const validations = party.quizValidationsThisQuestion ?? new Map();
    if (validations.size === 0) {
      party.quizEveryoneScored = true;
      return;
    }
    for (const [pid, stamp] of validations) {
      if (stamp.choiceIndex !== question.correctIndex) continue;
      const pl = party.players.get(pid);
      if (pl) pl.score = Math.max(0, pl.score + question.points);
      if (party.pendingPointAward === null) this.notePointAward(party, pid, question.points);
    }
    if (resolveSpeedBonusEnabled(party)) {
      const fastest = fastestCorrectPlayerId(validations, question.correctIndex);
      if (fastest !== null) {
        const pl = party.players.get(fastest);
        if (pl) pl.score = Math.max(0, pl.score + 1);
        this.notePointAward(party, fastest, (question.points ?? 0) + 1);
      }
    }
    party.quizEveryoneScored = true;
    this.touch(party);
  }

  /** * Moves to the next cue, starts the pause, then the per-question leader so one snapshot carries both. */
  private commitCueAdvance(party: Party, pack: QuizPack, nextIndex: number, bumpReplay: boolean): void {
    const previousRound = party.currentRoundIndex;
    const previousQuestion = party.currentQuestionIndex;
    if (
      previousRound !== null &&
      previousQuestion !== null &&
      previousRound >= 0 &&
      previousQuestion >= 0
    ) {
      party.questionHold = { roundIndex: previousRound, questionIndex: previousQuestion };
      party.quizResult = this.captureQuizResult(party, pack, previousRound, previousQuestion);
    } else {
      party.questionHold = null;
      party.quizResult = null;
    }
    party.quizPicksThisQuestion = new Map();
    this.resetQuizModeQuestionState(party);
    party.questionRevealed = false;
    party.currentQuestionIndex = nextIndex;
    if (bumpReplay) party.videoReplaySerial += 1;
    this.lockCountdownSettingsForQuestion(party);
    this.reopenBuzzAccordingToCueAdvancePolicy(party, pack);
    if (party.nextQuestionCountdownStartedAt !== null) {
      this.maybeAutoShowWinnerEndOfQuestion(party);
    }
    this.syncActiveQuizProgressIntoScriptItem(party);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Round is over: keep the §4.5 screen and cancel a pause so it cannot cover that screen. */
  private markRoundExhausted(party: Party): void {
    // INCERTAIN: Specs Writer, 2026-10-21, l'écran reste jusqu'à l'action de l'animateur, à confirmer par Minipen
    party.mancheResultOpen = true;
    this.maybeAutoShowWinnerEndOfRound(party);
    this.clearNextQuestionPause(party);
  }

  /** * Triggers winner screen automatically if configured for end-of-question and conditions are met. */
  private maybeAutoShowWinnerEndOfQuestion(party: Party): void {
    if (party.winnerScreenMode === "question" && party.state === "round_active") {
      this.computeAndShowWinner(party);
    }
  }

  /** * Triggers winner screen automatically if configured for end-of-round and conditions are met. */
  private maybeAutoShowWinnerEndOfRound(party: Party): void {
    if (party.winnerScreenMode === "round" && party.state === "round_active") {
      this.computeAndShowWinner(party);
    }
  }

  private syncActiveQuizProgressIntoScriptItem(party: Party): void {
    if (party.activeMancheId === null || party.state !== "round_active") return;
    const item = party.mancheScript.find((m) => m.id === party.activeMancheId);
    if (item === undefined || item.kind !== "pack_quiz") return;
    if (party.currentRoundIndex !== null) item.savedRoundIndex = party.currentRoundIndex;
    if (party.currentQuestionIndex !== null) item.savedQuestionIndex = party.currentQuestionIndex;
  }

  private hydrateRuntimeFromMancheItem(
    party: Party,
    item: MancheCatalogItem,
    packs: Map<string, QuizPack>,
  ): void {
    party.videoReplaySerial += 1;
    if (item.kind === "pack_quiz") {
      const basename = (item.packBasename ?? "").replace(/\.json$/u, "").trim();
      const pack = packs.get(basename);
      if (!pack)
        throw Object.assign(new Error("PACK_NOT_FOUND"), {
          code: "PACK_NOT_FOUND",
        });
      party.loadedPackId = pack.id;
      const ri = Math.min(
        Math.max(item.savedRoundIndex, 0),
        Math.max(pack.rounds.length - 1, 0),
      );
      party.currentRoundIndex = ri;
      const round = pack.rounds[ri];
      if (round === undefined)
        throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
      if (isVideoRound(round)) {
        party.currentQuestionIndex = 0;
      } else if (isFreeBuzzRound(round)) {
        party.currentQuestionIndex = Math.min(Math.max(item.savedQuestionIndex, 0), 100_000);
      } else if (isAudioBlindRound(round)) {
        party.allowPlayerAudioControl = false;
        party.currentQuestionIndex = Math.min(
          Math.max(item.savedQuestionIndex, 0),
          Math.max(round.tracks.length - 1, 0),
        );
      } else if (isImageBuzzRound(round)) {
        party.currentQuestionIndex = Math.min(
          Math.max(item.savedQuestionIndex, 0),
          Math.max(round.slides.length - 1, 0),
        );
      } else if (isProgressiveGuessRound(round)) {
        const maxFlat = progressiveGuessTotalFlatSteps(round);
        party.currentQuestionIndex = Math.min(
          Math.max(item.savedQuestionIndex, 0),
          Math.max(maxFlat - 1, 0),
        );
      } else if (isQuizRound(round)) {
        party.currentQuestionIndex = Math.min(
          Math.max(item.savedQuestionIndex, 0),
          Math.max(round.questions.length - 1, 0),
        );
      } else {
        party.currentQuestionIndex = 0;
      }
      return;
    }
    party.loadedPackId = null;
    party.currentRoundIndex = null;
    party.currentQuestionIndex = null;
  }

  hostAppendManche(
    party: Party,
    draft: Omit<MancheCatalogItem, "id" | "launchMode" | "broadcastViewMode"> & {
      broadcastViewMode?: BroadcastViewMode | null;
      quizMode?: "speed" | "everyone" | null;
      speedBonusEnabled?: boolean;
    },
  ): void {
    const item: MancheCatalogItem = {
      ...draft,
      broadcastViewMode: draft.broadcastViewMode ?? null,
      quizMode: draft.quizMode === "speed" || draft.quizMode === "everyone" ? draft.quizMode : null,
      speedBonusEnabled: draft.speedBonusEnabled === true,
      id: nanoid(12),
      launchMode: null,
    };
    
    if (party.autoPlay.enabled && !party.autoPlay.paused) {
      // Defer the update until after the current item
      const updatedScript = party.autoPlay.pendingScriptUpdates !== null
        ? [...party.autoPlay.pendingScriptUpdates]
        : [...party.mancheScript];
      updatedScript.push(item);
      party.autoPlay.pendingScriptUpdates = updatedScript;
    } else {
      party.mancheScript.push(item);
    }
    
    this.touch(party);
    this.broadcast(party);
  }

  hostRemoveManche(party: Party, mancheId: string): void {
    const targetScript = party.autoPlay.enabled && !party.autoPlay.paused && party.autoPlay.pendingScriptUpdates !== null
      ? party.autoPlay.pendingScriptUpdates
      : party.mancheScript;
      
    const idx = targetScript.findIndex((m) => m.id === mancheId);
    if (idx < 0)
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    
    if (party.autoPlay.enabled && !party.autoPlay.paused) {
      // Defer the update until after the current item
      const updatedScript = party.autoPlay.pendingScriptUpdates !== null
        ? [...party.autoPlay.pendingScriptUpdates]
        : [...party.mancheScript];
      updatedScript.splice(idx, 1);
      party.autoPlay.pendingScriptUpdates = updatedScript;
    } else {
      const removing = party.mancheScript[idx];
      const activePlaying =
        removing.id === party.activeMancheId && party.state === "round_active";
      if (activePlaying) this.syncActiveQuizProgressIntoScriptItem(party);
      party.mancheScript.splice(idx, 1);
      if (removing.id === party.activeMancheId) {
        party.activeMancheId = null;
        party.loadedPackId = null;
        party.currentRoundIndex = null;
        party.currentQuestionIndex = null;
        if (party.state === "round_active") party.state = "lobby";
        party.buzzWindowOpen = false;
        this.clearBuzzQueue(party);
      }
    }
    
    this.touch(party);
    this.broadcast(party);
  }

  hostMoveManche(party: Party, mancheId: string, delta: number): void {
    const targetScript = party.autoPlay.enabled && !party.autoPlay.paused && party.autoPlay.pendingScriptUpdates !== null
      ? party.autoPlay.pendingScriptUpdates
      : party.mancheScript;
      
    const i = targetScript.findIndex((m) => m.id === mancheId);
    if (i < 0)
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    const j = i + delta;
    if (j < 0 || j >= targetScript.length)
      throw Object.assign(new Error("BAD_MOVE"), { code: "BAD_MOVE" });
    
    if (party.autoPlay.enabled && !party.autoPlay.paused) {
      // Defer the update until after the current item
      const updatedScript = party.autoPlay.pendingScriptUpdates !== null
        ? [...party.autoPlay.pendingScriptUpdates]
        : [...party.mancheScript];
      const tmp = updatedScript[i];
      updatedScript[i] = updatedScript[j]!;
      updatedScript[j] = tmp!;
      party.autoPlay.pendingScriptUpdates = updatedScript;
    } else {
      const arr = party.mancheScript;
      const tmp = arr[i];
      arr[i] = arr[j]!;
      arr[j] = tmp!;
    }
    
    this.touch(party);
    this.broadcast(party);
  }

  /** * Helper to determine the game kind of the first round in a loaded pack. */
  private inferGameKindFromManche(
    manche: MancheCatalogItem,
    packs: Map<string, QuizPack>,
  ): string | null {
    // * QCM tutorials depend on the manche's answer mode (speed / everyone / classic).
    return gameKindOfManche(manche, packs);
  }

  hostLaunchManche(
    party: Party,
    mancheId: string,
    mode: "normal" | "autonomous",
    skipIntro: boolean,
    packs: Map<string, QuizPack>,
  ): { shouldShowTutorial: boolean; gameKind: string | null } {
    if (party.mancheScript.length === 0)
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    const i = party.mancheScript.findIndex((m) => m.id === mancheId);
    if (i < 0)
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    this.syncActiveQuizProgressIntoScriptItem(party);

    const before = [...party.mancheScript];
    const [picked] = party.mancheScript.splice(i, 1);
    if (picked === undefined)
      throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    
    picked.launchMode = mode;
    party.mancheScript.unshift(picked);
    
    try {
      party.activeMancheId = picked.id;
      this.hydrateRuntimeFromMancheItem(party, picked, packs);
    } catch (err) {
      party.mancheScript = before;
      throw err;
    }
    
    const gameKind = this.inferGameKindFromManche(picked, packs);
    const shouldShowTutorial =
      party.enableTutorials !== false &&
      mode !== "autonomous" &&
      !skipIntro &&
      gameKind !== null &&
      !party.seenGameKinds.has(gameKind);
    
    if (shouldShowTutorial && gameKind !== null) {
      party.seenGameKinds.add(gameKind);
    }
    
    if (mode === "autonomous") {
      party.autoOpenBuzzOnCueAdvance = true;
      party.autoAdvanceQuizWhenAllBuzzed = true;
    }
    
    party.state = "round_active";
    party.hasStartedRound = true;
    party.pendingPointAward = null;
    party.pointAward = null;
    party.nextQuestionCountdownStartedAt = null;
    party.questionHold = null;
    party.quizResult = null;
    party.questionRevealed = false;
    party.mancheResultOpen = false;
    party.quizPicksThisQuestion = new Map();
    this.resetQuizModeQuestionState(party);
    this.lockCountdownSettingsForQuestion(party);
    const pk = quizPackFromLoadedId(packs, party.loadedPackId);
    this.reopenBuzzAccordingToCueAdvancePolicy(party, pk, { gap: false });
    this.touch(party);
    
    if (shouldShowTutorial && gameKind !== null) {
      this.notify(party.id, party, { kind: "tutorial", gameKind, canSkip: true });
    }
    
    this.broadcast(party);
    return { shouldShowTutorial, gameKind };
  }

  hostPlayMancheById(
    party: Party,
    mancheId: string,
    packs: Map<string, QuizPack>,
  ): void {
    this.hostLaunchManche(party, mancheId, "normal", false, packs);
  }

  /**
   * * Freezes the live round on the screen that is already showing, then resumes it.
   *   Countdown clocks shift forward by the time spent paused so the remaining time is unchanged.
   */
  // INCERTAIN: Coding Agent, 2026-10-22, la pause gèle l'écran et les comptes à rebours au lieu de revenir au lobby, à confirmer par Minipen
  adminToggleLivePause(party: Party): void {
    if (party.state !== "round_active") return;
    const pausedAt = party.liveRoundPausedAt ?? null;
    if (pausedAt === null) {
      party.liveRoundPausedAt = Date.now();
      // * A timer armed before the pause would close the grace window while the clock is frozen.
      this.clearGraceFinalizeTimer(party.id);
      this.touch(party);
      this.broadcast(party);
      return;
    }
    const heldMs = Math.max(0, Date.now() - pausedAt);
    party.liveRoundPausedAt = null;
    this.shiftLiveClocks(party, heldMs);
    // INCERTAIN: FB Coding Agent, 2026-10-23, un buzz en attente pendant la pause reprend le délai de grâce restant au lieu de se clore pendant le gel, à confirmer par Minipen (commit bd450b60)
    this.scheduleGraceFinalize(party);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Adds `deltaMs` to every running server clock so a pause does not consume them. */
  private shiftLiveClocks(party: Party, deltaMs: number): void {
    if (deltaMs <= 0) return;
    if (party.nextQuestionCountdownStartedAt !== null) party.nextQuestionCountdownStartedAt += deltaMs;
    if (party.countdownStartedAt !== null) party.countdownStartedAt += deltaMs;
    if (party.readyPhaseStartedAt !== null) party.readyPhaseStartedAt += deltaMs;
    if (party.buzzWindowOpenedAt !== null) party.buzzWindowOpenedAt += deltaMs;
    if (party.buzzWindowFirstBuzzAt !== null) party.buzzWindowFirstBuzzAt += deltaMs;
  }

  adminPauseToLobby(party: Party): void {
    this.syncActiveQuizProgressIntoScriptItem(party);
    party.state = "lobby";
    party.buzzWindowOpen = false;
    this.clearBuzzQueue(party);
    party.mancheResultOpen = false;
    this.clearNextQuestionPause(party);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Host “next cue”: next quiz / blind track / oral step; skips advancing for pure video clips (réutiliser rejouer). */
  adminAdvanceCue(party: Party, pack: QuizPack): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    }
    const ri = party.currentRoundIndex;
    if (ri === null || ri < 0 || ri >= pack.rounds.length) {
      throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
    }
    const round = pack.rounds[ri];
    if (isLexiconBacRound(round)) {
      if (party.lexiconBac?.phase !== "over") {
        throw Object.assign(new Error("Le petit bac n'est pas fini."), { code: "BAD_PHASE" });
      }
      this.markRoundExhausted(party);
      throw Object.assign(new Error("Fin de la manche — passez à la suivante."), { code: "ROUND_EXHAUSTED" });
    }
    if (isLexiconChainRound(round)) {
      if (party.lexiconChain?.phase !== "over") {
        throw Object.assign(new Error("La patate chaude n'est pas finie."), { code: "BAD_PHASE" });
      }
      this.markRoundExhausted(party);
      throw Object.assign(new Error("Fin de la manche — passez à la suivante."), { code: "ROUND_EXHAUSTED" });
    }
    if (isLexiconListRound(round)) {
      // * One timed cue per manche: « suivant » after the reveal closes the manche.
      if (party.lexiconList?.phase !== "revealed") {
        throw Object.assign(new Error("Révèle d'abord les résultats de la manche."), { code: "BAD_PHASE" });
      }
      this.markRoundExhausted(party);
      throw Object.assign(new Error("Fin de la manche — passez à la suivante."), { code: "ROUND_EXHAUSTED" });
    }
    if (isVideoRound(round)) {
      party.videoReplaySerial += 1;
      this.reopenBuzzAccordingToCueAdvancePolicy(party, pack, { gap: false });
      this.syncActiveQuizProgressIntoScriptItem(party);
      this.touch(party);
      this.broadcast(party);
      return;
    }
    if (isFreeBuzzRound(round)) {
      const qix = party.currentQuestionIndex ?? 0;
      this.commitCueAdvance(party, pack, qix + 1, false);
      return;
    }
    if (isAudioBlindRound(round)) {
      const qix = party.currentQuestionIndex ?? 0;
      const nextIx = qix + 1;
      if (nextIx < round.tracks.length) {
        this.commitCueAdvance(party, pack, nextIx, true);
        return;
      }
      this.markRoundExhausted(party);
      throw Object.assign(
        new Error("Fin des extraits de cette manche — passez à la suivante ou mettez en pause."),
        { code: "ROUND_EXHAUSTED" },
      );
    }
    if (isImageBuzzRound(round)) {
      const qix = party.currentQuestionIndex ?? 0;
      const nextIx = qix + 1;
      if (nextIx < round.slides.length) {
        this.commitCueAdvance(party, pack, nextIx, true);
        return;
      }
      this.markRoundExhausted(party);
      throw Object.assign(
        new Error("Fin des images de cette manche — passez à la suivante ou mettez en pause."),
        { code: "ROUND_EXHAUSTED" },
      );
    }
    if (isProgressiveGuessRound(round)) {
      const qix = party.currentQuestionIndex ?? 0;
      const nextIx = qix + 1;
      const total = progressiveGuessTotalFlatSteps(round);
      if (nextIx < total) {
        this.commitCueAdvance(party, pack, nextIx, true);
        return;
      }
      this.markRoundExhausted(party);
      throw Object.assign(
        new Error("Fin des énigmes de cette manche — passez à la suivante ou mettez en pause."),
        { code: "ROUND_EXHAUSTED" },
      );
    }
    if (!isQuizRound(round)) {
      throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
    }
    this.scoreEveryoneQuizIfNeeded(party, pack);
    const qi = party.currentQuestionIndex;
    if (qi === null || qi < 0) {
      throw Object.assign(new Error("BAD_QUESTION"), { code: "BAD_QUESTION" });
    }
    const nextQ = qi + 1;
    if (nextQ < round.questions.length) {
      this.commitCueAdvance(party, pack, nextQ, false);
      return;
    }
    this.markRoundExhausted(party);
    throw Object.assign(
      new Error("Fin des questions de cette manche — passez à la suivante ou mettez en pause."),
      { code: "ROUND_EXHAUSTED" },
    );
  }

  /**
   * * Re-syncs playback for the **same** cue (video blind segment or blind-test track index)
   *   without advancing the question/track index (`videoReplaySerial` bump).
   */
  adminReplayMediaCue(party: Party, pack: QuizPack): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    }
    const ri = party.currentRoundIndex;
    if (ri === null || ri < 0 || ri >= pack.rounds.length) {
      throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
    }
    const round = pack.rounds[ri];
    if (!(isVideoRound(round) || isAudioBlindRound(round))) {
      throw Object.assign(
        new Error("Relecture média disponible uniquement pour une vidéo ou un blind audio."),
        { code: "MEDIA_REPLAY_NOT_APPLICABLE" },
      );
    }
    party.videoReplaySerial += 1;
    party.buzzWindowOpen = false;
    this.clearBuzzQueue(party);
    this.syncActiveQuizProgressIntoScriptItem(party);
    this.touch(party);
    this.broadcast(party);
  }

  adminSetAllowPlayerAudioControl(
    party: Party,
    pack: QuizPack,
    allowed: boolean,
  ): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("BAD_PHASE"), { code: "BAD_PHASE" });
    }
    const ri = party.currentRoundIndex;
    if (ri === null || ri < 0 || ri >= pack.rounds.length) {
      throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
    }
    const round = pack.rounds[ri];
    if (!isAudioBlindRound(round)) {
      throw Object.assign(
        new Error("Réglage blind audio hors manche blind test."),
        { code: "PLAYER_AUDIO_FLAG_NOT_APPLICABLE" },
      );
    }
    party.allowPlayerAudioControl = allowed;
    this.touch(party);
    this.broadcast(party);
  }

  adminAwardPoints(party: Party, playerId: string, delta: number): void {
    if (!Number.isInteger(delta))
      throw Object.assign(new Error("BAD_POINTS"), { code: "BAD_POINTS" });
    const player = party.players.get(playerId);
    if (!player)
      throw Object.assign(new Error("PLAYER_GONE"), { code: "PLAYER_GONE" });
    player.score = Math.max(0, player.score + delta);
    this.touch(party);
    this.broadcast(party);
  }

  adminSetVerdictSoundsEnabled(party: Party, enabled: boolean): void {
    party.buzzSound.playVerdictSounds = enabled;
    this.touch(party);
    this.broadcast(party);
  }

  adminSetCountdownDuration(party: Party, seconds: number): void {
    if (
      seconds < BUZZER_COUNTDOWN_MIN_SEC ||
      seconds > BUZZER_COUNTDOWN_MAX_SEC ||
      !Number.isInteger(seconds)
    ) {
      throw Object.assign(new Error("Durée entre 0 et 10 secondes."), { code: "INVALID_DURATION" });
    }
    party.countdownDurationSec = seconds;
    this.touch(party);
    this.broadcast(party);
  }

  /** * Sets the pause before the next question. Does not change the §4.5 pre-buzzer countdown. */
  adminSetNextQuestionCountdownSec(party: Party, seconds: number): void {
    if (!isValidNextQuestionCountdownSec(seconds)) {
      throw Object.assign(new Error("Durée entre 0 et 30 secondes."), { code: "INVALID_DURATION" });
    }
    party.nextQuestionCountdownSec = seconds;
    this.touch(party);
    this.broadcast(party);
  }

  /**
   * * Closes the next-question pause once `duration` has elapsed on the server clock.
   *   Returns false while the pause is still running or was not started.
   */
  maybeFinishNextQuestionCountdown(party: Party, pack: QuizPack | null, now = Date.now()): boolean {
    if (party.liveRoundPausedAt != null) return false;
    if (party.nextQuestionCountdownStartedAt === null) return false;
    if (party.state !== "round_active") return false;
    const elapsed = now - party.nextQuestionCountdownStartedAt;
    if (elapsed < party.appliedNextQuestionCountdownSec * 1000) return false;
    this.openBuzzPolicyAfterGap(party, pack);
    this.touch(party);
    this.broadcast(party);
    return true;
  }

  adminSetWinnerScreenMode(party: Party, mode: "question" | "round"): void {
    party.winnerScreenMode = mode;
    if (mode === "round" && party.mancheResultOpen !== true) party.winnerDisplay = null;
    this.touch(party);
    this.broadcast(party);
  }

  computeAndShowWinner(party: Party): void {
    if (party.players.size === 0) {
      party.winnerDisplay = null;
      return;
    }
    
    let bestPlayer: { id: string; name: string; avatarKey: string; score: number } | null = null;
    for (const [pid, player] of party.players) {
      if (bestPlayer === null || player.score > bestPlayer.score) {
        bestPlayer = { id: pid, name: player.displayName, avatarKey: player.avatarKey, score: player.score };
      }
    }
    
    if (bestPlayer !== null) {
      party.winnerDisplay = {
        playerId: bestPlayer.id,
        playerName: bestPlayer.name,
        avatarKey: bestPlayer.avatarKey,
        score: bestPlayer.score,
      };
      this.touch(party);
      this.broadcast(party);
    }
  }

  /**
   * * Host « Afficher gagnant »: the phone and the broadcast show the manche podium.
   *   The single-player overlay is no longer drawn; the podium is the screen the host can open.
   */
  // INCERTAIN: Coding Agent, 2026-10-22, le bouton ouvre le podium de manche plutôt que l'ancien écran d'un seul joueur, à confirmer par Minipen
  adminShowWinner(party: Party): void {
    party.mancheResultOpen = true;
    this.computeAndShowWinner(party);
    if (party.players.size === 0) {
      party.winnerDisplay = null;
      this.touch(party);
      this.broadcast(party);
    }
  }

  /**
   * * Host-only jump to a 1-based quiz question. Not shown in the host bar.
   *   The admin page calls it from `?question=70`.
   */
  // INCERTAIN: Coding Agent, 2026-10-22, saut par ?question= sur le tableau animateur, hors de la barre, à confirmer par Minipen
  adminJumpToQuestion(party: Party, pack: QuizPack, questionHuman: number): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("Lancez la manche avant d'aller à cette question."), {
        code: "BAD_PHASE",
      });
    }
    if (!Number.isInteger(questionHuman) || questionHuman < 1) {
      throw Object.assign(new Error("Numéro de question invalide."), { code: "BAD_QUESTION" });
    }
    const ri = party.currentRoundIndex;
    if (ri === null || ri < 0 || ri >= pack.rounds.length) {
      throw Object.assign(new Error("BAD_ROUND"), { code: "BAD_ROUND" });
    }
    const round = pack.rounds[ri];
    if (round === undefined || !isQuizRound(round)) {
      throw Object.assign(new Error("Le saut de question ne concerne qu'un quiz."), { code: "BAD_ROUND" });
    }
    const index = questionHuman - 1;
    if (index >= round.questions.length) {
      throw Object.assign(
        new Error(`Cette manche n'a que ${round.questions.length} questions.`),
        { code: "BAD_QUESTION" },
      );
    }
    party.currentQuestionIndex = index;
    party.questionHold = null;
    party.quizResult = null;
    party.quizPicksThisQuestion = new Map();
    party.questionRevealed = true;
    party.mancheResultOpen = false;
    party.winnerDisplay = null;
    party.liveRoundPausedAt = null;
    this.lockCountdownSettingsForQuestion(party);
    this.reopenBuzzAccordingToCueAdvancePolicy(party, pack, { gap: false });
    this.syncActiveQuizProgressIntoScriptItem(party);
    this.touch(party);
    this.broadcast(party);
  }

  adminDismissWinnerScreen(party: Party): void {
    party.winnerDisplay = null;
    party.mancheResultOpen = false;
    this.touch(party);
    this.broadcast(party);
  }

  /**
   * * Turns one player green or orange during « Prêt ? ».
   *   When every connected player is green, the pre-buzzer countdown starts (or the buzzer opens if that countdown is 0).
   */
  playerSetReady(party: Party, playerId: string, ready: boolean): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("Pas en manche active."), { code: "BAD_PHASE" });
    }
    if (party.nextQuestionCountdownStartedAt !== null) {
      throw Object.assign(new Error("La question suivante n'est pas encore ouverte."), { code: "BAD_PHASE" });
    }
    if (!this.readyPhaseIsWaiting(party)) {
      throw Object.assign(new Error("Le mode Prêt n'est pas en cours."), { code: "BAD_PHASE" });
    }
    const player = party.players.get(playerId);
    if (!player) {
      throw Object.assign(new Error("Joueur introuvable."), { code: "PLAYER_NOT_FOUND" });
    }
    if (ready) party.readyPlayers.add(playerId);
    else party.readyPlayers.delete(playerId);

    if (this.everyoneConnectedIsReady(party) || this.readyTimedOut(party)) {
      this.releaseBuzzerAfterReady(party);
    }

    this.touch(party);
    this.broadcast(party);
  }

  /** * Host toggle for the « Prêt ? » step. Applies on the question that is still waiting for the buzzer. */
  adminSetReadyCheckEnabled(party: Party, enabled: boolean, pack: QuizPack | null): void {
    party.readyCheckEnabled = enabled;
    const canBuzz = pack !== null && party.state === "round_active" && this.surfaceSupportsBuzz(party, pack);
    if (!enabled && this.readyPhaseIsWaiting(party)) {
      if (party.autoOpenBuzzOnCueAdvance && canBuzz) this.releaseBuzzerAfterReady(party);
      else this.clearReadyPhase(party);
    } else if (
      enabled &&
      canBuzz &&
      party.readyPhaseStartedAt === null &&
      party.countdownStartedAt === null &&
      !party.buzzWindowOpen &&
      party.nextQuestionCountdownStartedAt === null
    ) {
      this.beginReadyPhase(party);
    }
    this.touch(party);
    this.broadcast(party);
  }

  /** * Sets the « Prêt ? » auto-timeout. `0` disables it. Does not change a countdown already running. */
  adminSetReadyTimeoutSec(party: Party, seconds: number): void {
    if (!isValidReadyTimeoutSec(seconds)) {
      throw Object.assign(new Error("Délai de 0, ou entre 5 et 60 secondes."), {
        code: "INVALID_DURATION",
      });
    }
    party.readyTimeoutSec = seconds;
    this.touch(party);
    this.broadcast(party);
  }

  /**
   * * Host « Lancer la question »: starts the pre-buzzer countdown even if someone is still orange.
   *   A countdown of 0 opens the buzzer at once.
   */
  adminLaunchQuestion(party: Party): void {
    if (!this.readyPhaseIsWaiting(party)) {
      throw Object.assign(new Error("Le mode Prêt n'est pas en cours."), { code: "BAD_PHASE" });
    }
    this.releaseBuzzerAfterReady(party);
    this.touch(party);
    this.broadcast(party);
  }

  /** * Starts the pre-buzzer countdown, or opens the buzzer at once when that countdown is 0. */
  private releaseBuzzerAfterReady(party: Party): void {
    if (party.appliedCountdownDurationSec <= 0) {
      party.winnerDisplay = null;
      this.revealHeldQuestion(party);
      party.buzzWindowOpen = true;
      party.buzzWindowOpenedAt = Date.now();
      this.clearReadyPhase(party, { keepReadyMarks: true });
      return;
    }
    party.countdownStartedAt = Date.now();
  }

  maybeStartCountdownIfReady(party: Party): boolean {
    if (party.liveRoundPausedAt != null) return false;
    if (party.state !== "round_active") return false;
    if (!party.readyCheckEnabled) return false;
    if (party.nextQuestionCountdownStartedAt !== null) return false;
    if (party.readyPhaseStartedAt === null) return false;
    if (party.countdownStartedAt !== null) return false;
    if (party.buzzWindowOpen) return false;

    const allReady = this.everyoneConnectedIsReady(party);
    const timeoutReached = this.readyTimedOut(party);

    if (allReady || timeoutReached) {
      this.releaseBuzzerAfterReady(party);
      this.touch(party);
      this.broadcast(party);
      return true;
    }
    return false;
  }
  
  maybeOpenBuzzAfterCountdown(party: Party): boolean {
    if (party.liveRoundPausedAt != null) return false;
    if (party.nextQuestionCountdownStartedAt !== null) return false;
    if (party.countdownStartedAt === null) return false;
    if (party.buzzWindowOpen) return false;
    
    const elapsed = Date.now() - party.countdownStartedAt;
    const countdownMs = party.appliedCountdownDurationSec * 1000;
    
    if (elapsed >= countdownMs) {
      this.revealHeldQuestion(party);
      party.buzzWindowOpen = true;
      party.buzzWindowOpenedAt = Date.now();
      party.winnerDisplay = null;
      this.clearReadyPhase(party, { keepReadyMarks: true });
      this.touch(party);
      this.broadcast(party);
      return true;
    }
    return false;
  }

  /**
   * * True once `readyTimeoutSec` has elapsed since the ready phase started.
   *   `0` never elapses: only a full ready set or « Lancer la question » moves on.
   */
  private readyTimedOut(party: Party): boolean {
    if (party.readyPhaseStartedAt === null) return false;
    const seconds = Number.isInteger(party.readyTimeoutSec)
      ? party.readyTimeoutSec
      : READY_TIMEOUT_DEFAULT_SEC;
    if (seconds <= 0) return false;
    return Date.now() - party.readyPhaseStartedAt >= seconds * 1000;
  }

  clearReadyPhase(party: Party, options?: { keepReadyMarks?: boolean }): void {
    if (options?.keepReadyMarks !== true) party.readyPlayers.clear();
    party.readyPhaseStartedAt = null;
    party.countdownStartedAt = null;
  }

  adminStartCountdownAndOpenBuzz(party: Party): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("Pas en manche active."), { code: "BAD_PHASE" });
    }
    this.clearReadyPhase(party);
    party.nextQuestionCountdownStartedAt = null;
    party.pointAward = null;
    party.winnerDisplay = null;
    this.revealHeldQuestion(party);
    party.buzzWindowOpen = true;
    party.buzzWindowOpenedAt = Date.now();
    this.touch(party);
    this.broadcast(party);
  }

  /** * Picks a good/bad outcome sound, optionally awards current-cue points, removes the player from the buzz queue. */
  adminValidateBuzzAnswer(
    party: Party,
    playerId: string,
    verdict: "good" | "bad",
    pack: QuizPack,
  ): void {
    if (party.state !== "round_active") {
      throw Object.assign(new Error("Manche inactive."), { code: "BAD_PHASE" });
    }
    const ix = party.buzzOrder.indexOf(playerId);
    if (ix < 0) {
      throw Object.assign(new Error("Ce joueur n'est pas dans la file de buzz."), {
        code: "NOT_IN_BUZZ_QUEUE",
      });
    }
    const keys =
      verdict === "good" ? party.buzzSound.allowedGoodKeys : party.buzzSound.allowedBadKeys;
    if (keys.length === 0) {
      throw Object.assign(new Error("Politique de sons invalide."), {
        code: "BAD_SOUND_POLICY",
      });
    }
    const pickKey = keys[Math.floor(Math.random() * keys.length)]!;
    const sfx = this.buzzCatalog.byKey.get(pickKey);
    if (!sfx) {
      throw Object.assign(new Error("Son inconnu."), { code: "BUZZ_SOUND_INVALID" });
    }
    const url = resolveBuzzSoundPublicUrl(sfx).trim();
    if (verdict === "good") {
      const pts = this.goodPointsForCurrentCue(party, pack);
      const player = party.players.get(playerId);
      if (player) player.score = Math.max(0, player.score + pts);
      // INCERTAIN: si l'animateur valide plusieurs « Bon », le dernier écrase le précédent.
      this.notePointAward(party, playerId, pts);
    }
    party.buzzOrder.splice(ix, 1);
    party.buzzQuizGuess.delete(playerId);
    this.syncActiveQuizProgressIntoScriptItem(party);
    this.touch(party);
    const extras: PartyNotifyMeta[] = [];
    if (this.activeCueIsQuizMultipleChoice(party, pack)) {
      extras.push({ kind: "buzz_verdict", playerId, verdict });
    }
    if (party.buzzSound.playVerdictSounds && url !== "") {
      extras.push({ kind: "answer_fx", url });
    }
    this.notify(party.id, party, extras.length > 0 ? extras : undefined);
  }

  private activeCueIsQuizMultipleChoice(party: Party, pack: QuizPack): boolean {
    const ri = party.currentRoundIndex;
    const qi = party.currentQuestionIndex;
    if (ri === null || qi === null || ri < 0 || qi < 0 || ri >= pack.rounds.length) return false;
    const round = pack.rounds[ri];
    return round !== undefined && isQuizRound(round);
  }

  /** * Remembers who just scored. Published on the next pause, not on this snapshot. */
  private notePointAward(party: Party, playerId: string, points: number): void {
    const player = party.players.get(playerId);
    if (!player) return;
    const teamsOn = party.maxTeams !== null && party.maxTeams >= 2 && player.teamId !== null;
    party.pendingPointAward = {
      playerId,
      playerName: player.displayName,
      avatarKey: player.avatarKey,
      points,
      teamName: teamsOn && player.teamId !== null ? pointTeamLabel(player.teamId, null) : null,
    };
  }

  private goodPointsForCurrentCue(party: Party, pack: QuizPack): number {
    const ri = party.currentRoundIndex;
    const qi = party.currentQuestionIndex;
    if (ri === null || qi === null) return 1;
    const round = pack.rounds[ri];
    if (round === undefined) return 1;
    if (isQuizRound(round)) {
      const q = round.questions[qi];
      return q !== undefined ? q.points : 1;
    }
    if (isImageBuzzRound(round)) {
      const sl = round.slides[qi];
      if (sl === undefined) return 1;
      return typeof sl.points === "number" && sl.points > 0 ? sl.points : 1;
    }
    if (isProgressiveGuessRound(round)) {
      const pos = progressiveGuessDecode(round, qi);
      if (pos === null || pos.clueIndex === null) return 0;
      const clue = pos.item.clues[pos.clueIndex];
      return clue !== undefined ? clue.points : 1;
    }
    return 1;
  }

  /** * Enable or disable automatic play mode. */
  adminToggleAutoPlay(
    party: Party,
    enabled: boolean,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
  ): void {
    if (enabled && party.mancheScript.length === 0) {
      throw Object.assign(
        new Error("Impossible d'activer le mode automatique : aucune manche dans le script."),
        { code: "EMPTY_SCRIPT" },
      );
    }
    
    party.autoPlay.enabled = enabled;
    party.autoPlay.paused = false;
    party.autoPlay.currentScriptIndex = 0;
    party.autoPlay.waitingForManualAction = false;
    party.autoPlay.pendingScriptUpdates = null;
    
    if (enabled) {
      const now = Date.now();
      party.autoPlay.currentItemStartedAt = now;
      const item = party.mancheScript[0];
      if (item) {
        this.loadScriptItem(party, item, packs);
        const duration = this.calculateItemDuration(party, item, config, packs);
        party.autoPlay.scheduledAdvanceAt = duration !== null ? now + duration : null;
      } else {
        party.autoPlay.scheduledAdvanceAt = null;
      }
    } else {
      party.autoPlay.currentItemStartedAt = null;
      party.autoPlay.scheduledAdvanceAt = null;
    }
    
    this.touch(party);
    this.broadcast(party);
  }

  /** * Pause or resume automatic play mode. */
  adminAutoPlayPauseResume(party: Party, paused: boolean): void {
    if (!party.autoPlay.enabled) {
      throw Object.assign(
        new Error("Le mode automatique n'est pas activé."),
        { code: "AUTO_PLAY_NOT_ENABLED" },
      );
    }
    
    const wasPaused = party.autoPlay.paused;
    party.autoPlay.paused = paused;
    
    if (!paused && wasPaused) {
      // Resume: recalculate scheduledAdvanceAt based on remaining time
      const now = Date.now();
      if (party.autoPlay.scheduledAdvanceAt !== null && party.autoPlay.currentItemStartedAt !== null) {
        const elapsed = now - party.autoPlay.currentItemStartedAt;
        const originalDuration = party.autoPlay.scheduledAdvanceAt - party.autoPlay.currentItemStartedAt;
        const remaining = Math.max(0, originalDuration - elapsed);
        party.autoPlay.scheduledAdvanceAt = now + remaining;
        party.autoPlay.currentItemStartedAt = now;
      }
    } else if (paused) {
      // When pausing, we keep the elapsed time by not updating currentItemStartedAt
      // scheduledAdvanceAt stays the same so we can calculate remaining time on resume
    }
    
    this.touch(party);
    this.broadcast(party);
  }

  /** * Skip to next item in automatic play mode. */
  adminAutoPlaySkipForward(
    party: Party,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
  ): void {
    if (!party.autoPlay.enabled) {
      throw Object.assign(
        new Error("Le mode automatique n'est pas activé."),
        { code: "AUTO_PLAY_NOT_ENABLED" },
      );
    }
    this.autoPlayAdvanceToNextItem(party, config, packs);
  }

  /** * Go back to previous item in automatic play mode. */
  adminAutoPlaySkipBackward(
    party: Party,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
  ): void {
    if (!party.autoPlay.enabled) {
      throw Object.assign(
        new Error("Le mode automatique n'est pas activé."),
        { code: "AUTO_PLAY_NOT_ENABLED" },
      );
    }
    if (party.autoPlay.currentScriptIndex > 0) {
      party.autoPlay.currentScriptIndex -= 1;
      const item = party.mancheScript[party.autoPlay.currentScriptIndex];
      if (item) {
        const now = Date.now();
        this.loadScriptItem(party, item, packs);
        party.autoPlay.currentItemStartedAt = now;
        party.autoPlay.waitingForManualAction = false;
        const duration = this.calculateItemDuration(party, item, config, packs);
        party.autoPlay.scheduledAdvanceAt = duration !== null ? now + duration : null;
      }
    }
    this.touch(party);
    this.broadcast(party);
  }

  /** * Mark that automatic play is waiting for a manual action, and clear the timer. */
  adminAutoPlayWaitForManualAction(party: Party, waiting: boolean): void {
    party.autoPlay.waitingForManualAction = waiting;
    if (waiting) {
      party.autoPlay.scheduledAdvanceAt = null;
    }
    this.touch(party);
    this.broadcast(party);
  }

  /** * Resume automatic play after a manual action was completed. */
  adminAutoPlayResumeAfterManualAction(
    party: Party,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
  ): void {
    if (!party.autoPlay.enabled || !party.autoPlay.waitingForManualAction) {
      return;
    }
    
    party.autoPlay.waitingForManualAction = false;
    const now = Date.now();
    party.autoPlay.currentItemStartedAt = now;
    
    const item = party.mancheScript[party.autoPlay.currentScriptIndex];
    if (item) {
      const duration = this.calculateItemDuration(party, item, config, packs);
      party.autoPlay.scheduledAdvanceAt = duration !== null ? now + duration : null;
    }
    
    this.touch(party);
    this.broadcast(party);
  }

  /** * Calculate the duration for the current item (question, round, or transition). */
  private calculateItemDuration(
    party: Party,
    item: MancheCatalogItem,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
  ): number | null {
    if (item.kind === "transition") {
      return item.transitionDurationMs ?? config.transitionDurationMs;
    }
    
    if (item.kind === "pack_quiz") {
      const pack = quizPackFromLoadedId(packs, party.loadedPackId);
      if (!pack) return config.roundDurationMs;
      
      const ri = party.currentRoundIndex;
      const qi = party.currentQuestionIndex;
      
      if (ri === null || qi === null) return config.roundDurationMs;
      
      const round = pack.rounds[ri];
      if (!round) return config.roundDurationMs;
      
      // For quiz rounds with questions, use question duration
      if (isQuizRound(round) && round.questions.length > 0) {
        return config.questionDurationMs;
      }
      
      // For other round types, use round duration
      return config.roundDurationMs;
    }
    
    // For video, youtube, direct_video, use round duration
    return config.roundDurationMs;
  }

  /** * Advance to the next item in the script (internal helper for auto-play). */
  private autoPlayAdvanceToNextItem(
    party: Party,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
  ): void {
    // Apply pending script updates if any
    if (party.autoPlay.pendingScriptUpdates !== null) {
      party.mancheScript = party.autoPlay.pendingScriptUpdates;
      party.autoPlay.pendingScriptUpdates = null;
    }
    
    party.autoPlay.currentScriptIndex += 1;
    if (party.autoPlay.currentScriptIndex >= party.mancheScript.length) {
      party.autoPlay.enabled = false;
      party.autoPlay.currentScriptIndex = party.mancheScript.length - 1;
      party.autoPlay.scheduledAdvanceAt = null;
      party.state = "lobby";
      this.touch(party);
      this.broadcast(party);
      return;
    }
    
    const item = party.mancheScript[party.autoPlay.currentScriptIndex];
    if (item) {
      const now = Date.now();
      this.loadScriptItem(party, item, packs);
      party.autoPlay.currentItemStartedAt = now;
      party.autoPlay.waitingForManualAction = false;
      const duration = this.calculateItemDuration(party, item, config, packs);
      party.autoPlay.scheduledAdvanceAt = duration !== null ? now + duration : null;
    }
    this.touch(party);
    this.broadcast(party);
  }

  /** * Check if a party needs automatic advancement and advance it if the time has come. */
  tickAutoPlay(
    party: Party,
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
    now: number,
  ): void {
    if (
      !party.autoPlay.enabled ||
      party.autoPlay.paused ||
      party.autoPlay.waitingForManualAction ||
      party.autoPlay.scheduledAdvanceAt === null
    ) {
      return;
    }
    
    if (now >= party.autoPlay.scheduledAdvanceAt) {
      this.autoPlayAdvanceToNextItem(party, config, packs);
    }
  }

  /** * Load a script item (manche or transition) into the party state. */
  private loadScriptItem(party: Party, item: MancheCatalogItem, packs: Map<string, QuizPack>): void {
    if (item.kind === "transition") {
      party.state = "between_rounds";
      party.activeMancheId = item.id;
      party.currentRoundIndex = null;
      party.currentQuestionIndex = null;
      party.loadedPackId = null;
      party.buzzWindowOpen = false;
      this.clearBuzzQueue(party);
    } else {
      party.activeMancheId = item.id;
      this.hydrateRuntimeFromMancheItem(party, item, packs);
      party.state = "round_active";
      party.hasStartedRound = true;
      this.lockCountdownSettingsForQuestion(party);
      const pk = quizPackFromLoadedId(packs, party.loadedPackId);
      this.reopenBuzzAccordingToCueAdvancePolicy(party, pk, { gap: false });
    }
  }

  /** * Tick all parties for automatic play advancement. */
  tickAllAutoPlay(
    config: { questionDurationMs: number; roundDurationMs: number; transitionDurationMs: number },
    packs: Map<string, QuizPack>,
    now: number,
  ): void {
    for (const party of this.parties.values()) {
      this.tickAutoPlay(party, config, packs, now);
    }
  }
}

