import type { JSX, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { QRCodeSVG } from "qrcode.react";
import { io, type Socket } from "socket.io-client";
import { BASE_PATH, SOCKET_PATH, withBase } from "./paths";
import { performClockSyncBurst, convertToServerTime, type ClientClockSync } from "./clientClockSync";
import {
  buildBroadcastStanding,
  frenchOrdinal,
  groupPlayersByTeam,
  resolveBroadcastViewMode,
  shouldPromptTeamViewSwitch,
  sortPlayersByTotalScoreAsc,
  visibleBuzzGapMs,
  type BroadcastViewMode,
} from "../../src/domain/broadcastDisplay";
import { frenchHostFailure } from "../../src/domain/hostActionError";
import {
  forgetHostToken,
  forgetLegacyHostToken,
  hostAdminPath,
  listStoredHostPartyIds,
  migrateLegacyHostTokens,
  readHostToken,
  rememberHostToken,
  shouldShowHostReturnLink,
} from "../../src/domain/hostReturnLink";
import {
  forgetPlayerToken,
  listPlayerTokenPartyIds,
  readPlayerToken,
  rememberPlayerToken,
  resumablePlayerName,
} from "../../src/domain/playerResumeStorage";
import { GAME_KIND_META, mancheMeta } from "../../src/domain/mancheGameKind";
import { buildIdFromScriptSources, isNewBuildAvailable } from "../../src/domain/clientBuild";
import { LexiconListBoard, type LexiconBoardContext, type LexiconListBoardView } from "./lexiconListBoard";
import { LexiconChainBoard, type LexiconChainBoardView } from "./lexiconChainBoard";
import { LexiconBacBoard, type LexiconBacBoardView } from "./lexiconBacBoard";
import {
  markTutorialSeen,
  readSeenTutorials,
  shouldAutoOpenTutorial,
} from "../../src/domain/tutorialSeen";
import {
  BROADCAST_POINT_MODAL_CLOSE_MS,
  isPointModalVisible,
  nextQuestionCountdownProgress,
  nextQuestionCountdownRemainingSec,
  POINT_MODAL_CLOSE_MS,
  isValidReadyTimeoutSec,
  pointAwardLabel,
  READY_TIMEOUT_DEFAULT_SEC,
  READY_TIMEOUT_MAX_SEC,
  readyStatusLabel,
} from "../../src/domain/nextQuestionCountdown";
import type { ManchePodium } from "../../src/domain/manchePodium";
import { quizChoiceVoteLabel } from "../../src/domain/questionReveal";
import { ManchePodiumView } from "./manchePodiumView";
import { PlayFrame } from "./questionSurface";
import {
  PackPreviewMeasure,
  QuestionEditor,
  quizFitSignature,
  shrinkPackWithReports,
  type PackFitSnapshot,
} from "./questionEditor";
import type { QuizPack } from "../../src/games/packModel";
import { useFrozenSvh } from "./stableViewport";
import { VisibleErrorBoundary } from "./visibleErrorBoundary";

/** * Quiz surface from `PartyPublicSnapshot.gameBoard`. */
interface PartyGameBoardQuiz {
  kind: "quiz";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  questionIndexInRound: number;
  /** * Questions in this round. Used to disable « suivant » on the last cue. */
  questionCount: number;
  prompt: string;
  choices: string[];
  points: number;
  /** * Optional quiz illustration (HTTPS or `/…` served by backend). */
  imageUrl?: string;
  correctChoiceIndex?: number;
  /** * Present only once the result is public. Absent while players are still answering. */
  choiceCounts?: number[];
}

/** * Vidéo auto-hébergée ou fichier direct (`<video src>` ; préférez HTTPS ou `/games/…`). */
interface PartyGameBoardVideo {
  kind: "video";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  videoUrl: string;
  replaySerial: number;
}

/** * Questions libres : pas de choix multiples, buzz sur oral. */
interface PartyGameBoardFreeBuzz {
  kind: "free_buzz";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  questionNumberHuman: number;
  plannedQuestionCount: number | null;
  prompt: string;
}

/** * Image plein écran ; réponse orale après buzz — pas de QCM. */
interface PartyGameBoardImageBuzz {
  kind: "image_buzz";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  slideIndexHuman: number;
  slideCount: number;
  imageUrl: string;
  awardPoints: number;
  prompt?: string;
}

/** * Indices visuels successifs puis plaque réponse (même titre à deviner). */
interface PartyGameBoardProgressiveGuess {
  kind: "progressive_guess";
  phase: "clue" | "reveal";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  puzzleIndexHuman: number;
  puzzleCount: number;
  clueIndexHuman?: number;
  clueCount?: number;
  imageUrl?: string;
  awardPoints?: number;
  playerPrompt?: string;
  answer?: string;
  revealImageUrl?: string;
}

/** * Blind test audio : titre / artiste seulement côté animateur si présents dans le snapshot. */
interface PartyGameBoardAudioBlind {
  kind: "audio_blind";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  trackIndexHuman: number;
  trackCount: number;
  audioUrl: string;
  replaySerial: number;
  revealTitle?: string;
  revealArtist?: string;
}

/** * Legacy « page web » manche — never embedded client-side ; link-out only for older scénarios. */
interface PartyGameBoardIframe {
  kind: "iframe";
  title: string;
  url: string;
  replaySerial: number;
}

/** * YouTube embed manche (`embedUrl`: nocookie iframe `src`, normalised server-side). */
interface PartyGameBoardYoutube {
  kind: "youtube";
  title: string;
  embedUrl: string;
  replaySerial: number;
}

/** * « Prêt ? » fills the question zone with one shared tagline. No prompt and no answers. */
interface PartyGameBoardReadyHold {
  kind: "ready_hold";
  tagline: string;
  questionNumberHuman: number;
  questionCount: number;
  roundNumberHuman: number;
}

type PartyGameBoardSurface =
  | LexiconBacBoardView
  | LexiconChainBoardView
  | LexiconListBoardView
  | PartyGameBoardQuiz
  | PartyGameBoardVideo
  | PartyGameBoardFreeBuzz
  | PartyGameBoardImageBuzz
  | PartyGameBoardProgressiveGuess
  | PartyGameBoardAudioBlind
  | PartyGameBoardIframe
  | PartyGameBoardYoutube
  | PartyGameBoardReadyHold;

/** * Host-visible manche descriptor (mirror of `PartyPublicSnapshot.mancheScript`). */
interface MancheCatalogItemView {
  id: string;
  kind: "pack_quiz" | "iframe" | "youtube" | "direct_video" | "transition";
  title: string;
  packBasename: string | null;
  iframeUrl: string | null;
  youtubeEmbedUrl: string | null;
  directVideoUrl: string | null;
  savedRoundIndex: number;
  savedQuestionIndex: number;
  transitionKind: "pause" | "fade" | "countdown" | null;
  transitionDurationMs: number | null;
  launchMode: "normal" | "autonomous" | null;
  broadcastViewMode?: BroadcastViewMode | null;
  quizMode?: "speed" | "everyone" | null;
  /** * Game type of the pack round this manche plays (icon, tutorial). */
  gameKind?: string | null;
  speedBonusEnabled?: boolean;
}

interface PartySnapshot {
  id: string;
  joinCode: string;
  state: string;
  buzzOrder: string[];
  buzzWindowOpen: boolean;
  allowRename: boolean;
  allowTeamChange: boolean;
  /** * Server time of the last change (ms). */
  updatedAt?: number;
  /** * Party option: the player token survives closing the tab, the join page offers to resume. */
  allowPlayerResume?: boolean;
  /** * Party option: tutorial at the start of each new manche type. */
  tutorialsEnabled?: boolean;
  /** * Game type of the manche being played, null outside a manche. */
  activeGameKind?: string | null;
  maxTeams: number | null;
  closedAfterStart: boolean;
  hasStartedRound: boolean;
  /** * When true during blind test, players and broadcast get local `<audio controls>`. */
  allowPlayerAudioControl?: boolean;
  players: Array<{
    id: string;
    displayName: string;
    avatarUrl: string;
    teamId: number | null;
    score: number;
    buzzSoundKey: string;
    /** * Join time (ms); the most recent player wins a host merge. */
    joinedAt?: number;
  }>;
  teamScores: Record<string, number>;
  chatTail: Array<{ id: string; displayName: string; text: string; at: number }>;
  currentRoundIndex?: number | null;
  currentQuestionIndex?: number | null;
  gameBoard?: PartyGameBoardSurface | null;
  mancheScript: MancheCatalogItemView[];
  activeMancheId: string | null;
  soundBuzzerPublic?: {
    playOnPlayerDevice: boolean;
    echoOnHostDevice: boolean;
    buzzSoundMode?: "players" | "animation" | "both";
  };
  soundBuzzerHostConfig?: {
    allowedGoodKeys: string[];
    allowedBadKeys: string[];
  };
  playVerdictSounds?: boolean;
  buzzGraceWindowMs?: number;
  buzzTimeGapMs?: number;
  buzzQuizQueueDetail?: Array<{
    playerId: string;
    choiceIndex: number;
    letter: string;
    choiceLabel: string;
    correct: boolean;
  }>;
  autoOpenBuzzOnCueAdvance?: boolean;
  autoAdvanceQuizWhenAllBuzzed?: boolean;
  countdownDurationSec?: number;
  appliedCountdownDurationSec?: number;
  nextQuestionCountdownSec?: number;
  appliedNextQuestionCountdownSec?: number;
  nextQuestionCountdownStartedAt?: number | null;
  pointAward?: {
    playerId: string;
    playerName: string;
    avatarKey: string;
    points: number;
    teamName?: string | null;
  } | null;
  readyCheckEnabled?: boolean;
  readyTimeoutSec?: number;
  winnerScreenMode?: "question" | "round";
  readyPlayers?: string[];
  readyPhaseStartedAt?: number | null;
  countdownStartedAt?: number | null;
  winnerDisplay?: { playerId: string; playerName: string; avatarKey: string; score: number } | null;
  manchePodium?: ManchePodium;
  liveRoundPausedAt?: number | null;
  broadcastShowRanking?: boolean;
  broadcastShowScores?: boolean;
  playerShowScores?: boolean;
  highlightBuzzWinner?: boolean;
  broadcastViewModeGlobal?: BroadcastViewMode;
  decidedBuzzWinnerId?: string | null;
  /** * Buzzes parked in the grace window, before they enter `buzzOrder`. */
  pendingBuzzPlayerIds?: string[];
  enableFamilyAvatars?: boolean;
  enableTestPacks?: boolean;
  quizAnswerMode?: "speed" | "everyone" | null;
  speedBonusEnabled?: boolean;
  quizHandPlayerId?: string | null;
  quizLockedOutPlayerIds?: string[];
  quizValidatedPlayerIds?: string[];
  quizIntermission?: {
    mode: "speed" | "everyone";
    winnerName: string | null;
    correctAnswerLabel: string;
    fastestCorrectName: string | null;
    bars: Array<{
      choiceIndex: number;
      label: string;
      votes: number;
      percent: number;
      correct: boolean;
    }>;
  } | null;
}

const SECRET_TEST_PACKS_KEY = "buzzy:secretEnableTestPacks";
const SECRET_FAMILY_AVATARS_KEY = "buzzy:secretEnableFamilyAvatars";
/** * INCERTAIN: FB Coding Agent, 24/12/2026, fenêtre de 3 s pour les 7 clics sur le logo, à confirmer par Minipen */
const SECRET_LOGO_CLICK_WINDOW_MS = 3000;
const SECRET_LOGO_CLICK_COUNT = 7;

function readSecretFlag(key: string): boolean {
  try {
    return sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeSecretFlag(key: string, on: boolean): void {
  try {
    sessionStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* sessionStorage may be unavailable */
  }
}

/** * Catalogue GET `/api/sounds` — player buzzer picker (fichiers `buzzers/` seulement). */
interface CatalogSoundEntry {
  key: string;
  label: string;
  pool: string;
  url: string;
}

/** * Groups catalog entries for the player buzzer picker (sons sous `sounds/buzzers/` uniquement). */
function groupCatalogSoundsForJoin(
  sounds: CatalogSoundEntry[],
): { label: string; items: CatalogSoundEntry[] }[] {
  const items = [...sounds].sort((a, b) => a.label.localeCompare(b.label, "fr"));
  if (items.length === 0) return [];
  return [{ label: "Sons de buzzer", items }];
}

/** * Compact label for animateur lists. */
function CountdownDisplay(props: {
  countdownStartedAt: number;
  durationSec: number;
  frozenAt?: number | null;
  onComplete: () => void;
}): JSX.Element {
  const clockNow = (): number => (typeof props.frozenAt === "number" ? props.frozenAt : Date.now());
  const computeRemaining = (): number =>
    nextQuestionCountdownRemainingSec(props.countdownStartedAt, props.durationSec, clockNow()) ?? 0;

  const [remaining, setRemaining] = useState(computeRemaining);

  useEffect(() => {
    let interval = 0;
    const onVis = (): void => {
      if (document.visibilityState === "visible") tick();
    };
    const tick = (): void => {
      const newRemaining = computeRemaining();
      setRemaining(newRemaining);
      if (props.frozenAt != null) return;
      if (newRemaining <= 0) {
        window.clearInterval(interval);
        document.removeEventListener("visibilitychange", onVis);
        props.onComplete();
      }
    };
    tick();
    if (props.frozenAt != null || computeRemaining() <= 0) return undefined;
    interval = window.setInterval(tick, 100);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [props.countdownStartedAt, props.durationSec, props.frozenAt]);

  if (remaining === 0) {
    return (
      <div className="bz-countdown-display">
        <div className="bz-countdown-go">GO !</div>
      </div>
    );
  }

  return (
    <div className="bz-countdown-display">
      <div className="bz-countdown-digit">{remaining}</div>
    </div>
  );
}

function WinnerScreen(props: {
  playerName: string;
  avatarKey: string;
  scoreLine: string | null;
  onDismiss?: () => void;
}): JSX.Element {
  const avatarUrl = withBase(`/avatars/${props.avatarKey}`);
  return (
    <div className="bz-winner-screen">
      <h2 className="bz-winner-title">🏆 Gagnant</h2>
      <AvatarFigure src={avatarUrl} sizePx={120} />
      <p className="bz-winner-name">{props.playerName}</p>
      {props.scoreLine !== null && props.scoreLine !== "" ? (
        <p className="bz-winner-score">{props.scoreLine}</p>
      ) : null}
      {props.onDismiss && (
        <button type="button" className="bz-winner-skip" onClick={props.onDismiss}>
          Suivant
        </button>
      )}
    </div>
  );
}

/** * Decorative round mascot image — surrounding context supplies the audible name. */
function AvatarFigure(props: { src: string; sizePx: number }): JSX.Element {
  return (
    <img
      className="bz-avatar-img"
      src={props.src}
      alt=""
      width={props.sizePx}
      height={props.sizePx}
      decoding="async"
    />
  );
}

/**
 * * One clock for every countdown on the page, driven by the server start timestamp.
 *   A hidden tab throttles `setInterval`; becoming visible reads `Date.now()` at once.
 *   `frozenAt` is the server pause instant: the digit stays on the remaining time.
 */
function useServerCountdownNow(startedAt: number | null, frozenAt: number | null = null): number {
  const [now, setNow] = useState(() => frozenAt ?? Date.now());
  useEffect(() => {
    if (frozenAt !== null) {
      setNow(frozenAt);
      return undefined;
    }
    if (startedAt === null) return undefined;
    const tick = (): void => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 100);
    const onVis = (): void => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [startedAt, frozenAt]);
  return frozenAt ?? now;
}

function DrainingCircle(props: {
  progress: number;
  value: number;
  size: number;
  stroke: number;
  numberSize: number;
  numberColor: string;
  track: string;
  fill: string;
}): JSX.Element {
  const radius = (props.size - props.stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.min(1, Math.max(0, props.progress));
  const center = props.size / 2;
  return (
    <span className="bz-drain" style={{ width: props.size, height: props.size }}>
      <svg width={props.size} height={props.size} viewBox={`0 0 ${props.size} ${props.size}`} aria-hidden="true">
        <circle cx={center} cy={center} r={radius} fill="none" stroke={props.track} strokeWidth={props.stroke} />
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={props.fill}
          strokeWidth={props.stroke}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - clamped)}
          strokeLinecap="round"
          transform={`rotate(-90 ${center} ${center})`}
        />
      </svg>
      <span className="bz-drain-num" style={{ fontSize: props.numberSize, color: props.numberColor }}>
        {props.value}
      </span>
    </span>
  );
}

/**
 * * Grey disabled buzzer with the remaining second centered and a yellow ring draining on the server clock.
 *   INCERTAIN: grey disc, yellow ring and the red armed state are a Design UI proposal. The round shape stays.
 */
function BuzzCountdownButton(props: {
  startedAt: number | null | undefined;
  durationSec: number;
  nowMs: number;
}): JSX.Element {
  const startedAt = typeof props.startedAt === "number" ? props.startedAt : null;
  const remaining = nextQuestionCountdownRemainingSec(startedAt, props.durationSec, props.nowMs) ?? 0;
  const progress = nextQuestionCountdownProgress(startedAt, props.durationSec, props.nowMs) ?? 0;
  const radius = 46;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - Math.min(1, Math.max(0, progress)));
  return (
    <button
      type="button"
      className="bz-buzz-btn bz-buzz-counting"
      disabled
      aria-label="Compte à rebours avant le buzzer"
    >
      <svg className="bz-buzz-ring" viewBox="0 0 100 100" aria-hidden="true">
        <circle className="bz-buzz-ring-track" cx="50" cy="50" r={radius} />
        <circle
          className="bz-buzz-ring-fill"
          cx="50"
          cy="50"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 50 50)"
        />
      </svg>
      <span className="bz-buzz-count-num">{remaining}</span>
    </button>
  );
}

/** * Yellow banner on the question block while the server pause is running. Children render alone when it is idle. */
function QuestionCountdownFrame(props: {
  startedAt: number | null;
  durationSec: number;
  nowMs: number;
  variant: "player" | "broadcast";
  children: ReactNode;
}): JSX.Element {
  if (props.startedAt === null) return <>{props.children}</>;
  const remaining = nextQuestionCountdownRemainingSec(props.startedAt, props.durationSec, props.nowMs) ?? 0;
  const progress = nextQuestionCountdownProgress(props.startedAt, props.durationSec, props.nowMs) ?? 0;
  const broadcast = props.variant === "broadcast";
  return (
    <div className={broadcast ? "bz-q-frame bz-q-frame--broadcast" : "bz-q-frame"}>
      <div className="bz-q-banner">
        <span>Prochaine question dans :</span>
        <DrainingCircle
          progress={progress}
          value={remaining}
          size={broadcast ? 72 : 48}
          stroke={broadcast ? 5 : 4}
          numberSize={broadcast ? 36 : 24}
          numberColor="#1a1a1a"
          track="rgba(26,26,26,0.22)"
          fill="#1a1a1a"
        />
      </div>
      <div className="bz-q-progress" aria-hidden="true">
        <span style={{ width: `${progress * 100}%` }} />
      </div>
      <div className="bz-q-frame-body">{props.children}</div>
    </div>
  );
}

/**
 * * Point modal for the player and the broadcast screen.
 *   INCERTAIN: the ring stays gold #FFCA28 — the model has no per-player color.
 */
function PointAwardModal(props: {
  award: { playerName: string; avatarKey: string; points: number; teamName?: string | null };
  startedAt: number;
  durationSec: number;
  nowMs: number;
  closeAfterMs: number;
  variant: "player" | "broadcast";
  dismissed: boolean;
  onDismiss?: () => void;
}): JSX.Element | null {
  const visible = isPointModalVisible({
    dismissed: props.dismissed,
    startedAt: props.startedAt,
    durationSec: props.durationSec,
    closeAfterMs: props.closeAfterMs,
    nowMs: props.nowMs,
  });
  if (!visible) return null;
  const remaining = nextQuestionCountdownRemainingSec(props.startedAt, props.durationSec, props.nowMs) ?? 0;
  const progress = nextQuestionCountdownProgress(props.startedAt, props.durationSec, props.nowMs) ?? 0;
  const broadcast = props.variant === "broadcast";
  return (
    <div
      className={broadcast ? "bz-point-modal bz-point-modal--broadcast" : "bz-point-modal"}
      role="presentation"
      onClick={props.onDismiss}
    >
      <div
        className="bz-point-card"
        role="dialog"
        aria-label={`Point pour ${props.award.playerName}`}
        onClick={props.onDismiss}
      >
        <img
          className={broadcast ? "bz-point-avatar bz-point-avatar--broadcast" : "bz-point-avatar"}
          src={withBase(`/avatars/${props.award.avatarKey}`)}
          alt=""
          width={broadcast ? 220 : 120}
          height={broadcast ? 220 : 120}
          decoding="async"
        />
        <p className="bz-point-kicker">Point pour</p>
        <p className="bz-point-name">{props.award.playerName}</p>
        <p className="bz-point-pill">{pointAwardLabel(props.award.points, props.award.teamName)}</p>
        <div className="bz-point-count">
          <span>Prochaine question dans :</span>
          <DrainingCircle
            progress={progress}
            value={remaining}
            size={broadcast ? 84 : 56}
            stroke={broadcast ? 5 : 4}
            numberSize={broadcast ? 32 : 22}
            numberColor="#FFCA28"
            track="rgba(255,255,255,0.2)"
            fill="#FFCA28"
          />
        </div>
        {broadcast ? null : <p className="bz-point-hint">Touchez pour fermer</p>}
      </div>
    </div>
  );
}

/** * Collapsible host aside block. Open/closed state is kept per party in localStorage. */
function HostAsideBlock(props: {
  partyId: string;
  blockId: string;
  title: string;
  titleExtra?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  const storageKey = `partygames:hostAside:${props.partyId}:${props.blockId}`;
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(storageKey) !== "0";
    } catch {
      return true;
    }
  });
  function toggle(): void {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(storageKey, next ? "1" : "0");
    } catch {
      /* * Private mode can reject storage writes. */
    }
  }
  return (
    <section className="bz-host-section">
      <button type="button" className="bz-host-section-toggle" aria-expanded={open} onClick={toggle}>
        <span className="bz-host-section-chevron" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span className="bz-host-section-title">{props.title}</span>
        {props.titleExtra}
      </button>
      {open ? <div className="bz-host-section-body">{props.children}</div> : null}
    </section>
  );
}

/** * Party code at section-title size, with a copy control. INCERTAIN: 28px rather than the 11px mono label. */
function HostJoinCode(props: { code: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <div className="bz-host-code-row">
      <div className="bz-host-code">{props.code}</div>
      <button
        type="button"
        className="bz-host-code-copy"
        onClick={() => {
          void navigator.clipboard.writeText(props.code).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }).catch(() => {
            /* * Clipboard can be denied. The code stays visible. */
          });
        }}
      >
        {copied ? "Copié" : "Copier"}
      </button>
    </div>
  );
}

/** * localStorage when available (player resume), else null. */
function persistentBucket(): Storage | null {
  return typeof globalThis.localStorage === "undefined" ? null : localStorage;
}

/** * Countdown length locked for the question on screen. The settings fields stay editable for the next one. */
function appliedBuzzerCountdownSec(snap: PartySnapshot | null): number {
  if (snap === null) return 0;
  return snap.appliedCountdownDurationSec ?? snap.countdownDurationSec ?? 5;
}

/** * Between-question pause locked for the question on screen. */
function appliedNextQuestionSec(snap: PartySnapshot | null): number {
  if (snap === null) return 0;
  return snap.appliedNextQuestionCountdownSec ?? snap.nextQuestionCountdownSec ?? 5;
}

/**
 * * Moves a legacy sessionStorage host token into localStorage once.
 *   localStorage is the only copy afterwards.
 */
function migrateHostTokenStorage(): void {
  if (typeof globalThis.localStorage === "undefined" || typeof globalThis.sessionStorage === "undefined") return;
  migrateLegacyHostTokens(sessionStorage, localStorage);
}

/** * Host token for one party. Reads localStorage after the one-time session migration. */
function findAdminBearerForPartyRouteId(routePartyIdRaw: string): string | null {
  if (routePartyIdRaw.trim() === "" || typeof globalThis.localStorage === "undefined") return null;
  migrateHostTokenStorage();
  return readHostToken(localStorage, canonicalPartyIdFromRoute(routePartyIdRaw));
}

/** * Player JWT for a party: this tab first, then the persistent copy kept when resume is allowed. */
function findPlayerJwtForPartyRouteId(routePartyIdRaw: string): string | null {
  if (routePartyIdRaw.trim() === "" || typeof globalThis.sessionStorage === "undefined")
    return null;
  return readPlayerToken(sessionStorage, persistentBucket(), routePartyIdRaw);
}

/** * Normalizes party id from the route (store + API use lowercase UUIDs). */
function canonicalPartyIdFromRoute(param: string | undefined): string {
  return (param ?? "").trim().toLowerCase();
}

/**
 * * Removes `#token=` after the bearer is stored.
 *   Other hash keys stay. The broadcast return link never receives the token.
 */
function stripAdminTokenFromAddressBar(): void {
  if (typeof globalThis.window === "undefined") return;
  const rawHash = window.location.hash;
  if (rawHash === "" || rawHash === "#") return;
  const frag = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(frag);
  } catch {
    return;
  }
  if (!params.has("token")) return;
  params.delete("token");
  const next = params.toString();
  window.history.replaceState(
    {},
    "",
    `${window.location.pathname}${window.location.search}${next === "" ? "" : `#${next}`}`,
  );
}

/**
 * * Browser-only: restores admin Bearer from `#token=` or localStorage on first paint.
 *   The hash is removed once the same token can be read back from localStorage.
 */
function peekAdminBearer(routePartyIdRaw: string): string | null {
  if (routePartyIdRaw.trim() === "" || typeof globalThis.window === "undefined") return null;
  const pidNorm = canonicalPartyIdFromRoute(routePartyIdRaw);
  const rawHash = window.location.hash;
  const h =
    typeof rawHash === "string" && rawHash.startsWith("#") ? rawHash.slice(1) : "";
  const frag = new URLSearchParams(h).get("token");
  if (frag !== null && frag.length > 0) {
    rememberSharedHostToken(pidNorm, frag);
    // * Keep the hash when storage did not keep the token (private mode, full disk).
    if (findAdminBearerForPartyRouteId(pidNorm) === frag.trim()) stripAdminTokenFromAddressBar();
    return frag;
  }
  return findAdminBearerForPartyRouteId(routePartyIdRaw);
}

/**
 * * Stores the host token in localStorage, one entry per party id (the UUID, not the join code).
 *   A reload of `/party/<uuid>/admin` reads that entry. The address bar does not keep the token.
 */
function rememberSharedHostToken(partyId: string, token: string): void {
  if (typeof globalThis.localStorage === "undefined") return;
  rememberHostToken(localStorage, partyId, token);
}

/** * Browser-only: player JWT persisted for `/party/:id/play` hydration before first React commit. */
function peekPlayerJwt(routePartyIdRaw: string): string | null {
  if (routePartyIdRaw === "" || typeof globalThis.sessionStorage === "undefined") return null;
  return findPlayerJwtForPartyRouteId(routePartyIdRaw);
}

/** * Admin path with no credential. The stored bearer is enough for a reload. */
function adminTableResumeTo(partyIdCanon: string): string {
  return `/party/${encodeURIComponent(partyIdCanon)}/admin`;
}

const STORAGE_LAST_PLAYER_PARTY = "partygames:lastPlayerPartyId";
const STORAGE_LAST_PLAYER_CODE = "partygames:lastPlayerJoinCode";
const STORAGE_LAST_ADMIN_PARTY = "partygames:lastAdminPartyId";

/** * Drops every stale admin Bearer key tied to `routePartyIdRaw` plus `lastAdminParty` hint when it matches (case-insensitive id suffix). */
function purgeAdminSessionForPartyRouteId(routePartyIdRaw: string): void {
  const needle = canonicalPartyIdFromRoute(routePartyIdRaw);
  if (needle === "") return;
  if (typeof globalThis.localStorage !== "undefined") {
    forgetHostToken(localStorage, needle);
  }
  if (typeof globalThis.sessionStorage === "undefined") return;
  forgetLegacyHostToken(sessionStorage, needle);

  const last = sessionStorage.getItem(STORAGE_LAST_ADMIN_PARTY);
  if (last !== null && canonicalPartyIdFromRoute(last) === needle) {
    sessionStorage.removeItem(STORAGE_LAST_ADMIN_PARTY);
  }

  if (typeof globalThis.window === "undefined") return;
  const rawHash = window.location.hash;
  if (rawHash === "" || rawHash === "#") return;
  const frag = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  try {
    const hp = new URLSearchParams(frag);
    if (hp.has("token")) {
      window.history.replaceState({}, "", `${window.location.pathname}${window.location.search}`);
    }
  } catch {
    /* noop */
  }
}

/** * Drops player JWT keys for a party id and last-player resume hints when they match. */
function purgePlayerSessionForPartyRouteId(routePartyIdRaw: string): void {
  if (typeof globalThis.sessionStorage === "undefined") return;
  const needle = canonicalPartyIdFromRoute(routePartyIdRaw);
  if (needle === "") return;
  forgetPlayerToken(sessionStorage, persistentBucket(), needle);
  const last = sessionStorage.getItem(STORAGE_LAST_PLAYER_PARTY);
  if (last !== null && canonicalPartyIdFromRoute(last) === needle) {
    sessionStorage.removeItem(STORAGE_LAST_PLAYER_PARTY);
    sessionStorage.removeItem(STORAGE_LAST_PLAYER_CODE);
  }
}

/** * Records the player party id for the home page resume link; join code is optional display cache. */
function rememberPlayerParty(partyId: string, joinCode?: string): void {
  if (typeof globalThis.sessionStorage === "undefined") return;
  const id = canonicalPartyIdFromRoute(partyId);
  if (id === "") return;
  sessionStorage.setItem(STORAGE_LAST_PLAYER_PARTY, id);
  if (joinCode !== undefined && joinCode !== "")
    sessionStorage.setItem(STORAGE_LAST_PLAYER_CODE, joinCode);
}

/** * Records the admin party id after create or when the host panel is open with a valid token. */
function rememberAdminParty(partyId: string): void {
  if (typeof globalThis.sessionStorage === "undefined") return;
  const id = canonicalPartyIdFromRoute(partyId);
  if (id === "") return;
  sessionStorage.setItem(STORAGE_LAST_ADMIN_PARTY, id);
}

function listPartyIdsWithStoredPlayerJwt(): string[] {
  if (typeof globalThis.sessionStorage === "undefined") return [];
  return listPlayerTokenPartyIds(sessionStorage, persistentBucket());
}

function listPartyIdsWithStoredAdminToken(): string[] {
  if (typeof globalThis.localStorage === "undefined") return [];
  migrateHostTokenStorage();
  return listStoredHostPartyIds(localStorage);
}

/** * Party id if a player JWT is still in session for this tab. */
function resolvePlayerPartyIdToResume(): string | null {
  if (typeof globalThis.sessionStorage === "undefined") return null;
  const last = sessionStorage.getItem(STORAGE_LAST_PLAYER_PARTY);
  if (last !== null && last !== "" && findPlayerJwtForPartyRouteId(last) !== null) {
    const c = canonicalPartyIdFromRoute(last);
    return c === "" ? null : c;
  }
  const all = listPartyIdsWithStoredPlayerJwt();
  if (all.length === 0) return null;
  const c = canonicalPartyIdFromRoute(all[0] ?? "");
  return c === "" ? null : c;
}

/** * Party id if an admin token is still in session for this tab. */
function resolveAdminPartyIdToResume(): string | null {
  if (typeof globalThis.sessionStorage === "undefined") return null;
  const lastStored = sessionStorage.getItem(STORAGE_LAST_ADMIN_PARTY);
  if (lastStored !== null && lastStored.trim() !== "") {
    const lastCanon = canonicalPartyIdFromRoute(lastStored);
    if (lastCanon === "") {
      sessionStorage.removeItem(STORAGE_LAST_ADMIN_PARTY);
    } else if (findAdminBearerForPartyRouteId(lastCanon) !== null) {
      return lastCanon;
    } else {
      sessionStorage.removeItem(STORAGE_LAST_ADMIN_PARTY);
    }
  }
  const all = listPartyIdsWithStoredAdminToken();
  if (all.length === 0) return null;
  const c = canonicalPartyIdFromRoute(all[0] ?? "");
  return c === "" ? null : c;
}

/** * Outcome when loading `/api/parties/:id`; drives accurate resume / error screens. */
type PartySnapLoadOutcome =
  | { kind: "ok"; snapshot: PartySnapshot }
  | { kind: "not_found" }
  | { kind: "bad_token" }
  | { kind: "aborted" }
  | { kind: "network"; message: string }
  | { kind: "http_error"; status: number; body: string };

/** * Loads a party snapshot ; optional Bearer unlocks fields reserved for authenticated host. */
/**
 * * Newest of two snapshots (`updatedAt`): a refetch after a socket (re)connect must not
 *   overwrite a fresher patch that arrived meanwhile.
 */
function newestSnapshot(prev: PartySnapshot | null, next: PartySnapshot): PartySnapshot {
  if (prev === null || typeof prev.updatedAt !== "number" || typeof next.updatedAt !== "number") {
    return next;
  }
  return next.updatedAt >= prev.updatedAt ? next : prev;
}

/**
 * * The server sends nothing when a socket joins its room: anything that changed between the
 *   first page load and the connection, or while the phone slept / the network dropped, would be
 *   missed until the next change. So every (re)connect reloads the current state.
 */
function refreshSnapshotOnConnect(
  socket: Socket,
  partyId: string,
  bearer: string | undefined,
  apply: (snapshot: PartySnapshot) => void,
): void {
  socket.on("connect", () => {
    void loadPartySnapshot(partyId, { bearer }).then((outcome) => {
      if (outcome.kind === "ok") apply(outcome.snapshot);
    });
  });
}

async function loadPartySnapshot(
  partyId: string,
  opts?: { bearer?: string | undefined; signal?: AbortSignal | undefined },
): Promise<PartySnapLoadOutcome> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const bearer = opts?.bearer?.trim();
  if (typeof bearer === "string" && bearer !== "") headers.Authorization = `Bearer ${bearer}`;
  try {
    const res = await fetch(withBase(`/api/parties/${encodeURIComponent(partyId)}`), {
      credentials: "same-origin",
      headers,
      signal: opts?.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let errCode = "";
      try {
        const j = JSON.parse(text) as { error?: string };
        errCode = typeof j.error === "string" ? j.error : "";
      } catch {
        /* noop */
      }
      if (res.status === 401 || errCode === "UNAUTHORIZED") return { kind: "bad_token" };
      if (res.status === 404 || errCode === "NOT_FOUND") return { kind: "not_found" };
      return { kind: "http_error", status: res.status, body: text.slice(0, 320) };
    }
    try {
      const snapshot = JSON.parse(text) as PartySnapshot;
      return { kind: "ok", snapshot };
    } catch {
      return { kind: "http_error", status: res.status, body: "INVALID_JSON" };
    }
  } catch (e: unknown) {
    if (opts?.signal?.aborted || (e instanceof DOMException && e.name === "AbortError")) {
      return { kind: "aborted" };
    }
    return { kind: "network", message: e instanceof Error ? e.message : String(e) };
  }
}

function uniqueLines(lines: string[]): string[] {
  return [...new Set(lines.filter((line) => line !== ""))];
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(withBase(path), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text || `${r.status}`);
  return text === "" ? (undefined as T) : (JSON.parse(text) as T);
}

/** * Plays a short SFX URL (buzzer / animateur echo). Best-effort ; ignores autoplay blocks. */
function playSfxUrl(url: string | undefined | null): void {
  const u = typeof url === "string" ? url.trim() : "";
  if (u === "") return;
  try {
    const audioEl = new Audio(u);
    void audioEl.play().catch(() => {});
  } catch {
    /* noop */
  }
}

/**
 * * Seconds left on the pre-buzzer countdown.
 *   `0` means the open time has passed even if the server flag is still false.
 */
function buzzerCountdownRemainingSec(snap: PartySnapshot, nowMs: number): number | null {
  if (snap.state !== "round_active" || snap.buzzWindowOpen) return null;
  if (typeof snap.countdownStartedAt !== "number") return null;
  const durationSec = appliedBuzzerCountdownSec(snap);
  if (durationSec <= 0) return null;
  return nextQuestionCountdownRemainingSec(snap.countdownStartedAt, durationSec, nowMs);
}

/** * True while « Prêt ? » is the step on screen, before the pre-buzzer countdown. */
function readyPhaseOnScreen(snap: PartySnapshot): boolean {
  return (
    snap.state === "round_active" &&
    snap.readyPhaseStartedAt != null &&
    snap.countdownStartedAt == null &&
    snap.buzzWindowOpen !== true
  );
}

/**
 * * Check or hourglass in front of a player name.
 *   Shown only while « Prêt ? » is enabled. Both glyphs are 1em so the names stay aligned.
 *   INCERTAIN: green check #1E7A3C and orange hourglass #F07800 are a Design UI proposal.
 */
type MergeablePlayer = PartySnapshot["players"][number];

/**
 * * Host « Fusionner deux joueurs »: step 1 picks the two rows, step 2 the pseudo and team kept.
 *   The most recent row survives (its device holds the live token); points add up.
 */
function MergePlayersDialog(props: {
  players: MergeablePlayer[];
  teamsOn: boolean;
  onCancel: () => void;
  onConfirm: (body: { playerIds: [string, string]; displayNameFrom: string; teamFrom: string }) => void;
}): JSX.Element {
  const { players, teamsOn, onCancel, onConfirm } = props;
  const [idA, setIdA] = useState("");
  const [idB, setIdB] = useState("");
  const [step, setStep] = useState<1 | 2>(1);
  const [nameFrom, setNameFrom] = useState("");
  const [teamFrom, setTeamFrom] = useState("");
  const a = players.find((p) => p.id === idA);
  const b = players.find((p) => p.id === idB);
  const ready = a !== undefined && b !== undefined && a.id !== b.id;
  const newest = ready ? ((a.joinedAt ?? 0) > (b.joinedAt ?? 0) ? a : b) : undefined;
  const oldest = ready ? (newest === a ? b : a) : undefined;
  const teamLabel = (p: MergeablePlayer): string => (p.teamId == null ? "sans équipe" : `équipe ${p.teamId}`);

  const select = (label: string, value: string, other: string, set: (v: string) => void) => (
    <label style={{ display: "block", marginBottom: 10 }}>
      {label}
      <select
        style={{ display: "block", width: "100%", marginTop: 6 }}
        value={value}
        onChange={(event) => set(event.target.value)}
      >
        <option value="">Choisir…</option>
        {players.map((p) => (
          <option key={p.id} value={p.id} disabled={p.id === other}>
            {p.displayName} ({p.score} pts{teamsOn ? `, ${teamLabel(p)}` : ""})
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div
      role="presentation"
      className="bz-modal-overlay"
      onMouseDown={(evt) => {
        if (evt.target === evt.currentTarget) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="merge-players-title"
        className="bz-modal-dialog"
        onMouseDown={(evt) => evt.stopPropagation()}
      >
        <h2 id="merge-players-title">Fusionner deux joueurs</h2>
        {step === 1 || !ready ? (
          <>
            <p className="bz-muted" style={{ marginTop: 0 }}>
              Pour un joueur qui a perdu sa session (téléphone éteint, navigateur vidé) et s’est
              réinscrit : ses deux inscriptions deviennent une seule, points additionnés.
            </p>
            {select("Joueur", idA, idB, setIdA)}
            {select("À fusionner avec", idB, idA, setIdB)}
            <div className="bz-modal-actions">
              <button type="button" onClick={onCancel}>
                Annuler
              </button>
              <button
                type="button"
                className="bz-primary"
                disabled={!ready}
                onClick={() => {
                  if (newest === undefined) return;
                  setNameFrom(newest.id);
                  setTeamFrom(newest.id);
                  setStep(2);
                }}
              >
                Suivant
              </button>
            </div>
          </>
        ) : (
          <>
            <fieldset style={{ border: "none", padding: 0, margin: "0 0 10px" }}>
              <legend>Pseudo conservé</legend>
              {[newest, oldest].map((p) =>
                p === undefined ? null : (
                  <label key={p.id} style={{ display: "block" }}>
                    <input
                      type="radio"
                      name="merge-name"
                      checked={nameFrom === p.id}
                      onChange={() => setNameFrom(p.id)}
                    />{" "}
                    {p.displayName}
                    {p === newest ? " (le plus récent)" : ""}
                  </label>
                ),
              )}
            </fieldset>
            {teamsOn ? (
              <fieldset style={{ border: "none", padding: 0, margin: "0 0 10px" }}>
                <legend>Équipe conservée</legend>
                {[newest, oldest].map((p) =>
                  p === undefined ? null : (
                    <label key={p.id} style={{ display: "block" }}>
                      <input
                        type="radio"
                        name="merge-team"
                        checked={teamFrom === p.id}
                        onChange={() => setTeamFrom(p.id)}
                      />{" "}
                      {teamLabel(p)} ({p.displayName}
                      {p === newest ? ", le plus récent" : ""})
                    </label>
                  ),
                )}
              </fieldset>
            ) : null}
            <p style={{ margin: "0 0 6px" }}>
              Points : {a.score} + {b.score} = <strong>{a.score + b.score}</strong>
            </p>
            <p className="bz-muted" style={{ margin: 0 }}>
              L’appareil de l’inscription la plus récente ({newest?.displayName}) reste connecté ;
              l’autre inscription est retirée de la partie.
            </p>
            <div className="bz-modal-actions">
              <button type="button" onClick={() => setStep(1)}>
                Retour
              </button>
              <button
                type="button"
                className="bz-primary"
                onClick={() =>
                  onConfirm({
                    playerIds: [a.id, b.id],
                    displayNameFrom: nameFrom,
                    teamFrom: teamsOn ? teamFrom : (newest?.id ?? b.id),
                  })
                }
              >
                Fusionner
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ReadyListMark(props: { snap: PartySnapshot; playerId: string }): JSX.Element | null {
  if (props.snap.readyCheckEnabled !== true) return null;
  const ready = (props.snap.readyPlayers ?? []).includes(props.playerId);
  return (
    <span
      className={ready ? "bz-ready-mark is-ready" : "bz-ready-mark is-waiting"}
      role="img"
      aria-label={ready ? "Prêt" : "Pas encore prêt"}
    >
      {ready ? (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path fill="currentColor" d="M9.2 16.6 4.8 12.2l1.4-1.4 3 3 8.2-8.2 1.4 1.4z" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="currentColor"
            d="M6 2h12v2.2c0 1.5-.7 2.8-1.8 3.8L12 12l4.2 4c1.1 1 1.8 2.3 1.8 3.8V22H6v-2.2c0-1.5.7-2.8 1.8-3.8L12 12 7.8 8C6.7 7 6 5.7 6 4.2V2zm2.2 2v.2c0 .7.3 1.3.9 1.8L12 8.6l2.9-2.6c.6-.5.9-1.1.9-1.8V4H8.2zM8.2 20h7.6v-.2c0-.7-.3-1.3-.9-1.8L12 15.4l-2.9 2.6c-.6.5-.9 1.1-.9 1.8V20z"
          />
        </svg>
      )}
    </span>
  );
}

/** * Points attribués sur « bonne réponse » pour la vignette / question courante (affiche boutons animateur). */
function hostGoodPointsHint(board: PartyGameBoardSurface | null | undefined): number {
  if (board === null || board === undefined) return 1;
  if (board.kind === "quiz") return board.points;
  if (board.kind === "image_buzz") return board.awardPoints;
  if (board.kind === "progressive_guess" && board.phase === "clue")
    return typeof board.awardPoints === "number" ? board.awardPoints : 1;
  return 1;
}

const STORAGE_PREFERRED_BUZZ_KEY = "partygames:preferredBuzzSoundKey";

function readPreferredBuzzSoundKey(): string | null {
  if (typeof globalThis.sessionStorage === "undefined") return null;
  const v = sessionStorage.getItem(STORAGE_PREFERRED_BUZZ_KEY)?.trim();
  return v !== undefined && v !== "" ? v : null;
}

function writePreferredBuzzSoundKey(key: string): void {
  if (typeof globalThis.sessionStorage === "undefined") return;
  sessionStorage.setItem(STORAGE_PREFERRED_BUZZ_KEY, key);
}

/** * Reads JWT `sub` (player row id) for Socket.IO eviction / verdict routing. */
function parseJwtPlayerSub(tok: string): string | null {
  try {
    const [, body] = tok.split(".");
    if (body === undefined) return null;
    let b64 = body.replace(/-/gu, "+").replace(/_/gu, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const json = globalThis.atob(b64);
    interface Decoded {
      sub?: string;
    }
    const payload = JSON.parse(json) as Decoded;
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

function BuzzSoundPickerBlock(props: {
  sectionId: string;
  title: string;
  lead?: string | undefined;
  soundsLib: { defaultBuzzerKey: string; sounds: CatalogSoundEntry[] } | null;
  value: string;
  onChange: (key: string) => void;
  disabled?: boolean | undefined;
}): JSX.Element {
  const { sectionId, title, lead, soundsLib, value, onChange, disabled } = props;
  return (
    <section aria-labelledby={sectionId}>
      <h3 id={sectionId} style={{ fontSize: 16, margin: "14px 0 8px" }}>
        {title}
      </h3>
      {soundsLib === null ? (
        <p style={{ margin: 0, opacity: 0.75 }}>Chargement des sons…</p>
      ) : soundsLib.sounds.length === 0 ? (
        <p style={{ margin: 0, opacity: 0.75 }}>Aucun son disponible (défaut serveur).</p>
      ) : (
        <>
          {typeof lead === "string" && lead !== "" ? (
            <p style={{ margin: "0 0 10px", fontSize: 14, opacity: 0.85 }}>{lead}</p>
          ) : null}
          <div className="bz-join-sound-row">
            <select
              aria-labelledby={sectionId}
              className="bz-join-sound-select"
              value={value}
              disabled={disabled === true}
              onChange={(e) => onChange(e.target.value)}
            >
              {groupCatalogSoundsForJoin(soundsLib.sounds).map((g) => (
                <optgroup key={g.label} label={g.label}>
                  {g.items.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <button
              type="button"
              className="bz-join-sound-preview"
              disabled={disabled === true}
              onClick={() => {
                const hit = soundsLib.sounds.find((x) => x.key === value);
                playSfxUrl(hit?.url);
              }}
            >
              Écouter
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function QuizIntermissionPanel(props: {
  intermission: NonNullable<PartySnapshot["quizIntermission"]>;
}): JSX.Element {
  const data = props.intermission;
  if (data.mode === "speed") {
    return (
      <section className="bz-quiz-intermission bz-quiz-intermission--speed">
        {data.winnerName !== null ? (
          <>
            <p className="bz-quiz-intermission-winner">{data.winnerName}</p>
            <p className="bz-quiz-intermission-answer">{data.correctAnswerLabel}</p>
          </>
        ) : (
          <>
            {/* INCERTAIN: FB Coding Agent, 24/12/2026, aucun gagnant en Rapidité : « Personne n'a trouvé » puis la bonne réponse, à confirmer par Minipen */}
            <p className="bz-quiz-intermission-winner">Personne n&apos;a trouvé</p>
            <p className="bz-quiz-intermission-answer">{data.correctAnswerLabel}</p>
          </>
        )}
      </section>
    );
  }
  return (
    <section className="bz-quiz-intermission bz-quiz-intermission--everyone">
      <div className="bz-quiz-bars">
        {data.bars.map((bar) => (
          <div key={bar.choiceIndex} className="bz-quiz-bar-col">
            {bar.correct && data.fastestCorrectName !== null ? (
              <p className="bz-quiz-bar-fastest">{data.fastestCorrectName}</p>
            ) : (
              <p className="bz-quiz-bar-fastest bz-quiz-bar-fastest--empty">&nbsp;</p>
            )}
            <div className="bz-quiz-bar-track">
              <div
                className={bar.correct ? "bz-quiz-bar bz-quiz-bar--correct" : "bz-quiz-bar bz-quiz-bar--other"}
                style={{ height: `${Math.max(bar.percent, bar.votes > 0 ? 8 : 4)}%` }}
              />
            </div>
            <p className="bz-quiz-bar-label">
              {String.fromCharCode(65 + bar.choiceIndex)}. {bar.label}
            </p>
            <p className="bz-quiz-bar-stats">
              {bar.percent}% · {bar.votes} {bar.votes <= 1 ? "vote" : "votes"}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

function SecretMenuModal(props: {
  open: boolean;
  enableTestPacks: boolean;
  enableFamilyAvatars: boolean;
  onChangeTestPacks: (on: boolean) => void;
  onChangeFamilyAvatars: (on: boolean) => void;
  onClose: () => void;
}): JSX.Element | null {
  if (!props.open) return null;
  return (
    <div
      role="presentation"
      className="bz-modal-overlay"
      onMouseDown={(evt) => {
        if (evt.target === evt.currentTarget) props.onClose();
      }}
    >
      <div className="bz-modal bz-secret-menu" role="dialog" aria-modal="true" aria-label="Menu secret">
        <label className="bz-secret-toggle">
          <input
            type="checkbox"
            checked={props.enableTestPacks}
            onChange={(event) => props.onChangeTestPacks(event.target.checked)}
          />
          Activer les packs de tests
        </label>
        <label className="bz-secret-toggle">
          <input
            type="checkbox"
            checked={props.enableFamilyAvatars}
            onChange={(event) => props.onChangeFamilyAvatars(event.target.checked)}
          />
          Activer les avatars de la famille
        </label>
        <div className="bz-modal-actions">
          <button type="button" className="bz-primary" onClick={props.onClose}>
            Fermer
          </button>
        </div>
      </div>
    </div>
  );
}

function Shell(props: {
  title: string;
  children: React.ReactNode;
  /** * Wider readable column on host dashboard. */
  wide?: boolean;
}): JSX.Element {
  const location = useLocation();
  const secretAllowed = location.pathname === "/" || location.pathname === "/create";
  const clickTimesRef = useRef<number[]>([]);
  const [secretOpen, setSecretOpen] = useState(false);
  const [enableTestPacks, setEnableTestPacks] = useState(() => readSecretFlag(SECRET_TEST_PACKS_KEY));
  const [enableFamilyAvatars, setEnableFamilyAvatars] = useState(() =>
    readSecretFlag(SECRET_FAMILY_AVATARS_KEY),
  );

  function onLogoClick(event: React.MouseEvent<HTMLAnchorElement>): void {
    if (!secretAllowed) return;
    const now = Date.now();
    const recent = clickTimesRef.current.filter((at) => now - at <= SECRET_LOGO_CLICK_WINDOW_MS);
    recent.push(now);
    clickTimesRef.current = recent;
    if (recent.length >= SECRET_LOGO_CLICK_COUNT) {
      // * The seventh click opens the menu instead of following the home link.
      event.preventDefault();
      clickTimesRef.current = [];
      setEnableTestPacks(readSecretFlag(SECRET_TEST_PACKS_KEY));
      setEnableFamilyAvatars(readSecretFlag(SECRET_FAMILY_AVATARS_KEY));
      setSecretOpen(true);
    }
  }

  return (
    <div className="bz-app">
      <div
        className={`bz-shell-container${props.wide ? " bz-shell--wide" : ""}`}
      >
        <header className="bz-header">
          <Link to="/" className="bz-logo" style={{ fontSize: 24 }} onClick={onLogoClick}>
            <span>buzzy</span>
            <span className="bz-logo-dot" />
          </Link>
          <span className="bz-page-title">{props.title}</span>
          <nav>
            <Link to="/">Accueil</Link>
            <Link to="/create">Créer</Link>
            <Link to="/join">Rejoindre</Link>
          </nav>
        </header>
        {props.children}
        <SecretMenuModal
          open={secretOpen}
          enableTestPacks={enableTestPacks}
          enableFamilyAvatars={enableFamilyAvatars}
          onChangeTestPacks={(on) => {
            setEnableTestPacks(on);
            writeSecretFlag(SECRET_TEST_PACKS_KEY, on);
          }}
          onChangeFamilyAvatars={(on) => {
            setEnableFamilyAvatars(on);
            writeSecretFlag(SECRET_FAMILY_AVATARS_KEY, on);
          }}
          onClose={() => setSecretOpen(false)}
        />
      </div>
    </div>
  );
}

function Home(): JSX.Element {
  const [playerResume, setPlayerResume] = useState<{
    partyId: string;
    joinCode: string;
  } | null>(null);
  const [adminResume, setAdminResume] = useState<{
    partyId: string;
    joinCode: string;
  } | null>(null);
  const [homeSoundsLib, setHomeSoundsLib] = useState<{
    defaultBuzzerKey: string;
    sounds: CatalogSoundEntry[];
  } | null>(null);
  const [homeBuzzPick, setHomeBuzzPick] = useState("");
  const [resumeAdminDeleting, setResumeAdminDeleting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function loadResume(): Promise<void> {
      if (typeof globalThis.sessionStorage === "undefined") return;
      const pidP = resolvePlayerPartyIdToResume();
      const pidA = resolveAdminPartyIdToResume();
      let pRes: { partyId: string; joinCode: string } | null = null;
      let aRes: { partyId: string; joinCode: string } | null = null;
      if (pidP !== null) {
        const lastStored = sessionStorage.getItem(STORAGE_LAST_PLAYER_PARTY);
        const cachedCode =
          lastStored === pidP ? sessionStorage.getItem(STORAGE_LAST_PLAYER_CODE) ?? "" : "";
        try {
          const s = await fetchJson<PartySnapshot>(
            `/api/parties/${encodeURIComponent(pidP)}`,
          );
          pRes = { partyId: pidP, joinCode: s.joinCode };
        } catch {
          pRes = {
            partyId: pidP,
            joinCode: cachedCode.length >= 4 ? cachedCode : "",
          };
        }
      }
      if (pidA !== null) {
        const bearerA = findAdminBearerForPartyRouteId(pidA);
        if (bearerA === null || bearerA === "") {
          purgeAdminSessionForPartyRouteId(pidA);
          aRes = null;
        } else {
          const outA = await loadPartySnapshot(pidA, { bearer: bearerA });
          if (outA.kind === "ok") {
            aRes = { partyId: pidA, joinCode: outA.snapshot.joinCode };
          } else if (outA.kind === "bad_token") {
            purgeAdminSessionForPartyRouteId(pidA);
            aRes = null;
          } else if (outA.kind === "not_found") {
            // * The party is gone from memory. The stored host token stays for the next reload.
            aRes = null;
          } else {
            aRes = { partyId: pidA, joinCode: "" };
          }
        }
      }
      if (!cancelled) {
        setPlayerResume(pRes);
        setAdminResume(aRes);
      }
    }
    void loadResume();
    function onVis(): void {
      if (document.visibilityState === "visible") void loadResume();
    }
    document.addEventListener("visibilitychange", onVis);
    return (): void => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  useEffect(() => {
    void fetchJson<{ defaultBuzzerKey: string; sounds: CatalogSoundEntry[] }>(`/api/sounds`).then(
      setHomeSoundsLib,
    );
  }, []);

  useEffect(() => {
    if (homeSoundsLib === null || homeBuzzPick !== "") return;
    const pref = readPreferredBuzzSoundKey();
    const fromPref =
      pref !== null && homeSoundsLib.sounds.some((s) => s.key === pref) ? pref : null;
    const d = homeSoundsLib.defaultBuzzerKey.trim();
    const hasDefault = homeSoundsLib.sounds.some((s) => s.key === d);
    const fb = homeSoundsLib.sounds[0]?.key ?? "";
    setHomeBuzzPick(fromPref ?? (hasDefault ? d : fb));
  }, [homeSoundsLib, homeBuzzPick]);

  async function onDeleteAdminResumeParty(): Promise<void> {
    if (adminResume === null) return;
    if (
      typeof globalThis.window !== "undefined" &&
      !window.confirm(
        "Supprimer cette partie sur le serveur ? Les joueurs seront déconnectés.",
      )
    )
      return;
    const bearerH = findAdminBearerForPartyRouteId(adminResume.partyId);
    if (bearerH === null || bearerH === "") {
      purgeAdminSessionForPartyRouteId(adminResume.partyId);
      setAdminResume(null);
      return;
    }
    setResumeAdminDeleting(true);
    try {
      const delPath = withBase(
        `/api/parties/${encodeURIComponent(adminResume.partyId)}/host/delete`,
      );
      const res = await fetch(delPath, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Authorization: `Bearer ${bearerH}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        interface ErrBody {
          error?: string;
        }
        const text = await res.text();
        let detail = text.slice(0, 280);
        if (text !== "") {
          try {
            detail = (JSON.parse(text) as ErrBody).error ?? text;
          } catch {
            /* noop */
          }
        }
        window.alert(`Suppression impossible : ${detail}`);
        return;
      }
      purgeAdminSessionForPartyRouteId(adminResume.partyId);
      setAdminResume(null);
    } finally {
      setResumeAdminDeleting(false);
    }
  }

  return (
    <Shell title="Accueil">
      <section className="bz-hero">
        <span className="bz-eyebrow">Live quiz · soirées en temps réel</span>
        <h1 className="bz-hero-title">
          Le buzzer<br />dans la poche.
        </h1>
        <p className="bz-hero-lead">
          Un code, un QR, et tes joueurs buzzent depuis leur téléphone
          pendant que tu fais défiler les questions ou la vidéo — tout
          est synchronisé.
        </p>
        <div className="bz-cta-row">
          <Link to="/create" className="bz-cta bz-primary">
            Créer une partie
          </Link>
          <Link to="/join" className="bz-cta">
            Rejoindre avec un code
          </Link>
        </div>
      </section>

      <section className="bz-home-player-prefs" style={{ marginTop: 28 }}>
        <BuzzSoundPickerBlock
          sectionId="home-buzz-sound-heading"
          title="Ton buzzer pour la prochaine partie"
          lead="Réglage mémorisé sur cet appareil : il sera repris automatiquement sur « Rejoindre »."
          soundsLib={homeSoundsLib}
          value={homeBuzzPick}
          onChange={(k) => {
            setHomeBuzzPick(k);
            writePreferredBuzzSoundKey(k);
          }}
        />
      </section>

      {(playerResume !== null || adminResume !== null) ? (
        <section className="bz-resume-grid">
          {playerResume !== null ? (
            <Link
              to={`/party/${encodeURIComponent(playerResume.partyId)}/play`}
              className="bz-card bz-resume-card"
            >
              <span className="bz-pill bz-accent">session joueur</span>
              <h2>Reprendre le lobby</h2>
              <p>
                Une session joueur est enregistrée dans cet onglet —
                tu peux retourner directement dans la partie.
              </p>
              <span className="bz-resume-foot">
                {playerResume.joinCode.length >= 4 ? (
                  <>code <code className="bz-code">{playerResume.joinCode}</code></>
                ) : (
                  <>session active</>
                )}
                <span className="bz-arrow" aria-hidden="true">→</span>
              </span>
            </Link>
          ) : null}

          {adminResume !== null ? (
            <div className="bz-resume-slot">
              <Link to={adminTableResumeTo(adminResume.partyId)} className="bz-card bz-resume-card">
                <span className="bz-pill bz-info">jeton animateur</span>
                <h2>Reprendre le tableau</h2>
                <p>
                  Ton jeton d'animateur est encore actif sur ce navigateur —
                  tu peux rouvrir le tableau de cette partie.
                </p>
                <span className="bz-resume-foot">
                  {adminResume.joinCode.length >= 4 ? (
                    <>code joueurs <code className="bz-code">{adminResume.joinCode}</code></>
                  ) : (
                    <>jeton actif</>
                  )}
                  <span className="bz-arrow" aria-hidden="true">→</span>
                </span>
              </Link>
              <button
                type="button"
                className="bz-home-admin-delete-btn"
                disabled={resumeAdminDeleting}
                onClick={() => void onDeleteAdminResumeParty()}
              >
                {resumeAdminDeleting ? "Suppression…" : "Supprimer ce salon"}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </Shell>
  );
}

function Join(): JSX.Element {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [partyId, setPartyId] = useState(() =>
    canonicalPartyIdFromRoute(params.get("party") ?? ""),
  );
  const [snap, setSnap] = useState<PartySnapshot | null>(null);
  const [name, setName] = useState("");
  const [teamId, setTeamId] = useState<number>(1);
  /** * Slug echoed to `POST /join` — initialised once `/api/avatars` loads. */
  const [avatarKeyChosen, setAvatarKeyChosen] = useState("");
  const [avatarsLib, setAvatarsLib] = useState<{
    defaultKey: string;
    avatars: Array<{ key: string; label: string; url: string }>;
  } | null>(null);
  const [soundsLib, setSoundsLib] = useState<{
    defaultBuzzerKey: string;
    sounds: CatalogSoundEntry[];
  } | null>(null);
  /** * Key sent to `POST /join` — initialised once `/api/sounds` loads. */
  const [buzzSoundKeyChosen, setBuzzSoundKeyChosen] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const partyQuery =
      snap?.id !== undefined && snap.id !== ""
        ? `?partyId=${encodeURIComponent(snap.id)}`
        : "";
    void fetchJson<{
      defaultKey: string;
      avatars: Array<{ key: string; label: string; url: string }>;
    }>(`/api/avatars${partyQuery}`).then(setAvatarsLib);
  }, [snap?.id]);

  useEffect(() => {
    void fetchJson<{ defaultBuzzerKey: string; sounds: CatalogSoundEntry[] }>(`/api/sounds`).then(
      setSoundsLib,
    );
  }, []);

  useEffect(() => {
    const c = params.get("code") ?? "";
    const pRaw = params.get("party");
    setCode(c);
    if (params.has("party")) setPartyId(canonicalPartyIdFromRoute(pRaw ?? ""));
    else if (c.trim() === "") setPartyId("");
  }, [params]);

  useEffect(() => {
    async function sync(): Promise<void> {
      const pidNorm = canonicalPartyIdFromRoute(partyId);
      if (pidNorm.length >= 30) {
        try {
          setSnap(
            await fetchJson<PartySnapshot>(
              `/api/parties/${encodeURIComponent(pidNorm)}`,
            ),
          );
        } catch {
          setSnap(null);
        }
        return;
      }
      const c = code.trim().toUpperCase();
      if (c.length < 4) {
        setSnap(null);
        return;
      }
      try {
        const m = await fetchJson<{ snapshot: PartySnapshot; partyId: string }>(
          `/api/parties/meta-by-code/${encodeURIComponent(c)}`,
        );
        setPartyId(canonicalPartyIdFromRoute(m.partyId));
        setSnap(m.snapshot);
      } catch {
        setSnap(null);
      }
    }
    void sync();
  }, [code, partyId]);

  useEffect(() => {
    if (avatarsLib === null || avatarKeyChosen !== "") return;
    const first = avatarsLib.avatars[0]?.key ?? avatarsLib.defaultKey;
    setAvatarKeyChosen(avatarsLib.defaultKey || first);
  }, [avatarsLib, avatarKeyChosen]);

  useEffect(() => {
    if (soundsLib === null || buzzSoundKeyChosen !== "") return;
    const pref = readPreferredBuzzSoundKey();
    const fromPref =
      pref !== null && soundsLib.sounds.some((s) => s.key === pref) ? pref : null;
    const d = soundsLib.defaultBuzzerKey.trim();
    const hasDefault = soundsLib.sounds.some((s) => s.key === d);
    const fallback = soundsLib.sounds[0]?.key ?? "";
    setBuzzSoundKeyChosen(fromPref ?? (hasDefault ? d : fallback));
  }, [soundsLib, buzzSoundKeyChosen]);

  const pidNormField = canonicalPartyIdFromRoute(partyId);
  const joinPartyIdResolved: string =
    pidNormField !== "" ? pidNormField : snap !== null ? canonicalPartyIdFromRoute(snap.id) : "";

  async function onSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    const pidCanon = joinPartyIdResolved;
    if (!snap || pidCanon === "") {
      if (snap !== null && pidCanon === "")
        setErr(
          "Impossible de déterminer l’identifiant de la partie. Attendez le chargement ou rafraîchissez la page.",
        );
      return;
    }
    setLoading(true);
    setErr(null);
    try {
      const key =
        avatarKeyChosen !== ""
          ? avatarKeyChosen
          : avatarsLib?.defaultKey ?? avatarsLib?.avatars[0]?.key ?? "";
      const body: Record<string, unknown> = { displayName: name.trim(), avatarKey: key };
      if (snap.maxTeams != null && snap.maxTeams >= 2) body.teamId = teamId;
      if (buzzSoundKeyChosen.trim() !== "") body.buzzSoundKey = buzzSoundKeyChosen.trim();
      const res = await fetchJson<{ playerToken: string }>(
        `/api/parties/${encodeURIComponent(pidCanon)}/join`,
        { method: "POST", body: JSON.stringify(body) },
      );
      rememberPlayerToken(
        sessionStorage,
        persistentBucket(),
        pidCanon,
        res.playerToken,
        snap.allowPlayerResume === true,
      );
      rememberPlayerParty(pidCanon, snap.joinCode);
      nav(`/party/${encodeURIComponent(pidCanon)}/play`);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Erreur");
    }
    setLoading(false);
  }

  const needsTeam = snap !== null && snap.maxTeams !== null && snap.maxTeams >= 2;
  /** * Pseudo to resume with: a stored token whose player is still in the party. */
  const resumeToken =
    joinPartyIdResolved !== "" ? peekPlayerJwt(joinPartyIdResolved) : null;
  const resumeName =
    resumeToken !== null && snap !== null ? resumablePlayerName(resumeToken, snap.players) : null;

  return (
    <Shell title="Rejoindre une partie">
      {resumeName !== null ? (
        <div style={{ marginBottom: 16 }}>
          <p style={{ margin: "0 0 8px" }}>
            Cet appareil participe déjà à cette partie sous le pseudo « {resumeName} ».
          </p>
          <button
            type="button"
            onClick={() =>
              nav(`/party/${encodeURIComponent(joinPartyIdResolved)}/play`)
            }
          >
            Reprendre la partie en tant que « {resumeName} »
          </button>
          <p className="bz-muted" style={{ margin: "8px 0 0" }}>
            Ou inscris-toi ci-dessous comme nouveau joueur.
          </p>
        </div>
      ) : null}
      <form onSubmit={(e) => void onSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label>
          Code
          <input
            style={{ width: "100%", marginTop: 4 }}
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="ABCDEF"
          />
        </label>
        <label>
          Pseudo (2–48 caractères)
          <input
            style={{ width: "100%", marginTop: 4 }}
            value={name}
            minLength={2}
            maxLength={48}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <section aria-labelledby="join-avatars-heading">
          <h3 id="join-avatars-heading" style={{ fontSize: 16, margin: "14px 0 8px" }}>
            Avatar
          </h3>
          {avatarsLib === null ? (
            <p style={{ margin: 0, opacity: 0.75 }}>Chargement des images…</p>
          ) : (
            <>
              <p style={{ margin: "0 0 10px", fontSize: 14, opacity: 0.85 }}>
                Choisissez une image affichée à côté de votre pseudo.
              </p>
              <div
                role="radiogroup"
                aria-label="Bibliothèque d’avatars"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))",
                  gap: 10,
                  maxHeight: 320,
                  overflowY: "auto",
                  padding: 4,
                }}
              >
                {avatarsLib.avatars.map((a) => (
                  <button
                    key={a.key}
                    type="button"
                    role="radio"
                    aria-checked={avatarKeyChosen === a.key}
                    aria-label={a.label}
                    className="bz-avatar-pick"
                    onClick={() => setAvatarKeyChosen(a.key)}
                  >
                    <AvatarFigure src={a.url} sizePx={56} />
                    <span>{a.label}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </section>
        <BuzzSoundPickerBlock
          sectionId="join-buzz-sound-heading"
          title="Son du buzzer"
          lead="Choisissez le son joué sur votre téléphone quand vous buzz (si l’animateur l’autorise)."
          soundsLib={soundsLib}
          value={buzzSoundKeyChosen}
          disabled={loading}
          onChange={(k) => {
            setBuzzSoundKeyChosen(k);
            writePreferredBuzzSoundKey(k);
          }}
        />
        {needsTeam ? (
          <label>
            Équipe (1–{snap.maxTeams})
            <input
              type="number"
              min={1}
              max={snap.maxTeams ?? 2}
              value={teamId}
              style={{ width: "100%", marginTop: 4 }}
              onChange={(e) => setTeamId(Number.parseInt(e.target.value, 10))}
              required
            />
          </label>
        ) : null}
        {err ? <p style={{ color: "crimson" }}>{err}</p> : null}
        <button
          type="submit"
          disabled={
            snap === null ||
            loading ||
            avatarKeyChosen === "" ||
            (soundsLib !== null && soundsLib.sounds.length > 0 && buzzSoundKeyChosen === "")
          }
        >
          Rejoindre le lobby / la partie
        </button>
      </form>
      {snap === null && code.trim().length >= 4 ? <p>Code introuvable…</p> : null}
      {snap ? <PlayersPreview snap={snap} /> : null}
    </Shell>
  );
}

function PlayersPreview(props: { snap: PartySnapshot }): JSX.Element {
  return (
    <section style={{ marginTop: 20 }}>
      <h2>Déjà inscrits</h2>
      <ul style={{ paddingLeft: 0, listStyle: "none" }}>
        {props.snap.players.map((p) => (
          <li
            key={p.id}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginBottom: 10,
              padding: "6px 0",
            }}
          >
            <AvatarFigure src={p.avatarUrl} sizePx={40} />
            <span className="bz-player-name-line">
              <ReadyListMark snap={props.snap} playerId={p.id} />
              <span>
                {p.displayName} · {p.score} pts · équipe {p.teamId === null ? "—" : p.teamId}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** * Quiz illustration; decorative only (meaning is conveyed by `prompt`). */
function QuizIllustration(props: { imageUrl: string; variant: "panel" | "broadcast" }): JSX.Element | null {
  const u = props.imageUrl.trim();
  if (u === "") return null;
  const wrapCls =
    props.variant === "broadcast" ? "bz-bc-quiz-img-wrap" : "bz-board-question-img-wrap";
  return (
    <div className={wrapCls}>
      <img
        className="bz-board-question-img"
        src={u}
        alt=""
        decoding="async"
        loading="lazy"
      />
    </div>
  );
}

interface TutorialSlide {
  title: string;
  description: string;
  icon?: string;
}

interface GameTutorial {
  gameKind: string;
  title: string;
  slides: TutorialSlide[];
}

/** * Game types that have a tutorial (every type has one, see tutorialSeen.test.ts). */
const TUTORIAL_KINDS: ReadonlySet<string> = new Set(Object.keys(GAME_KIND_META));

/** * Discreet « ? » that reopens the tutorial of the manche being played. */
function TutorialHelpButton(props: { onOpen: () => void; bottom?: number }): JSX.Element {
  return (
    <button
      type="button"
      className="bz-tutorial-help"
      aria-label="Revoir les règles de cette manche"
      title="Revoir les règles de cette manche"
      onClick={props.onOpen}
      style={{
        position: "fixed",
        right: 12,
        bottom: props.bottom ?? 12,
        width: 34,
        height: 34,
        minWidth: 34,
        padding: 0,
        borderRadius: "50%",
        fontSize: 18,
        fontWeight: 800,
        lineHeight: 1,
        opacity: 0.6,
        zIndex: 40,
      }}
    >
      ?
    </button>
  );
}

/**
 * * Tutorial overlay shown before the first round of a game type.
 */
// INCERTAIN: Design UI, 2026-10-22, fermeture par « Compris », croix d'au moins 44 px, Échap ou clic sur le fond, puis masqué pour cette partie, à confirmer par Minipen
function TutorialOverlay(props: {
  gameKind: string;
  canSkip: boolean;
  onClose: () => void;
  /** * User dismiss. Distinct from `onClose`, which also runs when the tutorial has no slides. */
  onDismiss?: () => void;
}): JSX.Element {
  const [tutorials, setTutorials] = useState<Record<string, GameTutorial>>({});
  const [currentSlide, setCurrentSlide] = useState(0);
  const [loading, setLoading] = useState(true);
  const dismiss = props.onDismiss ?? props.onClose;

  useEffect(() => {
    void fetchJson<{ tutorials?: Record<string, GameTutorial> }>("/api/tutorials")
      .then((data) => {
        // * A missing or malformed list must not take the whole screen down: no slides = closes.
        setTutorials(typeof data.tutorials === "object" && data.tutorials !== null ? data.tutorials : {});
        setLoading(false);
      })
      .catch(() => {
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    return (): void => {
      window.removeEventListener("keydown", onKey);
    };
  }, [dismiss]);

  const closeButton = (
    <button
      type="button"
      className="bz-tutorial-close"
      aria-label="Fermer"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={dismiss}
      style={{
        position: "absolute",
        top: 12,
        right: 12,
        width: 44,
        height: 44,
        minWidth: 44,
        minHeight: 44,
        padding: 0,
        fontSize: 28,
        lineHeight: 1,
        borderRadius: 8,
        cursor: "pointer",
      }}
    >
      ×
    </button>
  );
  const comprisButton = (
    <button
      type="button"
      className="bz-tutorial-done"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={dismiss}
      style={{
        padding: "16px 40px",
        fontSize: 22,
        minHeight: 56,
        minWidth: 220,
        backgroundColor: "#4CAF50",
        color: "white",
        border: "none",
        borderRadius: 8,
        cursor: "pointer",
        fontWeight: 800,
      }}
    >
      Compris
    </button>
  );

  if (loading) {
    return (
      <div
        className="bz-tutorial-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) dismiss();
        }}
        style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: "rgba(0, 0, 0, 0.95)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 24,
          zIndex: 10000,
          color: "white",
        }}
      >
        {closeButton}
        <p>Chargement du tutoriel…</p>
        {comprisButton}
      </div>
    );
  }

  const tutorial = tutorials[props.gameKind];
  if (!tutorial || tutorial.slides.length === 0) {
    props.onClose();
    return <></>;
  }

  const slide = tutorial.slides[currentSlide];
  if (!slide) {
    props.onClose();
    return <></>;
  }

  const isLastSlide = currentSlide === tutorial.slides.length - 1;

  return (
    <div
      className="bz-tutorial-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(0, 0, 0, 0.95)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 10000,
        color: "white",
        padding: 20,
      }}
    >
      {closeButton}
      <div
        onMouseDown={(event) => event.stopPropagation()}
        style={{
          maxWidth: 800,
          width: "100%",
          textAlign: "center",
        }}
      >
        <h1 style={{ fontSize: 48, marginBottom: 16, fontWeight: "bold" }}>{tutorial.title}</h1>
        <div
          style={{
            fontSize: 80,
            marginBottom: 24,
          }}
        >
          {slide.icon ?? "🎮"}
        </div>
        <h2 style={{ fontSize: 32, marginBottom: 16 }}>{slide.title}</h2>
        <p
          style={{
            fontSize: 20,
            lineHeight: 1.6,
            marginBottom: 40,
            whiteSpace: "pre-line",
          }}
        >
          {slide.description}
        </p>
        <div style={{ display: "flex", gap: 16, justifyContent: "center", alignItems: "center" }}>
          {props.canSkip ? (
            <button
              type="button"
              onClick={dismiss}
              style={{
                padding: "12px 24px",
                fontSize: 16,
                backgroundColor: "transparent",
                color: "white",
                border: "2px solid white",
                borderRadius: 8,
                cursor: "pointer",
              }}
            >
              Passer
            </button>
          ) : null}
          {!isLastSlide ? (
            <button
              type="button"
              onClick={() => setCurrentSlide((c) => c + 1)}
              style={{
                padding: "12px 24px",
                fontSize: 16,
                backgroundColor: "#2196F3",
                color: "white",
                border: "none",
                borderRadius: 8,
                cursor: "pointer",
                fontWeight: "bold",
              }}
            >
              Suivant
            </button>
          ) : null}
        </div>
        <div style={{ marginTop: 24, fontSize: 14, opacity: 0.7 }}>
          {currentSlide + 1} / {tutorial.slides.length}
        </div>
        <div style={{ marginTop: 28, display: "flex", justifyContent: "center" }}>{comprisButton}</div>
      </div>
    </div>
  );
}

/** * Displays quiz prompt or video from `gameBoard`; host may reveal the keyed correct choice on quiz. */
function GameBoardPanel(props: {
  board: PartyGameBoardSurface | null;
  partyState: string;
  revealCorrect: boolean;
  /** * Host prévisualisation blind : lectures locales toujours autorisées. */
  blindHostPresenter?: boolean;
  /** * Joueurs / diffusion : rejouer / play sur l’appareil seulement si l’animateur l’active. */
  allowBlindPlaybackOnClients?: boolean;
  /** * Animateur quiz : surbrillance des options choisies dans la file buzz (un « bad » domine sur une même ligne). */
  hostQuizBuzzHighlights?: Array<{ choiceIndex: number; tone: "good" | "bad" }>;
  /** * Admin miniature: no audio element, muted video, no embedded player that can make sound. */
  silentPreview?: boolean;
  /** * Joueur QCM : clic pour choisir avant buzz ; après buzz réponse figée jusqu'au clic animateur puis bon/mauvais visible. */
  quizPlayerPickUi?: {
    selectedIndex: number | null;
    locked?: { choiceIndex: number; verdict?: "good" | "bad" } | null;
    onPick: (choiceIndex: number) => void;
    canPick: boolean;
  };
  /** * « Le plus de mots » : who is looking and how to act (player / host / broadcast). */
  lexicon?: LexiconBoardContext;
}): JSX.Element | null {
  if (props.board !== null && props.board.kind === "lexicon_bac") {
    return (
      <LexiconBacBoard
        board={props.board}
        ctx={props.lexicon ?? { audience: "broadcast", partyId: "", players: [] }}
      />
    );
  }
  if (props.board !== null && props.board.kind === "lexicon_chain") {
    return (
      <LexiconChainBoard
        board={props.board}
        ctx={props.lexicon ?? { audience: "broadcast", partyId: "", players: [] }}
      />
    );
  }
  if (props.board !== null && props.board.kind === "lexicon_list") {
    return (
      <LexiconListBoard
        board={props.board}
        ctx={props.lexicon ?? { audience: "broadcast", partyId: "", players: [] }}
      />
    );
  }
  const {
    board,
    partyState,
    revealCorrect,
    blindHostPresenter,
    allowBlindPlaybackOnClients,
    hostQuizBuzzHighlights,
    quizPlayerPickUi,
    silentPreview,
  } = props;

  const silent = silentPreview === true;
  const blindClientsMayPlay =
    !silent && (blindHostPresenter === true || (allowBlindPlaybackOnClients ?? false) === true);

  if (board !== null && board.kind === "ready_hold") {
    return (
      <section className="bz-board bz-ready-hold">
        <p className="bz-ready-hold-kicker">
          Question {board.questionNumberHuman} / {board.questionCount} · en préparation
        </p>
        <p className="bz-ready-hold-phrase">{board.tagline}</p>
      </section>
    );
  }

  if (board !== null && board.kind === "video") {
    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-info"><span className="bz-dot" />vidéo</span>
          <span>
            {board.packTitle} · Manche {board.roundNumberHuman} — {board.roundTitle}
          </span>
        </div>
        <video
          key={board.replaySerial}
          controls={!silent}
          muted={silent}
          playsInline
          preload="metadata"
          className="bz-board-video"
          src={board.videoUrl}
        >
          Lecture vidéo non supportée par ce navigateur.
        </video>
      </section>
    );
  }

  if (board !== null && board.kind === "free_buzz") {
    const planned = board.plannedQuestionCount;
    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-info">
            <span className="bz-dot" />
            questions libres
          </span>
          <span>
            {board.packTitle} · Manche {board.roundNumberHuman} — {board.roundTitle}
          </span>
        </div>
        <h2 className="bz-board-prompt">Question {board.questionNumberHuman}</h2>
        {planned !== null ? (
          <p className="bz-muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
            Environ {planned} question{planned === 1 ? "" : "s"} prévue{planned === 1 ? "" : "s"} pour cette
            manche (indicatif — l&apos;animateur peut s&apos;arrêter avant ou prolonger).
          </p>
        ) : null}
        <p className="bz-free-buzz-lead">{board.prompt}</p>
      </section>
    );
  }

  if (board !== null && board.kind === "image_buzz") {
    const lead =
      typeof board.prompt === "string" && board.prompt.trim() !== ""
        ? board.prompt.trim()
        : "Buzzer puis donne ta réponse à voix haute — pas de choix à l'écran.";
    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-info">
            <span className="bz-dot" />
            image · réponse orale
          </span>
          <span>
            {board.packTitle} · Manche {board.roundNumberHuman} — {board.roundTitle} — visuel{" "}
            {board.slideIndexHuman}/{board.slideCount}
          </span>
        </div>
        <QuizIllustration imageUrl={board.imageUrl} variant="panel" />
        <p className="bz-free-buzz-lead">{lead}</p>
        <p className="bz-muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
          L&apos;animateur ouvre le buzzer : la file indique qui répond à l&apos;oral dans l&apos;ordre.
        </p>
      </section>
    );
  }

  if (board !== null && board.kind === "progressive_guess") {
    if (board.phase === "clue") {
      const lead =
        typeof board.playerPrompt === "string" && board.playerPrompt.trim() !== ""
          ? board.playerPrompt.trim()
          : "Un seul titre pour toute la série d’images — buzz puis réponds à voix haute.";
      return (
        <section className="bz-board">
          <div className="bz-board-meta">
            <span className="bz-pill bz-accent">
              +{board.awardPoints ?? 1} {(board.awardPoints ?? 1) === 1 ? "pt" : "pts"}
            </span>
            <span>
              {board.packTitle} · {board.roundTitle} — énigme {board.puzzleIndexHuman}/{board.puzzleCount} ·
              indice {board.clueIndexHuman}/{board.clueCount}
            </span>
          </div>
          {typeof board.imageUrl === "string" && board.imageUrl.trim() !== "" ? (
            <QuizIllustration imageUrl={board.imageUrl} variant="panel" />
          ) : null}
          <p className="bz-free-buzz-lead">{lead}</p>
          <p className="bz-muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
            Indice suivant plus facile&nbsp;: le bonus «&nbsp;bonne réponse&nbsp;» peut baisser.
          </p>
        </section>
      );
    }
    const img = typeof board.revealImageUrl === "string" ? board.revealImageUrl.trim() : "";
    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-good">
            <span className="bz-dot" />
            révélation
          </span>
          <span>
            {board.packTitle} · {board.roundTitle} — énigme {board.puzzleIndexHuman}/{board.puzzleCount}
          </span>
        </div>
        {img !== "" ? <QuizIllustration imageUrl={img} variant="panel" /> : null}
        <h2 className="bz-board-prompt" style={{ marginTop: 16 }}>
          {board.answer ?? "—"}
        </h2>
      </section>
    );
  }

  if (board !== null && board.kind === "audio_blind") {
    const showReveal =
      revealCorrect &&
      typeof board.revealTitle === "string" &&
      board.revealTitle.trim() !== "";
    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-accent">
            <span className="bz-dot" />
            blind test
          </span>
          <span>
            {board.packTitle} · {board.roundTitle} — extrait {board.trackIndexHuman}/{board.trackCount}
          </span>
        </div>
        {blindClientsMayPlay ? (
          <audio
            key={board.replaySerial}
            controls
            className="bz-board-audio"
            preload="metadata"
            src={board.audioUrl}
          >
            Lecture audio non supportée.
          </audio>
        ) : (
          <p className="bz-blind-remote-audio-hint">
            Défaut animateur&nbsp;: pas de flux audio sur cet appareil — l&apos;extrait passe par les enceintes ou
            l&apos;écran géant. Ton animateur peut activer lecture et rejouer ici depuis son tableau si besoin (jeu
            en solo / écouteurs).
          </p>
        )}
        {showReveal ? (
          <div className="bz-audio-host-reveal">
            <p style={{ margin: "0 0 6px", fontSize: 15 }}>
              <span className="bz-pill bz-good">
                <span className="bz-dot" />
                fiche animateur
              </span>
            </p>
            <p style={{ margin: 0, fontSize: 17 }}>
              <strong>Titre</strong> : {board.revealTitle}
            </p>
            {typeof board.revealArtist === "string" && board.revealArtist.trim() !== "" ? (
              <p style={{ margin: "8px 0 0", fontSize: 16 }}>
                <strong>Artiste / détail</strong> : {board.revealArtist}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="bz-board-embed-hint bz-muted">
            {blindClientsMayPlay
              ? "Écoute l&apos;extrait. Titre et artiste ne sont pas affichés ici pour les joueurs ni en projection."
              : "Titre et artiste ne sont montrés nulle part tant que tu ne les annonces pas — la fiche réservée animateur liste la bonne réponse."}
          </p>
        )}
      </section>
    );
  }

  if (board !== null && board.kind === "quiz") {
    const ci = board.correctChoiceIndex;
    const correctText =
      revealCorrect &&
      typeof ci === "number" &&
      ci >= 0 &&
      ci < board.choices.length
        ? board.choices[ci]
        : null;

    const hostToneByIndex = new Map<number, "good" | "bad">();
    for (const h of hostQuizBuzzHighlights ?? []) {
      hostToneByIndex.set(h.choiceIndex, h.tone);
    }
    const qp = quizPlayerPickUi;
    const voteTotal = (board.choiceCounts ?? []).reduce((sum, count) => sum + (count > 0 ? count : 0), 0);

    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-accent">
            +{board.points} {board.points === 1 ? "pt" : "pts"}
          </span>
          <span>
            {board.packTitle} · Manche {board.roundNumberHuman} — {board.roundTitle}
            {" · Question "}
            {board.questionIndexInRound + 1}
          </span>
        </div>
        {typeof board.imageUrl === "string" && board.imageUrl.trim() !== "" ? (
          <QuizIllustration imageUrl={board.imageUrl} variant="panel" />
        ) : null}
        <h2 className="bz-board-prompt">{board.prompt}</h2>
        <ol className={`bz-board-choices${qp !== undefined ? " bz-board-choices--pickable" : ""}`}>
          {board.choices.map((c, i) => {
            const isCorrectReveal =
              revealCorrect && typeof ci === "number" && ci === i;
            const buzzTone =
              revealCorrect === true ? hostToneByIndex.get(i) : undefined;

            let rowClass = `bz-choice ${isCorrectReveal ? "bz-choice--correct" : ""}`;
            if (revealCorrect && buzzTone === "good") rowClass += " bz-choice--host-pick-good";
            if (revealCorrect && buzzTone === "bad") rowClass += " bz-choice--host-pick-bad";

            const lockedRow = qp?.locked ?? null;
            if (qp !== undefined && lockedRow !== null && lockedRow.choiceIndex === i) {
              if (lockedRow.verdict === "good") rowClass += " bz-choice--player-pick-good";
              else if (lockedRow.verdict === "bad") rowClass += " bz-choice--player-pick-bad";
            }
            if (qp !== undefined && qp.selectedIndex === i) {
              rowClass += " bz-choice--selected";
            }

            const key = `${board.roundIndex}-${board.questionIndexInRound}-${i}`;

            if (qp !== undefined && qp.canPick) {
              return (
                <li key={key} className="bz-choice-slot">
                  <button
                    type="button"
                    className={rowClass}
                    onClick={() => qp.onPick(i)}
                  >
                    <span className="bz-choice-letter">{String.fromCharCode(65 + i)}</span>
                    <span className="bz-choice-text">{c}</span>
                    {isCorrectReveal ? <span className="bz-choice-check" aria-hidden="true">✓</span> : null}
                    {board.choiceCounts ? (
                      <span className="bz-choice-votes">{quizChoiceVoteLabel(board.choiceCounts[i] ?? 0, voteTotal)}</span>
                    ) : null}
                  </button>
                </li>
              );
            }

            return (
              <li key={key} className={rowClass}>
                <span className="bz-choice-letter">{String.fromCharCode(65 + i)}</span>
                <span className="bz-choice-text">{c}</span>
                {isCorrectReveal ? <span className="bz-choice-check" aria-hidden="true">✓</span> : null}
                {board.choiceCounts ? (
                  <span className="bz-choice-votes">{quizChoiceVoteLabel(board.choiceCounts[i] ?? 0, voteTotal)}</span>
                ) : null}
              </li>
            );
          })}
        </ol>
        {correctText !== null ? (
          <p className="bz-board-answer">
            Réponse attendue : <strong>{correctText}</strong>
          </p>
        ) : null}
      </section>
    );
  }

  if (board !== null && board.kind === "youtube") {
    if (silent) {
      return (
        <section className="bz-board">
          <div className="bz-board-meta">
            <span className="bz-pill bz-accent">YouTube</span>
            <span>{board.title}</span>
          </div>
          <p className="bz-muted">Aperçu muet — la vidéo n&apos;est pas lancée ici.</p>
        </section>
      );
    }
    return (
      <section className="bz-board">
        <div className="bz-board-meta">
          <span className="bz-pill bz-accent">
            <span className="bz-dot" />
            YouTube
          </span>
          <span>{board.title}</span>
        </div>
        <div className="bz-board-embed-wrap">
          <iframe
            key={board.replaySerial}
            title={board.title}
            src={board.embedUrl}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
        <p className="bz-board-embed-hint bz-muted">
          Une vidéo peut refuser totalement la lecture dans un cadre si l&apos;auteur l&apos;a interdit («
          Autoriser l&apos;intégration »), si elle est géo-bloquée, soumise à une limite d&apos;âge, ou privée /
          liste restreinte. Dans ce cas même un lien nocookie échoue — choisis une autre vidéo ou ouvre-la sur{" "}
          <code className="bz-code">youtube.com</code> dans un onglet séparé. Si l&apos;écran semble cassé alors
          que l&apos;intégration est autorisée : désactivez le bloqueur de pub pour ce site ( lecteur +{" "}
          <code className="bz-code">googlevideo</code>/<code className="bz-code">doubleclick.net</code> ), évitez
          la navigation privée stricte, ou désactivez un anti-tracking trop agressif.
        </p>
      </section>
    );
  }

  if (board !== null && board.kind === "iframe") {
    if (silent) {
      return (
        <section className="bz-board">
          <div className="bz-board-meta">
            <span className="bz-pill">Page</span>
            <span>{board.title}</span>
          </div>
          <p className="bz-muted">Aperçu muet — le contenu intégré n&apos;est pas chargé ici.</p>
        </section>
      );
    }
    return (
      <section className="bz-board bz-board--external-site">
        <div className="bz-board-meta">
          <span className="bz-pill bz-info">
            <span className="bz-dot" />
            page externe (hors cadre)
          </span>
          <span>{board.title}</span>
        </div>
        <p className="bz-board-external-lead">
          Ce type de page ne peut pas être affiché dans Buzzy : les sites sérieux envoient des en-têtes (
          <code className="bz-code">X-Frame-Options</code>, <code className="bz-code">Content-Security-Policy</code>
          ) qui interdisent l&apos;intégration pour des raisons de sécurité. Ouvre le lien depuis un navigateur
          pleine page (projecteur ou appareil des joueurs).
        </p>
        <div className="bz-board-external-actions">
          <a
            className="bz-primary-link"
            href={board.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Ouvrir « {board.title} » dans un nouvel onglet
          </a>
        </div>
        <p className="bz-muted" style={{ fontSize: "0.92rem", marginBottom: 0 }}>
          Ancienne manche « page dans un cadre » — supprime-la du scénario si tu préfères ne plus l&apos;utiliser.
          Pour une vidéo hébergée sur YouTube, ajoute une manche « Vidéo YouTube » à la place.
        </p>
      </section>
    );
  }

  if (partyState === "round_active" && board === null) {
    return (
      <section className="bz-board bz-board--empty">
        <h2>Zone de jeu</h2>
        <p>
          Rien à afficher pour l&apos;instant : la manche n&apos;a pas encore de surface jouable (quiz à lancer depuis
          l&apos;animateur ou média en chargement / indisponible).
        </p>
      </section>
    );
  }
  return null;
}

/** * No player JWT: load public snapshot to redirect to `/join?code=` only (compact invite links / QR). */
function RedirectJoinForReauth(props: { partyId: string }): JSX.Element {
  const nav = useNavigate();
  const pidCanon = canonicalPartyIdFromRoute(props.partyId);
  useEffect(() => {
    let cancelled = false;
    void fetchJson<PartySnapshot>(`/api/parties/${encodeURIComponent(pidCanon)}`)
      .then((s) => {
        if (!cancelled)
          nav(`/join?code=${encodeURIComponent(s.joinCode)}`, { replace: true });
      })
      .catch(() => {
        if (!cancelled) nav("/join", { replace: true });
      });
    return (): void => {
      cancelled = true;
    };
  }, [pidCanon, nav]);
  return (
    <Shell title="Redirection…">
      <p>Ouverture de la page rejoindre…</p>
    </Shell>
  );
}

function Create(): JSX.Element {
  const nav = useNavigate();
  const [playersUnlimited, setPlayersUnlimited] = useState(true);
  const [teamsUnlimited, setTeamsUnlimited] = useState(false);
  const [maxPlayers, setMaxPlayers] = useState(12);
  const [maxTeams, setMaxTeams] = useState(3);
  const [closedAfterStart, setClosedAfterStart] = useState(false);
  const [allowRename, setAllowRename] = useState(true);
  const [allowTeamChange, setAllowTeamChange] = useState(true);
  // INCERTAIN: Jarvis, 2026-12-31, reprise de partie joueur cochée par défaut à la création, à confirmer par Minipen
  const [allowPlayerResume, setAllowPlayerResume] = useState(true);
  const [enableTutorials, setEnableTutorials] = useState(true);
  const [nextQuestionCountdownSec, setNextQuestionCountdownSec] = useState(5);
  const [err, setErr] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setErr(null);
    try {
      const body = {
        playersUnlimited,
        teamsUnlimited,
        maxPlayers: playersUnlimited ? undefined : maxPlayers,
        maxTeams: teamsUnlimited ? undefined : maxTeams,
        closedAfterStart,
        allowRename,
        allowTeamChange,
        allowPlayerResume,
        enableTutorials,
        nextQuestionCountdownSec,
        enableTestPacks: readSecretFlag(SECRET_TEST_PACKS_KEY),
        enableFamilyAvatars: readSecretFlag(SECRET_FAMILY_AVATARS_KEY),
      };
      const res = await fetchJson<{
        adminToken: string;
        partyId: string;
      }>(`/api/parties`, { method: "POST", body: JSON.stringify(body) });
      rememberSharedHostToken(res.partyId, res.adminToken);
      rememberAdminParty(res.partyId);
      nav(`/party/${res.partyId}/admin#token=${encodeURIComponent(res.adminToken)}`);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Erreur");
    }
  }

  return (
    <Shell title="Nouvelle partie">
      <form onSubmit={(e) => void onSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label>
          <input type="checkbox" checked={playersUnlimited} onChange={(e) => setPlayersUnlimited(e.target.checked)} />{" "}
          Joueurs illimités
        </label>
        {!playersUnlimited ? (
          <label>
            Plafond joueurs
            <input
              type="number"
              min={2}
              max={500}
              value={maxPlayers}
              onChange={(e) => setMaxPlayers(Number.parseInt(e.target.value, 10))}
            />
          </label>
        ) : null}

        <label>
          <input type="checkbox" checked={teamsUnlimited} onChange={(e) => setTeamsUnlimited(e.target.checked)} />{" "}
          Pas d’équipes (solo)
        </label>
        {!teamsUnlimited ? (
          <label>
            Nombre d’équipes (≥2)
            <input
              type="number"
              min={2}
              max={40}
              value={maxTeams}
              onChange={(e) => setMaxTeams(Number.parseInt(e.target.value, 10))}
            />
          </label>
        ) : null}

        <label>
          <input type="checkbox" checked={closedAfterStart} onChange={(e) => setClosedAfterStart(e.target.checked)} />{" "}
          Partie fermée après le premier lancement
        </label>
        <label>
          <input type="checkbox" checked={allowRename} onChange={(e) => setAllowRename(e.target.checked)} /> Authoriser le
          changement de pseudo (lobby)
        </label>
        <label>
          <input
            type="checkbox"
            checked={allowTeamChange}
            onChange={(e) => setAllowTeamChange(e.target.checked)}
          />{" "}
          Authoriser le changement d’équipe (lobby)
        </label>
        <label>
          <input
            type="checkbox"
            checked={allowPlayerResume}
            onChange={(e) => setAllowPlayerResume(e.target.checked)}
          />{" "}
          Reprise de partie : un joueur qui quitte la page puis revient (onglet fermé, QR code
          rescanné) est reconnu sur son appareil et peut reprendre avec son pseudo
        </label>
        <label>
          <input
            type="checkbox"
            checked={enableTutorials}
            onChange={(e) => setEnableTutorials(e.target.checked)}
          />{" "}
          Tutos : règles du jeu en une ou deux pages au début de chaque nouveau type de manche
          (diffusion et joueurs, une seule fois par joueur ; bouton « ? » pour les revoir)
        </label>
        <label>
          Délai avant la question suivante (0–30 secondes, 0 = aucun)
          <input
            type="number"
            min={0}
            max={30}
            value={nextQuestionCountdownSec}
            onChange={(e) => {
              const val = Number.parseInt(e.target.value, 10);
              if (val >= 0 && val <= 30) setNextQuestionCountdownSec(val);
            }}
          />
        </label>
        {err ? <p style={{ color: "crimson" }}>{err}</p> : null}
        <button type="submit">Créer et ouvrir l’administration</button>
      </form>
    </Shell>
  );
}

function Play(): JSX.Element {
  const { partyId } = useParams<{ partyId: string }>();
  const pid = canonicalPartyIdFromRoute(partyId);
  const nav = useNavigate();
  const [jwt, setJwt] = useState<string | null>(() => peekPlayerJwt(pid));

  useEffect(() => {
    setJwt(peekPlayerJwt(pid));
  }, [pid]);

  const [snap, setSnap] = useState<PartySnapshot | null>(null);
  const [chat, setChat] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [quizSelected, setQuizSelected] = useState<number | null>(null);
  const [quizBuzzLocked, setQuizBuzzLocked] = useState<{
    choiceIndex: number;
    verdict?: "good" | "bad";
  } | null>(null);
  const [quizChoiceHint, setQuizChoiceHint] = useState<string | null>(null);
  const [lobbySoundsLib, setLobbySoundsLib] = useState<{
    defaultBuzzerKey: string;
    sounds: CatalogSoundEntry[];
  } | null>(null);
  const [lobbyBuzzSaving, setLobbyBuzzSaving] = useState(false);
  const [quizAutoToast, setQuizAutoToast] = useState<"good" | "bad" | null>(null);
  const [tutorialGameKind, setTutorialGameKind] = useState<string | null>(null);
  const [tutorialCanSkip, setTutorialCanSkip] = useState(false);
  const [readyLoading, setReadyLoading] = useState(false);
  // * « Le plus de mots » : the timer starting closes the tutorial, not to eat the player's time.
  const lexiconBoard =
    snap?.gameBoard?.kind === "lexicon_list" ||
    snap?.gameBoard?.kind === "lexicon_chain" ||
    snap?.gameBoard?.kind === "lexicon_bac"
      ? snap.gameBoard
      : null;
  const lexiconBoardKind = lexiconBoard?.kind ?? null;
  const lexiconPhase = lexiconBoard?.phase ?? null;
  useEffect(() => {
    if (lexiconPhase !== "playing" || lexiconBoardKind === null || tutorialGameKind !== lexiconBoardKind) return;
    markTutorialSeen(persistentBucket(), "player", pid, lexiconBoardKind);
    setTutorialGameKind(null);
  }, [lexiconPhase, lexiconBoardKind, tutorialGameKind, pid]);
  const snapTutorialEnabled = snap?.tutorialsEnabled;
  const snapActiveGameKind = snap?.activeGameKind ?? null;
  /**
   * * Start of a manche (or a late join during one): open its tutorial once per type and party
   *   on this device. Closing it marks it seen; the « ? » button reopens it.
   */
  useEffect(() => {
    if (tutorialGameKind !== null) return;
    const seen = readSeenTutorials(persistentBucket(), "player", pid);
    if (
      shouldAutoOpenTutorial({
        tutorialsEnabled: snapTutorialEnabled,
        activeGameKind: snapActiveGameKind,
        seen,
        available: TUTORIAL_KINDS,
      })
    ) {
      setTutorialGameKind(snapActiveGameKind);
      setTutorialCanSkip(true);
    }
  }, [pid, snapTutorialEnabled, snapActiveGameKind, tutorialGameKind]);
  const [clockSync, setClockSync] = useState<ClientClockSync | null>(null);
  const [buzzPending, setBuzzPending] = useState(false);
  const buzzLock = useRef(false);
  const periodicSyncInterval = useRef<number | null>(null);
  const pauseStartedAt =
    typeof snap?.nextQuestionCountdownStartedAt === "number" ? snap.nextQuestionCountdownStartedAt : null;
  const preBuzzClock =
    typeof snap?.countdownStartedAt === "number" ? snap.countdownStartedAt : null;
  const gapSec = appliedNextQuestionSec(snap);
  const buzzerSec = appliedBuzzerCountdownSec(snap);
  const livePausedAt = typeof snap?.liveRoundPausedAt === "number" ? snap.liveRoundPausedAt : null;
  const countdownNow = useServerCountdownNow(pauseStartedAt ?? preBuzzClock, livePausedAt);
  const pointDismissKey =
    snap?.pointAward != null && pauseStartedAt !== null
      ? `${snap.pointAward.playerId}:${pauseStartedAt}`
      : null;
  const [dismissedPointKey, setDismissedPointKey] = useState<string | null>(null);

  useEffect(() => {
    void fetchJson<{ defaultBuzzerKey: string; sounds: CatalogSoundEntry[] }>(`/api/sounds`).then(
      setLobbySoundsLib,
    );
  }, []);

  useEffect(() => {
    if (!pid || jwt === null || jwt === "") return undefined;

    fetchJson<PartySnapshot>(`/api/parties/${encodeURIComponent(pid)}`)
      .then((s1) => setSnap(s1))
      .catch(() => setSnap(null));

    const s: Socket = io({
      path: SOCKET_PATH,
      transports: ["websocket", "polling"],
      auth: { partyId: pid, bearer: jwt, role: "player" },
    });

    const onSnap = (p: PartySnapshot) => setSnap((prev) => newestSnapshot(prev, p));
    refreshSnapshotOnConnect(s, pid, undefined, onSnap);
    const onTerminated = (): void => {
      purgePlayerSessionForPartyRouteId(pid);
      s.disconnect();
      nav("/", { replace: true });
    };
    const onBuzzVerdict = (payload: {
      playerId?: string;
      verdict?: unknown;
    }): void => {
      const sub = parseJwtPlayerSub(jwt);
      if (
        typeof sub !== "string" ||
        typeof payload.playerId !== "string" ||
        payload.playerId !== sub
      ) {
        return;
      }
      if (payload.verdict !== "good" && payload.verdict !== "bad") return;
      setQuizBuzzLocked((prev) =>
        prev === null ? prev : { ...prev, verdict: payload.verdict as "good" | "bad" },
      );
    };
    const onKicked = (payload: { playerId?: string }): void => {
      const sub = parseJwtPlayerSub(jwt);
      if (
        typeof sub !== "string" ||
        typeof payload.playerId !== "string" ||
        payload.playerId !== sub
      ) {
        return;
      }
      purgePlayerSessionForPartyRouteId(pid);
      s.disconnect();
      nav("/", { replace: true });
    };
    const onQuizAutoToast = (payload: { playerId?: string; correct?: unknown }): void => {
      const sub = parseJwtPlayerSub(jwt);
      if (
        typeof sub !== "string" ||
        typeof payload.playerId !== "string" ||
        payload.playerId !== sub
      ) {
        return;
      }
      if (payload.correct !== true && payload.correct !== false) return;
      setQuizAutoToast(payload.correct ? "good" : "bad");
    };
    const onTutorial = (payload: { gameKind?: string; canSkip?: boolean }): void => {
      if (typeof payload.gameKind !== "string") return;
      // * Already seen in this party on this device: the « ? » button still reopens it.
      if (readSeenTutorials(persistentBucket(), "player", pid).has(payload.gameKind)) return;
      setTutorialGameKind(payload.gameKind);
      setTutorialCanSkip(payload.canSkip === true);
    };
    s.on("party:patch", onSnap);
    s.on("party:terminated", onTerminated);
    s.on("party:buzz_verdict", onBuzzVerdict);
    s.on("party:kicked", onKicked);
    s.on("party:quiz_auto_toast", onQuizAutoToast);
    s.on("party:tutorial", onTutorial);

    return (): void => {
      s.off("party:patch", onSnap);
      s.off("party:terminated", onTerminated);
      s.off("party:buzz_verdict", onBuzzVerdict);
      s.off("party:kicked", onKicked);
      s.off("party:quiz_auto_toast", onQuizAutoToast);
      s.off("party:tutorial", onTutorial);
      s.disconnect();
    };
  }, [pid, jwt, nav]);

  useEffect(() => {
    if (!pid || jwt === null || jwt === "" || snap === null) return;
    rememberPlayerParty(pid, snap.joinCode);
  }, [pid, jwt, snap]);

  useEffect(() => {
    if (!pid || jwt === null || jwt === "") return undefined;
    
    void performClockSyncBurst(pid, jwt).then((sync) => {
      setClockSync(sync);
    });

    if (periodicSyncInterval.current !== null) {
      window.clearInterval(periodicSyncInterval.current);
    }
    
    periodicSyncInterval.current = window.setInterval(() => {
      void performClockSyncBurst(pid, jwt).then((sync) => {
        setClockSync(sync);
      });
    }, 30_000);

    return () => {
      if (periodicSyncInterval.current !== null) {
        window.clearInterval(periodicSyncInterval.current);
        periodicSyncInterval.current = null;
      }
    };
  }, [pid, jwt]);

  useEffect(() => {
    if (!pid || jwt === null || jwt === "" || snap?.state !== "round_active") return;
    if (snap.activeMancheId === null) return;
    
    void performClockSyncBurst(pid, jwt).then((sync) => {
      setClockSync(sync);
    });
  }, [pid, jwt, snap?.activeMancheId, snap?.state]);

  const quizSurfaceKey =
    snap?.gameBoard?.kind === "quiz"
      ? `${snap.gameBoard.roundIndex}-${snap.gameBoard.questionIndexInRound}`
      : "";

  useEffect(() => {
    setQuizSelected(null);
    setQuizBuzzLocked(null);
    setQuizChoiceHint(null);
  }, [quizSurfaceKey]);

  useEffect(() => {
    if (quizChoiceHint === null) return undefined;
    // INCERTAIN: FB Coding Agent, 24/12/2026, message « Choisis d'abord une réponse ! » affiché 3 s, à confirmer par Minipen
    const tid = window.setTimeout(() => setQuizChoiceHint(null), 3000);
    return (): void => window.clearTimeout(tid);
  }, [quizChoiceHint]);

  useEffect(() => {
    if (quizAutoToast === null) return undefined;
    const tid = window.setTimeout(() => setQuizAutoToast(null), 3200);
    return (): void => window.clearTimeout(tid);
  }, [quizAutoToast]);

  async function buzz(): Promise<void> {
    if (!pid || jwt === null || jwt === "") return;
    if (buzzLock.current || !canBuzz || buzzPending) return;
    const quizMode = snap?.quizAnswerMode ?? null;
    const selfId = parseJwtPlayerSub(jwt);
    const hasHand = typeof selfId === "string" && snap?.quizHandPlayerId === selfId;
    if (quizMode === "speed" && hasHand) {
      if (typeof quizSelected !== "number") {
        setQuizChoiceHint("Choisis d'abord une réponse !");
        return;
      }
      buzzLock.current = true;
      setErr(null);
      setBuzzPending(true);
      try {
        const res = await fetchJson<{ snapshot: PartySnapshot }>(`/api/parties/${pid}/me/quiz-answer`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${jwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ choiceIndex: quizSelected }),
        });
        setSnap(res.snapshot);
        setQuizBuzzLocked({ choiceIndex: quizSelected });
      } catch (e3) {
        setErr(e3 instanceof Error ? e3.message : "Réponse refusée");
      } finally {
        buzzLock.current = false;
        setBuzzPending(false);
      }
      return;
    }
    buzzLock.current = true;
    if (
      snap?.gameBoard?.kind === "quiz" &&
      quizMode !== "speed" &&
      typeof quizSelected !== "number"
    ) {
      if (quizMode === "everyone") {
        setQuizChoiceHint("Choisis d'abord une réponse !");
      } else {
        setErr("Choisis une réponse avant de buzzer.");
      }
      buzzLock.current = false;
      return;
    }
    setErr(null);
    setBuzzPending(true);

    if (snap?.soundBuzzerPublic.playOnPlayerDevice === true && rowMe?.buzzSoundKey) {
      const buzzUrl = `/games/sounds/${rowMe.buzzSoundKey}.mp3`;
      playSfxUrl(buzzUrl);
    }

    const clientMonotonicMs = performance.now();
    const clientTimestamp = convertToServerTime(clientMonotonicMs, clockSync);

    try {
      const body: { quizChoiceIndex?: number; clientTimestamp: number } = {
        clientTimestamp,
      };
      if (
        snap?.gameBoard?.kind === "quiz" &&
        quizMode !== "speed" &&
        typeof quizSelected === "number"
      ) {
        body.quizChoiceIndex = quizSelected;
      }

      const res = await fetchJson<{
        snapshot: PartySnapshot;
        buzzToneUrl?: string;
        quizPickFeedback?: { choiceIndex: number };
      }>(`/api/parties/${pid}/me/buzz`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      setSnap(res.snapshot);
      if (typeof res.quizPickFeedback?.choiceIndex === "number") {
        setQuizBuzzLocked({
          choiceIndex: res.quizPickFeedback.choiceIndex,
        });
      }
    } catch (e3) {
      const message = e3 instanceof Error ? e3.message : "Buzz refusé";
      if (quizMode === "everyone" && message.includes("QUIZ_CHOICE_REQUIRED")) {
        setQuizChoiceHint("Choisis d'abord une réponse !");
      } else {
        setErr(message);
      }
    } finally {
      buzzLock.current = false;
      setBuzzPending(false);
    }
  }

  async function sendChat(textOverride?: string): Promise<void> {
    if (!pid || jwt === null || jwt === "") return;
    const payload = (typeof textOverride === "string" ? textOverride : chat).trim();
    if (payload === "") return;
    setErr(null);
    try {
      const snapRes = await fetchJson<PartySnapshot>(`/api/parties/${pid}/me/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}` },
        body: JSON.stringify({ text: payload }),
      });
      setChat("");
      setSnap(snapRes);
    } catch (e3) {
      setErr(e3 instanceof Error ? e3.message : "Chat refusé");
    }
  }

  const phoneStage =
    snap !== null &&
    snap.state === "round_active" &&
    (snap.gameBoard == null || snap.gameBoard.kind === "quiz" || snap.gameBoard.kind === "ready_hold");
  useFrozenSvh(phoneStage);

  if (!pid) return <Navigate to="/join" replace />;

  if (jwt === null || jwt === "") return <RedirectJoinForReauth partyId={pid} />;

  /** * Spinner before first REST response. */
  if (snap === null) return <Shell title="Chargement…">Connexion lobby…</Shell>;

  const myId = parseJwtPlayerSub(jwt);
  const rowMe = snap.players.find((p) => p.id === myId);
  const canChatRoom = snap.state === "lobby" || snap.state === "between_rounds";
  const countdownLeft = buzzerCountdownRemainingSec(snap, countdownNow);
  const canBuzz = snap.state === "round_active" && (snap.buzzWindowOpen || countdownLeft === 0);
  const quizModeNow = snap.quizAnswerMode ?? null;
  const lockedOut =
    typeof myId === "string" && (snap.quizLockedOutPlayerIds ?? []).includes(myId);
  const validatedEveryone =
    typeof myId === "string" && (snap.quizValidatedPlayerIds ?? []).includes(myId);
  const hasQuizHand = typeof myId === "string" && snap.quizHandPlayerId === myId;
  const queuedBuzz =
    typeof myId === "string" &&
    (snap.buzzOrder.some((bid) => bid === myId) ||
      (snap.pendingBuzzPlayerIds ?? []).includes(myId));
  const speedWaitingForHand = quizModeNow === "speed" && queuedBuzz && !hasQuizHand && !lockedOut;
  const showBuzzButton =
    canBuzz &&
    !lockedOut &&
    !validatedEveryone &&
    (quizModeNow === "speed" ? !queuedBuzz || hasQuizHand : !queuedBuzz);
  const canPickQuizChoice =
    canBuzz &&
    !lockedOut &&
    !validatedEveryone &&
    (quizModeNow === "speed"
      ? hasQuizHand
      : quizModeNow === "everyone"
        ? true
        : !queuedBuzz);

  async function markReady(ready: boolean): Promise<void> {
    if (!pid || jwt === null || jwt === "") return;
    setErr(null);
    setReadyLoading(true);
    try {
      const updated = await fetchJson<PartySnapshot>(
        `/api/parties/${encodeURIComponent(pid)}/me/ready`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}` },
          body: JSON.stringify({ ready }),
        },
      );
      setSnap(updated);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setReadyLoading(false);
    }
  }

  async function updateMyBuzzSound(next: string): Promise<void> {
    if (!pid || jwt === null || jwt === "") return;
    const me = snap.players.find((p) => p.id === myId);
    if (me === undefined || me.buzzSoundKey === next) return;
    setErr(null);
    setLobbyBuzzSaving(true);
    try {
      const s = await fetchJson<PartySnapshot>(`/api/parties/${encodeURIComponent(pid)}/me`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ buzzSoundKey: next }),
      });
      setSnap(s);
      writePreferredBuzzSoundKey(next);
    } catch (e4) {
      setErr(e4 instanceof Error ? e4.message : "Mise à jour refusée");
    }
    setLobbyBuzzSaving(false);
  }

  const award = snap.pointAward;
  const showPointDisc =
    award != null &&
    pauseStartedAt !== null &&
    isPointModalVisible({
      dismissed: dismissedPointKey === pointDismissKey && pointDismissKey !== null,
      startedAt: pauseStartedAt,
      durationSec: gapSec,
      closeAfterMs: POINT_MODAL_CLOSE_MS,
      nowMs: countdownNow,
    });
  const readyNow = (snap.readyPlayers ?? []).includes(myId ?? "");
  const buzzerControl = (
    <>
      {showPointDisc && award != null ? (
        <button
          type="button"
          className="bz-buzz-btn bz-buzz-award"
          onClick={() => {
            if (pointDismissKey !== null) setDismissedPointKey(pointDismissKey);
          }}
        >
          {/* INCERTAIN: Design UI, 2026-10-21, « Vous ! » sur le disque du gagnant, à confirmer par Minipen */}
          <span className="bz-buzz-award-kicker">{award.playerId === myId ? "Vous !" : award.playerName}</span>
          <span className="bz-buzz-award-points">{pointAwardLabel(award.points, award.teamName)}</span>
          <span className="bz-buzz-award-count">
            Prochaine question dans : {nextQuestionCountdownRemainingSec(pauseStartedAt, gapSec, countdownNow) ?? 0}
          </span>
        </button>
      ) : readyPhaseOnScreen(snap) ? (
        <div className="bz-ready-stack">
          <button
            type="button"
            className={readyNow ? "bz-buzz-btn bz-buzz-ready is-ready" : "bz-buzz-btn bz-buzz-ready"}
            disabled={readyLoading}
            aria-pressed={readyNow}
            onClick={() => void markReady(!readyNow)}
          >
            {readyNow ? "Prêt !" : "Prêt ?"}
          </button>
          <p className="bz-buzz-caption">
            {readyNow ? "Touchez à nouveau pour annuler" : "Touchez quand vous êtes prêt"}
          </p>
          <p className="bz-ready-count">
            {readyStatusLabel((snap.readyPlayers ?? []).length, snap.players.length, "player")}
          </p>
        </div>
      ) : countdownLeft !== null && countdownLeft > 0 ? (
        <BuzzCountdownButton startedAt={snap.countdownStartedAt} durationSec={buzzerSec} nowMs={countdownNow} />
      ) : showBuzzButton ? (
        <button
          type="button"
          onClick={() => void buzz()}
          disabled={
            buzzPending ||
            (snap.gameBoard?.kind === "quiz" &&
              quizModeNow !== "speed" &&
              quizModeNow !== "everyone" &&
              quizSelected === null)
          }
          className="bz-buzz-btn bz-buzz-armed"
          aria-label={quizModeNow === "everyone" || (quizModeNow === "speed" && hasQuizHand) ? "Valider" : "Buzz"}
        >
          {quizModeNow === "everyone" || (quizModeNow === "speed" && hasQuizHand) ? "Valider" : "BUZZ !"}
        </button>
      ) : queuedBuzz || buzzPending || speedWaitingForHand || lockedOut || validatedEveryone ? (
        <>
          <button type="button" className="bz-buzz-btn bz-buzz-sent" disabled>
            Buzz envoyé
          </button>
          <p className="bz-buzz-caption">En attente de l'animateur</p>
        </>
      ) : (
        <>
          <button type="button" className="bz-buzz-btn bz-buzz-sent" disabled>
            Buzz
          </button>
          <p className="bz-buzz-caption">
            {snap.state === "lobby"
              ? "En attente du démarrage de la manche par l'animateur."
              : snap.state === "between_rounds"
                ? "Pause entre les manches."
                : snap.state === "ended"
                  ? "Partie terminée."
                  : "L'animateur n'a pas encore ouvert le buzzer."}
          </p>
        </>
      )}
    </>
  );

  /**
   * * Tutorial overlay and its « ? » button. Rendered by every player layout: during a manche the
   *   phone stage replaces the lobby page, and the tutorial used to exist only in the lobby page.
   */
  const tutorialLayer = (
    <>
      {tutorialGameKind !== null ? (
        <TutorialOverlay
          gameKind={tutorialGameKind}
          canSkip={tutorialCanSkip}
          onClose={() => {
            markTutorialSeen(persistentBucket(), "player", pid, tutorialGameKind);
            setTutorialGameKind(null);
          }}
        />
      ) : null}
      {typeof snap.activeGameKind === "string" && tutorialGameKind === null ? (
        <TutorialHelpButton
          bottom={phoneStage ? 12 : 76}
          onOpen={() => {
            setTutorialGameKind(snap.activeGameKind ?? null);
            setTutorialCanSkip(true);
          }}
        />
      ) : null}
    </>
  );

  if (phoneStage && snap.manchePodium != null) {
    return (
      <div className="bz-app bz-play-screen">
        <header className="bz-play-header">
          <span className="bz-logo">buzzy</span>
          {snap.playerShowScores === false ? null : <span>Mon score : {rowMe?.score ?? 0}</span>}
        </header>
        {livePausedAt !== null ? <p className="bz-live-pause">Pause</p> : null}
        <ManchePodiumView podium={snap.manchePodium} surface="phone" playerId={myId} />
        {tutorialLayer}
      </div>
    );
  }

  if (phoneStage) {
    const board = snap.gameBoard;
    const quiz = board !== null && board.kind === "quiz" ? board : null;
    const ready = board !== null && board.kind === "ready_hold" ? board : null;
    const resultOn = quiz !== null && quiz.choiceCounts != null;
    const intermission = snap.quizIntermission ?? null;
    return (
      <>
      <PlayFrame
        mode="live"
        kicker={
          ready !== null
            ? `Question ${ready.questionNumberHuman} / ${ready.questionCount} · en préparation`
            : quiz !== null
              ? `Question ${quiz.questionIndexInRound + 1}`
              : "Question"
        }
        prompt={quiz?.prompt ?? ""}
        choices={quiz?.choices ?? []}
        tagline={ready?.tagline ?? null}
        showResult={resultOn}
        correctIndex={resultOn ? (quiz?.correctChoiceIndex ?? null) : null}
        selectedIndex={quizSelected}
        counts={resultOn ? (quiz?.choiceCounts ?? null) : null}
        interactive={canPickQuizChoice && quiz !== null}
        onPick={(index) => setQuizSelected(index)}
        results={intermission != null ? <QuizIntermissionPanel intermission={intermission} /> : undefined}
        hint={
          quizChoiceHint !== null ? <p className="bz-quiz-choice-hint">{quizChoiceHint}</p> : undefined
        }
        header={
          <>
            <span className="bz-logo">buzzy</span>
            {snap.playerShowScores === false ? null : <span>Mon score : {rowMe?.score ?? 0}</span>}
            {livePausedAt !== null ? <span className="bz-live-pause">Pause</span> : null}
          </>
        }
        buzzer={buzzerControl}
        roster={
          ready !== null && readyPhaseOnScreen(snap) ? (
            <ul className="bz-ready-roster" aria-label="Joueurs">
              {snap.players.map((player) => (
                <li key={player.id}>
                  <span className="bz-player-name-line">
                    <ReadyListMark snap={snap} playerId={player.id} />
                    <span>{player.displayName}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : undefined
        }
      />
      {tutorialLayer}
      </>
    );
  }

  return (
    <Shell title={`Partie · ${snap.joinCode}`}>
      <section className="bz-identity-strip">
        {rowMe !== undefined ? (
          <span className="bz-avatar-slot" title={rowMe.avatarUrl}>
            <AvatarFigure src={rowMe.avatarUrl} sizePx={44} />
          </span>
        ) : (
          <span className="bz-avatar">?</span>
        )}
        <div className="bz-identity-info">
          <div className="bz-identity-name">{rowMe?.displayName ?? "—"}</div>
          <div className="bz-identity-meta">
            {snap.maxTeams != null && snap.maxTeams >= 2 ? (
              <span>
                Équipe&nbsp;
                <strong>
                  {rowMe?.teamId === null || rowMe?.teamId === undefined
                    ? "—"
                    : rowMe.teamId}
                </strong>
              </span>
            ) : null}
            <span
              className={`bz-pill ${
                snap.state === "round_active" ? "bz-live" : ""
              }`}
            >
              {snap.state === "round_active" ? (
                <span className="bz-dot" />
              ) : null}
              {snap.state}
            </span>
          </div>
        </div>
      </section>

      {err ? <p style={{ color: "crimson" }}>{err}</p> : null}
      {quizChoiceHint !== null ? <p className="bz-quiz-choice-hint">{quizChoiceHint}</p> : null}
      {livePausedAt !== null ? <p className="bz-live-pause">Pause</p> : null}

      {snap.quizIntermission != null ? <QuizIntermissionPanel intermission={snap.quizIntermission} /> : null}

      <QuestionCountdownFrame
        startedAt={gapSec > 0 ? pauseStartedAt : null}
        durationSec={gapSec}
        nowMs={countdownNow}
        variant="player"
      >
        <GameBoardPanel
          board={snap.gameBoard ?? null}
          partyState={snap.state}
          revealCorrect={false}
          lexicon={{
            audience: "player",
            partyId: pid,
            players: snap.players,
            snapshotUpdatedAt: snap.updatedAt,
            playerJwt: jwt,
            playerId: parseJwtPlayerSub(jwt),
          }}
          allowBlindPlaybackOnClients={snap.allowPlayerAudioControl === true}
          quizPlayerPickUi={
            snap.state === "round_active" && snap.gameBoard?.kind === "quiz"
              ? {
                  selectedIndex: quizSelected,
                  locked: quizBuzzLocked,
                  onPick: (ix) => {
                    setQuizSelected(ix);
                  },
                  canPick: canPickQuizChoice,
                }
              : undefined
          }
        />
      </QuestionCountdownFrame>

      {snap.gameBoard?.kind === "lexicon_list" ||
      snap.gameBoard?.kind === "lexicon_chain" ||
      snap.gameBoard?.kind === "lexicon_bac" ? null : (
        <section className="bz-buzz-hero">{buzzerControl}</section>
      )}

      {snap.buzzOrder.length > 0 ? (
        <section className="bz-queue">
          <h2>File de buzz</h2>
          <ol>
            {snap.buzzOrder.map((idBuzz, idx) => {
              const pl = snap.players.find((x) => x.id === idBuzz);
              const isMe = idBuzz === myId;
              return (
                <li
                  key={`${idBuzz}-${idx}`}
                  className={`bz-queue-row ${isMe ? "bz-queue-me" : ""}`}
                >
                  <span className="bz-queue-rank">{idx + 1}</span>
                  <span className="bz-queue-name">
                    {pl?.displayName ?? idBuzz}
                    {isMe ? " · toi" : ""}
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      ) : null}

      {canChatRoom ? (
        <section className="bz-chat">
          <h2>Chat</h2>
          <div className="bz-chat-input">
            <textarea
              value={chat}
              rows={2}
              placeholder="Message…"
              onChange={(e) => setChat(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey) return;
                e.preventDefault();
                void sendChat(e.currentTarget.value);
              }}
            />
            <button type="button" onClick={() => void sendChat()}>
              Envoyer
            </button>
          </div>
          <ul className="bz-chat-list">
            {snap.chatTail.slice(-15).map((m) => (
              <li key={m.id} className="bz-chat-row">
                <strong>{m.displayName}</strong>
                <span>{m.text}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="bz-muted">
          Chat disponible en lobby ou entre deux manches.
        </p>
      )}

      <p className="bz-leave">
        <button
          type="button"
          onClick={() =>
            nav(`/join?code=${encodeURIComponent(snap.joinCode)}`)
          }
        >
          Quitter pour changer pseudo / équipe
        </button>
      </p>
      {quizAutoToast !== null ? (
        <div
          className={
            quizAutoToast === "good"
              ? "bz-quiz-auto-toast bz-quiz-auto-toast--good"
              : "bz-quiz-auto-toast bz-quiz-auto-toast--bad"
          }
          role="status"
        >
          {quizAutoToast === "good" ? "Bonne réponse" : "Mauvaise réponse"}
        </div>
      ) : null}
      {tutorialLayer}
      <PlayerScoreDock snap={snap} partyId={pid} me={rowMe} />
    </Shell>
  );
}

const PLAYER_SCORE_DOCK_KEY = "buzzy:playerScoreDockHidden:";

function readPlayerScoreDockHidden(partyId: string): boolean {
  try {
    return window.localStorage.getItem(`${PLAYER_SCORE_DOCK_KEY}${partyId}`) === "1";
  } catch {
    return false;
  }
}

function writePlayerScoreDockHidden(partyId: string, hidden: boolean): void {
  try {
    const key = `${PLAYER_SCORE_DOCK_KEY}${partyId}`;
    if (hidden) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    /* * Private mode can reject storage; the choice still applies for this view. */
  }
}

/** * Pinned phone score block. The hide preference stays in this browser only. */
function PlayerScoreDock(props: {
  snap: PartySnapshot;
  partyId: string;
  me:
    | {
        id: string;
        displayName: string;
        teamId: number | null;
        score: number;
      }
    | undefined;
}): JSX.Element | null {
  const { snap, partyId, me } = props;
  const [hidden, setHidden] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<"score" | "team">("score");

  useEffect(() => {
    setHidden(readPlayerScoreDockHidden(partyId));
    setExpanded(false);
    setTab("score");
  }, [partyId]);

  if (snap.playerShowScores === false) return null;

  if (hidden) {
    return (
      <div className="bz-player-scores bz-player-scores--collapsed">
        <button
          type="button"
          className="bz-player-scores-show"
          onClick={() => {
            writePlayerScoreDockHidden(partyId, false);
            setHidden(false);
          }}
        >
          Afficher
        </button>
      </div>
    );
  }

  const myScore = me?.score ?? 0;
  const teamId = me?.teamId ?? null;
  const teamsEnabled = snap.maxTeams !== null && snap.maxTeams >= 2;
  const teamPoints =
    teamId !== null ? (snap.teamScores[String(teamId)] ?? 0) : null;
  const byScore = sortPlayersByTotalScoreAsc(snap.players);
  const byTeam = teamsEnabled ? groupPlayersByTeam(snap.players) : [];

  return (
    <section className="bz-player-scores" aria-label="Scores">
      <div className="bz-player-scores-bar">
        <button
          type="button"
          className="bz-player-scores-compact"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <span>
            Moi · {myScore} pts
            {teamPoints !== null && teamId !== null ? ` · Éq. ${teamId} · ${teamPoints} pts` : ""}
          </span>
          <span aria-hidden="true">▾</span>
        </button>
        <button
          type="button"
          className="bz-player-scores-hide"
          onClick={() => {
            writePlayerScoreDockHidden(partyId, true);
            setHidden(true);
            setExpanded(false);
          }}
        >
          Masquer
        </button>
      </div>
      {expanded ? (
        <div className="bz-player-scores-table">
          {teamsEnabled ? (
            <div className="bz-player-scores-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "score"}
                onClick={() => setTab("score")}
              >
                Par score
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "team"}
                onClick={() => setTab("team")}
              >
                Par équipe
              </button>
            </div>
          ) : null}
          {tab === "score" || !teamsEnabled ? (
            <ol className="bz-player-scores-list">
              {byScore.map((player) => (
                <li key={player.id} className={player.id === me?.id ? "is-me" : undefined}>
                  <span className="bz-player-name-line">
                    <ReadyListMark snap={snap} playerId={player.id} />
                    <span>{player.displayName}</span>
                  </span>
                  <span>{player.score} pts</span>
                </li>
              ))}
            </ol>
          ) : (
            <div className="bz-player-scores-groups">
              {byTeam.map((group) => (
                <section key={group.title}>
                  <h3>{group.title}</h3>
                  <ol className="bz-player-scores-list">
                    {group.players.map((player) => (
                      <li key={player.id} className={player.id === me?.id ? "is-me" : undefined}>
                        <span className="bz-player-name-line">
                          <ReadyListMark snap={snap} playerId={player.id} />
                          <span>{player.displayName}</span>
                        </span>
                        <span>{player.score} pts</span>
                      </li>
                    ))}
                  </ol>
                </section>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * * Collapsed settings line.
 *   INCERTAIN: Design UI, 2026-10-21, résumé « Prêt ? activé · buzzer 5 s · suivante 5 s », à confirmer par Minipen.
 */
function hostPartySettingsSummary(snap: PartySnapshot): string {
  const ready = snap.readyCheckEnabled === true ? "Prêt ? activé" : "Prêt ? désactivé";
  const buzzer = snap.countdownDurationSec ?? 5;
  const next = snap.nextQuestionCountdownSec ?? 5;
  return `${ready} · buzzer ${buzzer} s · suivante ${next} s`;
}

/**
 * * Number kept on screen after Enter until the server snapshot echoes it.
 *   Survives a remount: the field reads this map on every render.
 */
const optimisticHostNumbers = new Map<string, number>();

/**
 * * Numeric party setting. The typed text stays local until Enter or blur.
 */
// INCERTAIN: Coding Agent, 2026-10-22, sinon un snapshot encore à 20 remplace un 30 en cours de saisie, à confirmer par Minipen
function HostNumberField(props: {
  id: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  accept: (value: number) => boolean;
  onCommit: (value: number) => void | Promise<void>;
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  useEffect(() => {
    const held = optimisticHostNumbers.get(props.id);
    if (held !== undefined && props.value === held) {
      optimisticHostNumbers.delete(props.id);
      setPending(null);
    }
  }, [props.id, props.value, pending]);
  const held = optimisticHostNumbers.get(props.id);
  const shown = draft !== null ? draft : held !== undefined ? String(held) : String(props.value);

  function applyCommit(raw: string): void {
    const val = Number.parseInt(raw, 10);
    if (!props.accept(val) || val === props.value) {
      optimisticHostNumbers.delete(props.id);
      setPending(null);
      setDraft(null);
      return;
    }
    const already = optimisticHostNumbers.get(props.id);
    optimisticHostNumbers.set(props.id, val);
    setPending(val);
    setDraft(null);
    if (already === val) return;
    const committed = props.onCommit(val);
    if (committed instanceof Promise) {
      void committed.catch(() => {
        if (optimisticHostNumbers.get(props.id) === val) {
          optimisticHostNumbers.delete(props.id);
          setPending(null);
        }
      });
    }
  }

  return (
    <div className="bz-party-field">
      <label htmlFor={props.id}>{props.label}</label>
      <span className="bz-party-value">
        <input
          id={props.id}
          type="number"
          min={props.min}
          max={props.max}
          step={props.step}
          value={shown}
          onFocus={() => {
            setDraft((current) => current ?? shown);
          }}
          onChange={(e) => {
            const next = e.target.value;
            const kept = optimisticHostNumbers.get(props.id);
            // * Enter can make the number input emit the previous server value for one frame.
            if (kept !== undefined && next === String(props.value) && next !== String(kept)) return;
            setDraft(next);
          }}
          onBlur={(e) => {
            if (optimisticHostNumbers.has(props.id)) {
              setDraft(null);
              return;
            }
            applyCommit(draft ?? e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            const raw = draft ?? e.currentTarget.value;
            flushSync(() => {
              applyCommit(raw);
            });
            e.currentTarget.blur();
          }}
        />
        <span>{props.unit}</span>
      </span>
    </div>
  );
}

function buzzSoundModeLabel(mode: "players" | "animation" | "both" | undefined): string {
  if (mode === "players") return "Joueurs";
  if (mode === "animation") return "Animation";
  return "Joueurs + animation";
}

/**
 * * True when « suivant » would only raise ROUND_EXHAUSTED.
 *   The round stays open: it does not end by itself.
 */
// INCERTAIN: Coding Agent, 2026-10-22, bouton désactivé avec une indication, plutôt que relié à « Afficher gagnant », à confirmer par Minipen
function cueAdvanceWouldExhaust(board: PartyGameBoardSurface | null): boolean {
  if (board === null) return false;
  if (board.kind === "quiz") return board.questionIndexInRound + 1 >= board.questionCount;
  if (board.kind === "audio_blind") return board.trackIndexHuman >= board.trackCount;
  if (board.kind === "image_buzz") return board.slideIndexHuman >= board.slideCount;
  if (board.kind === "progressive_guess") {
    return board.phase === "reveal" && board.puzzleIndexHuman >= board.puzzleCount;
  }
  return false;
}

/**
 * * Actions that only matter for the question on screen.
 *   INCERTAIN: Design UI, 2026-10-21, ces boutons sont sous la question en cours plutôt que dans la barre, à confirmer par Minipen.
 *   Fermer & purger, Lancer la question pendant « Prêt ? », Suivant après le gagnant, Extrait suivant, Rejouer l'extrait.
 */
function HostMomentActions(props: {
  snap: PartySnapshot;
  showCueAdvance: boolean;
  cueAdvanceLabel: string;
  cueAdvanceDisabled: boolean;
  showMediaReplay: boolean;
  loose?: boolean;
  onCloseBuzz: () => void;
  onLaunchQuestion: () => void;
  onDismissWinner: () => void;
  onCueNext: () => void;
  onCueReplay: () => void;
}): JSX.Element | null {
  const roundOn = props.snap.state === "round_active";
  const ready = readyPhaseOnScreen(props.snap);
  const winner = props.snap.winnerDisplay != null || props.snap.manchePodium != null;
  if (!roundOn && !ready && !winner && !props.showCueAdvance && !props.showMediaReplay) return null;
  return (
    <div className={props.loose ? "bz-manche-moment bz-manche-moment--loose" : "bz-manche-moment"}>
      {roundOn ? (
        <button type="button" onClick={props.onCloseBuzz}>
          Fermer & purger
        </button>
      ) : null}
      {ready ? (
        <>
          <p className="bz-host-ready-count">
            {readyStatusLabel(props.snap.readyPlayers?.length ?? 0, props.snap.players.length, "summary")}
          </p>
          <button type="button" onClick={props.onLaunchQuestion}>
            Lancer la question
          </button>
        </>
      ) : null}
      {winner ? (
        <button type="button" onClick={props.onDismissWinner}>
          Suivant
        </button>
      ) : null}
      {props.showCueAdvance ? (
        <button
          type="button"
          disabled={props.cueAdvanceDisabled}
          title={
            props.cueAdvanceDisabled
              ? "Dernière question — utilisez « Afficher gagnant »"
              : undefined
          }
          onClick={() => {
            if (props.cueAdvanceDisabled) return;
            props.onCueNext();
          }}
        >
          {props.cueAdvanceLabel}
        </button>
      ) : null}
      {props.cueAdvanceDisabled ? (
        <p className="bz-manche-moment-hint">
          Dernière question — ce bouton est inactif. Utilisez « Afficher gagnant ».
        </p>
      ) : null}
      {props.showMediaReplay ? (
        <button type="button" title="Même média" onClick={props.onCueReplay}>
          Rejouer l&apos;extrait
        </button>
      ) : null}
      <p className="bz-manche-moment-note">Actions du moment, affichées seulement quand elles servent</p>
    </div>
  );
}

/**
 * * Host party settings, under the scenario.
 *   INCERTAIN: Design UI, 2026-10-21, mémoriser replié/déplié dans localStorage (absent = replié), à confirmer par Minipen.
 */
function HostPartySettings(props: {
  partyId: string;
  snap: PartySnapshot;
  onAutoOpen: (enabled: boolean) => void;
  onQuizAuto: (enabled: boolean) => void;
  onGrace: (ms: number) => void | Promise<void>;
  onBuzzerSec: (sec: number) => void | Promise<void>;
  onReady: (enabled: boolean) => void;
  onReadyTimeout: (sec: number) => void | Promise<void>;
  onNextSec: (sec: number) => void | Promise<void>;
  onVerdict: (enabled: boolean) => void;
  onCycleBuzz: () => void;
  onWinnerMode: (mode: "question" | "round") => void;
  onPlayerAudio: (enabled: boolean) => void;
}): JSX.Element {
  const storageKey = `partygames:hostPartySettings:${props.partyId}`;
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  function toggle(): void {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(storageKey, next ? "1" : "0");
    } catch {
      /* * Private mode can reject storage writes. */
    }
  }
  const blind = props.snap.gameBoard?.kind === "audio_blind";
  return (
    <section className="bz-party-settings">
      <button type="button" className="bz-party-settings-toggle" aria-expanded={open} onClick={toggle}>
        <span className="bz-party-settings-title">
          <span aria-hidden="true">⚙</span>
          Paramètres de la partie
        </span>
        {open ? null : <span className="bz-party-settings-summary">{hostPartySettingsSummary(props.snap)}</span>}
        <span className="bz-party-settings-action">{open ? "Replier" : "Déplier"}</span>
      </button>
      {open ? (
        <div className="bz-party-settings-body bz-party-settings-grid">
          <section className="bz-party-group">
            <h3>Buzzer</h3>
            <label className="bz-switch">
              <input
                type="checkbox"
                checked={props.snap.autoOpenBuzzOnCueAdvance === true}
                onChange={(e) => props.onAutoOpen(e.target.checked)}
              />
              <span className="bz-switch-ui" aria-hidden="true" />
              <span>
                Ouverture auto après « suivant »
                <span className="bz-party-help">
                  QCM, oral, blind, images, indices progressifs — pas après un simple rejoué média.
                </span>
              </span>
            </label>
            <label className="bz-switch">
              <input
                type="checkbox"
                checked={props.snap.autoAdvanceQuizWhenAllBuzzed === true}
                onChange={(e) => props.onQuizAuto(e.target.checked)}
              />
              <span className="bz-switch-ui" aria-hidden="true" />
              <span>
                QCM : passer seul quand tous ont buzzé
                <span className="bz-party-help">
                  Attribue les points, affiche un court message sur chaque téléphone, puis passe à la question
                  suivante.
                </span>
              </span>
            </label>
            <HostNumberField
              id={`bz-grace-${props.partyId}`}
              label="Fenêtre d'attente buzz"
              unit="ms"
              min={0}
              max={1000}
              step={50}
              value={props.snap.buzzGraceWindowMs ?? 500}
              accept={(val) => val >= 0 && val <= 1000}
              onCommit={(ms) => props.onGrace(ms)}
            />
          </section>
          <section className="bz-party-group">
            <h3>Comptes à rebours</h3>
            <HostNumberField
              id={`bz-next-${props.partyId}`}
              label="Avant la question suivante"
              unit="s"
              min={0}
              max={30}
              value={props.snap.nextQuestionCountdownSec ?? 5}
              accept={(val) => val >= 0 && val <= 30}
              onCommit={(sec) => props.onNextSec(sec)}
            />
            <label className="bz-switch">
              <input
                type="checkbox"
                checked={props.snap.readyCheckEnabled === true}
                onChange={(e) => props.onReady(e.target.checked)}
              />
              <span className="bz-switch-ui" aria-hidden="true" />
              <span>Mode « Prêt ? »</span>
            </label>
            <HostNumberField
              id={`bz-ready-max-${props.partyId}`}
              label="Délai maximum « Prêt ? »"
              unit="s"
              min={0}
              max={READY_TIMEOUT_MAX_SEC}
              value={props.snap.readyTimeoutSec ?? READY_TIMEOUT_DEFAULT_SEC}
              accept={isValidReadyTimeoutSec}
              onCommit={(sec) => props.onReadyTimeout(sec)}
            />
            <HostNumberField
              id={`bz-buzzer-sec-${props.partyId}`}
              label="Avant le buzzer"
              unit="s"
              min={0}
              max={10}
              value={props.snap.countdownDurationSec ?? 5}
              accept={(val) => val >= 0 && val <= 10}
              onCommit={(sec) => props.onBuzzerSec(sec)}
            />
          </section>
          <section className="bz-party-group">
            <h3>Sons et affichage</h3>
            <label className="bz-switch">
              <input
                type="checkbox"
                checked={props.snap.playVerdictSounds === true}
                onChange={(e) => props.onVerdict(e.target.checked)}
              />
              <span className="bz-switch-ui" aria-hidden="true" />
              <span>
                Sons bon / mauvais
                <span className="bz-party-help">Après jugement de buzz.</span>
              </span>
            </label>
            <div className="bz-party-field">
              <span>Sons de buzz</span>
              <button type="button" onClick={props.onCycleBuzz} title="Cliquez pour changer">
                {buzzSoundModeLabel(props.snap.soundBuzzerPublic?.buzzSoundMode)} ▾
              </button>
            </div>
            <div className="bz-party-field">
              <label htmlFor={`bz-winner-mode-${props.partyId}`}>Écran de gagnant</label>
              <span className="bz-party-value">
                <select
                  id={`bz-winner-mode-${props.partyId}`}
                  value={props.snap.winnerScreenMode ?? "question"}
                  onChange={(e) => props.onWinnerMode(e.target.value as "question" | "round")}
                >
                  <option value="question">Fin de question</option>
                  <option value="round">Fin de manche</option>
                </select>
              </span>
            </div>
            {blind ? (
              <label className="bz-switch">
                <input
                  type="checkbox"
                  checked={props.snap.allowPlayerAudioControl === true}
                  onChange={(e) => props.onPlayerAudio(e.target.checked)}
                />
                <span className="bz-switch-ui" aria-hidden="true" />
                <span>
                  Lecture sur les téléphones
                  <span className="bz-party-help">
                    Blind test : les joueurs et la diffusion peuvent lancer l&apos;extrait. Sinon tout le monde
                    écoute le poste animateur.
                  </span>
                </span>
              </label>
            ) : (
              <p className="bz-party-note">Blind test : lecture sur les téléphones (si la manche est un blind test).</p>
            )}
          </section>
        </div>
      ) : null}
    </section>
  );
}

function Admin(): JSX.Element {
  const { partyId } = useParams<{ partyId: string }>();
  const [searchParams] = useSearchParams();
  const pid = canonicalPartyIdFromRoute(partyId);
  const nav = useNavigate();
  const [token, setToken] = useState<string | null>(() => peekAdminBearer(pid));
  const [snap, setSnap] = useState<PartySnapshot | null>(null);
  const [packsList, setPacksList] = useState<
    Array<{
      basename: string;
      id: string;
      title: string;
      roundCount?: number;
      rounds?: Array<{ title: string; itemCount: number; gameKind?: string | null }>;
    }>
  >([]);
  const [err, setErr] = useState<string | null>(null);
  const [hostChat, setHostChat] = useState("");
  const [adminBootstrap, setAdminBootstrap] = useState<"loading" | "ready" | "unavailable">(
    "loading",
  );
  /** * Why host bootstrap landed on « unavailable » (for wording + retry affordance). */
  const [adminUnavailableKind, setAdminUnavailableKind] = useState<
    "gone" | "bad_token" | "network" | "http" | null
  >(null);
  /** * Bumped to replay the bootstrap fetch without changing Bearer or party id (network flake). */
  const [adminBootstrapRetryNonce, setAdminBootstrapRetryNonce] = useState(0);

  /** * Popup: append a scripted manche (quiz, YouTube ou vidéo dans `games/video`). */
  const [addMancheOpen, setAddMancheOpen] = useState(false);
  const [addMancheFlavor, setAddMancheFlavor] = useState<"pack" | "youtube" | "local_video">(
    "pack",
  );
  // INCERTAIN: FB Coding Agent, 24/12/2026, mode QCM par défaut « Tout le monde répond » à l'ajout d'une manche, à confirmer par Minipen
  const [modalQuizMode, setModalQuizMode] = useState<"speed" | "everyone">("everyone");
  const [modalSpeedBonus, setModalSpeedBonus] = useState(false);
  const [modalPackBasename, setModalPackBasename] = useState("");
  /** * Pack round to add: its index, or `all` = one party manche per pack round. */
  const [modalPackRound, setModalPackRound] = useState<"all" | number>("all");
  /** * Lexicon rounds (§4.11): small spelling mistakes accepted, chosen per manche. */
  const [modalSpellingTolerance, setModalSpellingTolerance] = useState(true);
  /** * Patate chaude (§4.11) : seconds per turn (5 by default) and « droit à l'erreur ». */
  const [modalChainTurnSec, setModalChainTurnSec] = useState(5);
  const [modalChainAllowRetry, setModalChainAllowRetry] = useState(false);
  const [modalMancheTitle, setModalMancheTitle] = useState("");
  const [modalSiteUrl, setModalSiteUrl] = useState("");
  const [modalLocalVideoPick, setModalLocalVideoPick] = useState("");
  const [hostedVideoFiles, setHostedVideoFiles] = useState<Array<{ name: string; url: string }>>(
    [],
  );
  const [hostedVideoListLoading, setHostedVideoListLoading] = useState(false);
  const [deltaById, setDeltaById] = useState<Record<string, string>>({});

  /** * ZIP pack import */
  const [importZipOpen, setImportZipOpen] = useState(false);
  const [editorPackId, setEditorPackId] = useState("");
  const [editorSession, setEditorSession] = useState<{
    editorId: string;
    pack: QuizPack;
    notices: string[];
  } | null>(null);
  const [editorSaving, setEditorSaving] = useState(false);
  const [importJob, setImportJob] = useState<{
    editorId: string;
    pack: QuizPack;
    notices: string[];
  } | null>(null);
  const importMeasureLock = useRef<string | null>(null);
  
  /** * Launch dialog for choosing mode (normal/autonomous) */
  const [launchDialogOpen, setLaunchDialogOpen] = useState(false);
  const [launchDialogMancheId, setLaunchDialogMancheId] = useState<string | null>(null);
  const launchDialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!launchDialogOpen) return;
    launchDialogRef.current?.focus();
  }, [launchDialogOpen, launchDialogMancheId]);
  const [importZipUploading, setImportZipUploading] = useState(false);
  const [importZipError, setImportZipError] = useState<string | null>(null);
  const [teamViewToast, setTeamViewToast] = useState(false);
  const prevMaxTeamsRef = useRef<number | null | undefined>(undefined);
  const teamPromptKeyRef = useRef<string | null>(null);

  useEffect(() => {
    void fetchJson<{
      packs: Array<{ basename: string; id: string; title: string; roundCount: number }>;
    }>(`/api/packs?partyId=${encodeURIComponent(pid)}`).then((r) => setPacksList(r.packs));
  }, [pid]);

  useEffect(() => {
    if (packsList.length === 0) return;
    setModalPackBasename((prev) => {
      if (prev !== "" && packsList.some((p) => p.basename === prev)) return prev;
      return packsList[0]!.basename;
    });
    setEditorPackId((prev) => {
      if (prev !== "" && packsList.some((p) => p.id === prev)) return prev;
      return packsList[0]!.id;
    });
  }, [packsList]);

  useEffect(() => {
    if (!addMancheOpen || addMancheFlavor !== "local_video") return;
    setHostedVideoListLoading(true);
    void fetchJson<{ videos: Array<{ name: string; url: string }> }>("/api/games/video-files")
      .then((r) => setHostedVideoFiles(r.videos))
      .catch(() => setHostedVideoFiles([]))
      .finally(() => setHostedVideoListLoading(false));
  }, [addMancheFlavor, addMancheOpen]);

  useEffect(() => {
    if (!addMancheOpen || addMancheFlavor !== "local_video") return;
    setModalLocalVideoPick((prev) => {
      if (prev !== "" && hostedVideoFiles.some((v) => v.url === prev)) return prev;
      return hostedVideoFiles[0]?.url ?? "";
    });
  }, [addMancheFlavor, addMancheOpen, hostedVideoFiles]);

  useEffect(() => {
    setToken(peekAdminBearer(pid));
  }, [pid]);

  const bearer = token ?? "";

  useEffect(() => {
    if (!pid || bearer === "") return undefined;

    let cancelled = false;
    const ac = new AbortController();
    setAdminBootstrap("loading");
    setSnap(null);
    setAdminUnavailableKind(null);

    void (async () => {
      const outcome = await loadPartySnapshot(pid, { bearer, signal: ac.signal });
      if (cancelled) return;
      if (outcome.kind === "aborted") return;
      if (outcome.kind === "ok") {
        setSnap(outcome.snapshot);
        setAdminBootstrap("ready");
        return;
      }
      setSnap(null);
      if (outcome.kind === "not_found") {
        // * NOT_FOUND means this process no longer has the party. The stored token is still valid.
        setAdminUnavailableKind("gone");
      } else if (outcome.kind === "bad_token") {
        purgeAdminSessionForPartyRouteId(pid);
        setAdminUnavailableKind("bad_token");
      } else if (outcome.kind === "network") setAdminUnavailableKind("network");
      else setAdminUnavailableKind("http");
      setAdminBootstrap("unavailable");
    })();

    return (): void => {
      cancelled = true;
      ac.abort();
    };
  }, [pid, bearer, adminBootstrapRetryNonce]);

  useEffect(() => {
    if (!pid || bearer === "" || adminBootstrap !== "ready") return undefined;

    const s: Socket = io({
      path: SOCKET_PATH,
      transports: ["websocket", "polling"],
      auth: { partyId: pid, bearer, role: "admin" },
    });
    const onSnap = (p: PartySnapshot) => setSnap((prev) => newestSnapshot(prev, p));
    refreshSnapshotOnConnect(s, pid, bearer, onSnap);
    const onBuzzFx = (payload: { url: string }) => {
      playSfxUrl(payload.url);
    };
    const onAnswerFx = (payload: { url: string }) => {
      playSfxUrl(payload.url);
    };
    const onTerminatedAdmin = (): void => {
      purgeAdminSessionForPartyRouteId(pid);
      setToken(null);
      nav("/", { replace: true });
    };
    s.on("party:patch", onSnap);
    s.on("party:buzz_fx", onBuzzFx);
    s.on("party:answer_fx", onAnswerFx);
    s.on("party:terminated", onTerminatedAdmin);
    return (): void => {
      s.off("party:patch", onSnap);
      s.off("party:buzz_fx", onBuzzFx);
      s.off("party:answer_fx", onAnswerFx);
      s.off("party:terminated", onTerminatedAdmin);
      s.disconnect();
    };
  }, [pid, bearer, adminBootstrap, nav]);

  useEffect(() => {
    if (adminBootstrap !== "ready" || !pid || bearer === "") return;
    rememberAdminParty(pid);
  }, [adminBootstrap, pid, bearer]);

  const callHostSnapshot = useCallback(
    async (
      path: string,
      method: string,
      body?: Record<string, unknown>,
    ): Promise<PartySnapshot> => {
      if (!pid || bearer === "")
        throw new Error("auth:Session animateur incomplète (recharger la page).");
      const rBody = body === undefined ? undefined : JSON.stringify(body);
      const res = await fetch(withBase(path), {
        method,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearer}`,
        },
        body: method === "GET" ? undefined : rBody,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(frenchHostFailure(res.status, text));
      }
      try {
        return JSON.parse(text) as PartySnapshot;
      } catch {
        throw new Error(`${res.status}:INVALID_JSON`);
      }
    },
    [pid, bearer],
  );

  const hostBasePath = `/api/parties/${encodeURIComponent(pid)}`;
  const jumpRequest = useRef<string | null>(null);

  // INCERTAIN: Coding Agent, 2026-10-22, ?question=70 sur le tableau animateur, sans bouton dans la barre, à confirmer par Minipen
  useEffect(() => {
    if (adminBootstrap !== "ready" || bearer === "" || !pid) return;
    const raw = searchParams.get("question");
    if (raw === null || raw.trim() === "") return;
    const question = Number.parseInt(raw, 10);
    if (!Number.isInteger(question)) return;
    const key = `${pid}:${question}`;
    if (jumpRequest.current === key) return;
    jumpRequest.current = key;
    void (async (): Promise<void> => {
      try {
        const next = await callHostSnapshot(`${hostBasePath}/host/jump-question`, "POST", { question });
        setSnap(next);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [adminBootstrap, bearer, pid, searchParams, callHostSnapshot, hostBasePath]);

  const onHostBuzzResolve = useCallback(
    async (playerId: string, verdict: "good" | "bad"): Promise<void> => {
      setErr(null);
      try {
        const p = await callHostSnapshot(`${hostBasePath}/host/buzz-resolve`, "POST", {
          playerId,
          verdict,
        });
        setSnap(p);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const [mergePlayersOpen, setMergePlayersOpen] = useState(false);
  const onHostMergePlayers = useCallback(
    async (body: { playerIds: [string, string]; displayNameFrom: string; teamFrom: string }) => {
      setErr(null);
      try {
        const p = await fetchJson<PartySnapshot>(`${hostBasePath}/host/players/merge`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
          body: JSON.stringify(body),
        });
        setSnap(p);
        setMergePlayersOpen(false);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [hostBasePath, bearer],
  );

  const onHostKickPlayerClick = useCallback(
    async (playerIdKick: string, displayNameKick: string): Promise<void> => {
      if (
        typeof globalThis.window !== "undefined" &&
        !window.confirm(
          `Expulser ${displayNameKick} de la partie ? Il perdra sa session sur cet appareil.`,
        )
      ) {
        return;
      }
      setErr(null);
      try {
        const p = await fetchJson<PartySnapshot>(
          `${hostBasePath}/host/players/${encodeURIComponent(playerIdKick)}/kick`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${bearer}`,
            },
            body: JSON.stringify({}),
          },
        );
        setSnap(p);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [hostBasePath, bearer],
  );

  const onHostDeleteParty = useCallback(async (): Promise<void> => {
    if (
      typeof globalThis.window !== "undefined" &&
      !window.confirm(
        "Supprimer définitivement cette partie ? Tous les joueurs seront déconnectés.",
      )
    ) {
      return;
    }
    setErr(null);
    try {
      if (!pid || bearer === "")
        throw new Error("auth:Session animateur incomplète (recharger la page).");
      const res = await fetch(withBase(`${hostBasePath}/host/delete`), {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const text = await res.text();
        interface ErrBody {
          error?: string;
        }
        let detail = text.slice(0, 200);
        if (text !== "") {
          try {
            detail = (JSON.parse(text) as ErrBody).error ?? text;
          } catch {
            /* noop */
          }
        }
        throw new Error(`${res.status}:${detail}`);
      }
      purgeAdminSessionForPartyRouteId(pid);
      setToken(null);
      nav("/", { replace: true });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [pid, bearer, hostBasePath, nav]);

  const onHostMancheSubmitAdd = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      if (addMancheFlavor === "pack" && packsList.length === 0) {
        throw new Error("validation:Aucun pack quiz chargé sur le serveur pour l’instant.");
      }
      if (addMancheFlavor === "pack") {
        const pkMeta = packsList.find((x) => x.basename === modalPackBasename);
        const titleDraft = modalMancheTitle.trim();
        const packTitle =
          (pkMeta?.title ?? "").trim().length > 0 ? (pkMeta?.title ?? "").trim() : modalPackBasename;
        const packRounds = pkMeta?.rounds ?? [];
        // * One party manche plays one pack round, so a multi-round pack is added round by round.
        const roundIndexes =
          packRounds.length <= 1
            ? [0]
            : modalPackRound === "all"
              ? packRounds.map((_, index) => index)
              : [Math.min(modalPackRound, packRounds.length - 1)];
        let last: PartySnapshot | null = null;
        for (const packRoundIndex of roundIndexes) {
          const roundTitle = (packRounds[packRoundIndex]?.title ?? "").trim();
          const title =
            packRounds.length <= 1 || roundTitle === ""
              ? titleDraft.length > 0
                ? titleDraft
                : packTitle
              : titleDraft.length > 0
                ? `${titleDraft} · ${roundTitle}`
                : roundTitle;
          last = await callHostSnapshot(`${hostBasePath}/host/manche/add`, "POST", {
            kind: "pack_quiz",
            title: title.slice(0, 160),
            packBasename: modalPackBasename,
            packRoundIndex,
            quizMode: modalQuizMode,
            speedBonusEnabled: modalQuizMode === "everyone" && modalSpeedBonus,
            ...(packRounds[packRoundIndex]?.gameKind === "lexicon_list" ||
            packRounds[packRoundIndex]?.gameKind === "lexicon_chain" ||
            packRounds[packRoundIndex]?.gameKind === "lexicon_bac"
              ? { spellingTolerance: modalSpellingTolerance }
              : {}),
            ...(packRounds[packRoundIndex]?.gameKind === "lexicon_chain"
              ? {
                  chainTurnSec: Math.min(60, Math.max(2, Math.round(modalChainTurnSec || 5))),
                  chainAllowRetry: modalChainAllowRetry,
                }
              : {}),
          });
        }
        if (last !== null) setSnap(last);
      } else if (addMancheFlavor === "youtube") {
        const title = modalMancheTitle.trim();
        if (title === "") {
          throw new Error("validation:Titre obligatoire.");
        }
        const urlRaw = modalSiteUrl.trim();
        if (urlRaw === "") {
          throw new Error("validation:URL YouTube obligatoire.");
        }
        const body = { kind: "youtube" as const, title, url: urlRaw };
        const p = await callHostSnapshot(`${hostBasePath}/host/manche/add`, "POST", body);
        setSnap(p);
      } else {
        const title = modalMancheTitle.trim();
        if (title === "") {
          throw new Error("validation:Titre obligatoire.");
        }
        const urlVid = modalLocalVideoPick.trim();
        if (urlVid === "") {
          throw new Error("validation:Sélectionne un fichier vidéo dans la liste.");
        }
        const p = await callHostSnapshot(`${hostBasePath}/host/manche/add`, "POST", {
          kind: "direct_video",
          title,
          url: urlVid,
        });
        setSnap(p);
      }
      setAddMancheOpen(false);
      setModalMancheTitle("");
      setModalSiteUrl("");
      setModalLocalVideoPick("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [
    addMancheFlavor,
    callHostSnapshot,
    hostBasePath,
    modalLocalVideoPick,
    modalMancheTitle,
    modalPackBasename,
    modalPackRound,
    modalSpellingTolerance,
    modalChainTurnSec,
    modalChainAllowRetry,
    modalQuizMode,
    modalSiteUrl,
    modalSpeedBonus,
    packsList,
  ]);

  const onHostMancheLaunch = useCallback(
    async (id: string, mode: "normal" | "autonomous", skipIntro: boolean): Promise<void> => {
      setErr(null);
      try {
        const p = await callHostSnapshot(`${hostBasePath}/host/manche/launch`, "POST", {
          id,
          mode,
          skipIntro,
        });
        setSnap(p);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostManchePlay = useCallback(
    async (id: string): Promise<void> => {
      setErr(null);
      try {
        const p = await callHostSnapshot(`${hostBasePath}/host/manche/play`, "POST", { id });
        setSnap(p);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostMancheRemove = useCallback(
    async (id: string): Promise<void> => {
      setErr(null);
      try {
        const p = await callHostSnapshot(`${hostBasePath}/host/manche/remove`, "POST", { id });
        setSnap(p);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostMancheMove = useCallback(
    async (id: string, direction: "up" | "down"): Promise<void> => {
      setErr(null);
      try {
        const p = await callHostSnapshot(`${hostBasePath}/host/manche/move`, "POST", {
          id,
          direction,
        });
        setSnap(p);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onImportZip = useCallback(
    async (file: File): Promise<void> => {
      setImportZipError(null);
      setImportZipUploading(true);
      try {
        const formData = new FormData();
        formData.append("file", file);

        const res = await fetch(withBase(`${hostBasePath}/host/import-pack-zip`), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
          },
          body: formData,
        });

        if (!res.ok) {
          let errorMsg = "Erreur lors de l'import.";
          try {
            const errorData = (await res.json()) as { error?: string };
            if (errorData.error) {
              errorMsg = errorData.error;
            }
          } catch {
            /* noop */
          }
          throw new Error(errorMsg);
        }

        const data = (await res.json()) as {
          pack: { id: string; title: string; version: number; roundCount: number };
          textNotices?: Array<{ message: string }>;
        };
        const notices = uniqueLines((data.textNotices ?? []).map((notice) => notice.message));
        const started = await fetchJson<{ editorId: string; pack: QuizPack }>(
          `${hostBasePath}/host/editor/start`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ packId: data.pack.id }),
          },
        );
        importMeasureLock.current = null;
        setImportJob({ editorId: started.editorId, pack: started.pack, notices });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setImportZipError(msg);
      } finally {
        setImportZipUploading(false);
      }
    },
    [bearer, hostBasePath],
  );

  const openPackEditor = useCallback(
    async (packId: string): Promise<void> => {
      if (packId === "") return;
      setErr(null);
      try {
        const started = await fetchJson<{ editorId: string; pack: QuizPack }>(
          `${hostBasePath}/host/editor/start`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ packId }),
          },
        );
        setEditorSession({ editorId: started.editorId, pack: started.pack, notices: [] });
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [bearer, hostBasePath],
  );

  const saveEditor = useCallback(async (): Promise<void> => {
    if (editorSession === null) return;
    setEditorSaving(true);
    setErr(null);
    try {
      await fetchJson(`${hostBasePath}/host/editor/${encodeURIComponent(editorSession.editorId)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ pack: editorSession.pack }),
      });
      await fetchJson(`${hostBasePath}/host/editor/${encodeURIComponent(editorSession.editorId)}/use`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}` },
        body: "{}",
      });
      const packsRes = await fetchJson<{
        packs: Array<{ basename: string; id: string; title: string; roundCount: number }>;
      }>(`/api/packs?partyId=${encodeURIComponent(pid)}`);
      setPacksList(packsRes.packs);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setEditorSaving(false);
    }
  }, [bearer, editorSession, hostBasePath, pid]);

  const onImportMeasured = useCallback(
    (snapshot: PackFitSnapshot): void => {
      if (importJob === null) return;
      if (snapshot.signature !== quizFitSignature(importJob.pack)) return;
      if (importMeasureLock.current === importJob.editorId) return;
      importMeasureLock.current = importJob.editorId;
      const job = importJob;
      void (async (): Promise<void> => {
        try {
          const shrunk = shrinkPackWithReports(job.pack, snapshot.reports);
          const notices = uniqueLines([...job.notices, ...shrunk.notices.map((notice) => notice.message)]);
          if (JSON.stringify(job.pack.rounds) !== JSON.stringify(shrunk.pack.rounds)) {
            await fetchJson(`${hostBasePath}/host/editor/${encodeURIComponent(job.editorId)}`, {
              method: "PUT",
              headers: { Authorization: `Bearer ${bearer}` },
              body: JSON.stringify({ pack: shrunk.pack }),
            });
            await fetchJson(`${hostBasePath}/host/editor/${encodeURIComponent(job.editorId)}/use`, {
              method: "POST",
              headers: { Authorization: `Bearer ${bearer}` },
              body: "{}",
            });
          }
          const packsRes = await fetchJson<{
            packs: Array<{ basename: string; id: string; title: string; roundCount: number }>;
          }>(`/api/packs?partyId=${encodeURIComponent(pid)}`);
          setPacksList(packsRes.packs);
          setEditorSession({ editorId: job.editorId, pack: shrunk.pack, notices });
          setImportJob(null);
          setImportZipOpen(false);
          window.alert(
            notices.length > 0
              ? notices.join("\n")
              : `Pack "${shrunk.pack.title}" importé avec succès (${shrunk.pack.rounds.length} segments).`,
          );
        } catch (e) {
          importMeasureLock.current = null;
          setImportZipError(e instanceof Error ? e.message : String(e));
          setImportJob(null);
        }
      })();
    },
    [bearer, hostBasePath, importJob],
  );

  const onHostRoundPause = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const p = await callHostSnapshot(`${hostBasePath}/host/round/pause`, "POST", {});
      setSnap(p);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onHostBuzzWindow = useCallback(
    async (open: boolean): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/buzz-window`, "POST", { open });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostBuzzAutoCueAdvance = useCallback(
    async (enabled: boolean): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/buzz-auto-cue-advance`, "POST", {
          enabled,
        });
        setSnap(n);
      } catch (e11) {
        setErr(e11 instanceof Error ? e11.message : String(e11));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostQuizAutoAllBuzzed = useCallback(
    async (enabled: boolean): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/quiz-auto-all-buzzed`, "POST", {
          enabled,
        });
        setSnap(n);
      } catch (e12) {
        setErr(e12 instanceof Error ? e12.message : String(e12));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostCueNext = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const p = await callHostSnapshot(`${hostBasePath}/host/cue/next`, "POST", {});
      setSnap(p);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onHostCueReplay = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const p = await callHostSnapshot(`${hostBasePath}/host/cue/replay`, "POST", {});
      setSnap(p);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onHostPlayerAudioAllowed = useCallback(
    async (allowed: boolean): Promise<void> => {
      setErr(null);
      try {
        const p = await callHostSnapshot(`${hostBasePath}/host/player-audio-control`, "POST", {
          allowed,
        });
        setSnap(p);
      } catch (e10) {
        setErr(e10 instanceof Error ? e10.message : String(e10));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostChatSend = useCallback(async (textOverride?: string): Promise<void> => {
    const payload = (typeof textOverride === "string" ? textOverride : hostChat).trim();
    if (payload === "") return;
    setErr(null);
    try {
      const h = await callHostSnapshot(`${hostBasePath}/host/chat`, "POST", {
        text: payload,
      });
      setHostChat("");
      setSnap(h);
    } catch (e8: unknown) {
      setErr(e8 instanceof Error ? e8.message : String(e8));
    }
  }, [callHostSnapshot, hostBasePath, hostChat]);

  const onHostBroadcastDisplay = useCallback(
    async (patch: {
      broadcastShowRanking?: boolean;
      broadcastShowScores?: boolean;
      playerShowScores?: boolean;
      highlightBuzzWinner?: boolean;
      broadcastViewModeGlobal?: BroadcastViewMode;
    }): Promise<void> => {
      setErr(null);
      try {
        const next = await callHostSnapshot(`${hostBasePath}/host/broadcast-display`, "POST", patch);
        setSnap(next);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostVerdictSoundsToggle = useCallback(
    async (enabled: boolean): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/verdict-sounds`, "POST", {
          enabled,
        });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostCountdownDurationChange = useCallback(
    async (seconds: number): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/countdown-duration`, "POST", {
          seconds,
        });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostReadyTimeoutChange = useCallback(
    async (seconds: number): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/ready-timeout`, "POST", { seconds });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostLaunchQuestion = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const n = await callHostSnapshot(`${hostBasePath}/host/launch-question`, "POST", {});
      setSnap(n);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onHostReadyCheckChange = useCallback(
    async (enabled: boolean): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/ready-check`, "POST", { enabled });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostNextQuestionCountdownChange = useCallback(
    async (seconds: number): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/next-question-countdown`, "POST", {
          seconds,
        });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostBuzzGraceWindowChange = useCallback(
    async (durationMs: number): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/buzz-grace-window`, "POST", {
          durationMs,
        });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onCycleBuzzSoundMode = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const n = await callHostSnapshot(`${hostBasePath}/host/buzz-sound-mode`, "POST", {});
      setSnap(n);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onHostWinnerScreenModeChange = useCallback(
    async (mode: "question" | "round"): Promise<void> => {
      setErr(null);
      try {
        const n = await callHostSnapshot(`${hostBasePath}/host/winner-screen-mode`, "POST", {
          mode,
        });
        setSnap(n);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [callHostSnapshot, hostBasePath],
  );

  const onHostShowWinner = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const n = await callHostSnapshot(`${hostBasePath}/host/show-winner`, "POST", {});
      setSnap(n);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onHostDismissWinner = useCallback(async (): Promise<void> => {
    setErr(null);
    try {
      const n = await callHostSnapshot(`${hostBasePath}/host/dismiss-winner`, "POST", {});
      setSnap(n);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [callHostSnapshot, hostBasePath]);

  const onPlayerScoreDelta = useCallback(
    async (playerDbId: string, delta: number): Promise<void> => {
      if (delta !== 1 && delta !== -1) return;
      setErr(null);
      try {
        const u = await fetchJson<PartySnapshot>(
          `${hostBasePath}/host/players/${encodeURIComponent(playerDbId)}/score`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${bearer}`,
            },
            body: JSON.stringify({ delta }),
          },
        );
        setSnap(u);
      } catch (e9) {
        setErr(String(e9));
      }
    },
    [hostBasePath, bearer],
  );

  const sortedPlayers = useMemo(() => {
    if (snap === null) return [];
    return [...snap.players].sort(
      (a, b) =>
        b.score - a.score || a.displayName.localeCompare(b.displayName, "fr", { sensitivity: "base" }),
    );
  }, [snap]);

  useEffect(() => {
    if (snap === null) return;
    const previous = prevMaxTeamsRef.current;
    prevMaxTeamsRef.current = snap.maxTeams;
    const transitionKey = `${String(previous)}->${String(snap.maxTeams)}`;
    const globalView = snap.broadcastViewModeGlobal === "team" ? "team" : "individual";
    if (
      shouldPromptTeamViewSwitch({
        previousMaxTeams: previous,
        nextMaxTeams: snap.maxTeams,
        broadcastViewModeGlobal: globalView,
        alreadyPrompted: teamPromptKeyRef.current === transitionKey,
      })
    ) {
      teamPromptKeyRef.current = transitionKey;
      setTeamViewToast(true);
    }
    if (snap.maxTeams === null || snap.maxTeams < 2) {
      teamPromptKeyRef.current = null;
    }
  }, [snap]);

  const hostQuizBuzzHighlights = useMemo(() => {
    if (snap === null) return [];
    const rows = snap.buzzQuizQueueDetail;
    if (!rows || rows.length === 0) return [];
    const m = new Map<number, "good" | "bad">();
    for (const row of rows) {
      if (row.choiceIndex < 0) continue;
      const t = row.correct ? ("good" as const) : ("bad" as const);
      const prev = m.get(row.choiceIndex);
      m.set(row.choiceIndex, prev === "bad" || t === "bad" ? "bad" : "good");
    }
    return [...m.entries()].map(([choiceIndex, tone]) => ({ choiceIndex, tone }));
  }, [snap]);

  const onDeltaScoreApply = useCallback(
    async (playerId: string): Promise<void> => {
      setErr(null);
      const raw = (deltaById[playerId] ?? "").trim().replace(/,/gu, "");
      if (raw === "" || raw === "±") return;
      const n = Number.parseInt(raw, 10);
      if (!Number.isFinite(n) || n === 0) {
        setErr("validation:Entier non nul attendu pour les points (ex. 3 ou -2).");
        return;
      }
      const dir: 1 | -1 = n > 0 ? 1 : -1;
      const steps = Math.min(Math.abs(n), 999);
      for (let i = 0; i < steps; i += 1) {
        await onPlayerScoreDelta(playerId, dir);
      }
      setDeltaById((m) => ({ ...m, [playerId]: "" }));
    },
    [deltaById, onPlayerScoreDelta],
  );

  const onHostRoundStart = useCallback((): void => {
    if (snap === null) return;
    const head = snap.mancheScript[0];
    if (head === undefined) {
      setErr("validation:Ajoutez au moins une manche avec « Ajouter (+) », puis rechargez-la en tête de liste si besoin.");
      return;
    }
    setLaunchDialogMancheId(head.id);
    setLaunchDialogOpen(true);
  }, [snap]);

  if (!pid) return <Navigate to="/create" replace />;

  if (bearer === "")
    return (
      <Shell title="Animateur">
        <div className="bz-card" style={{ marginTop: 24 }}>
          <p style={{ marginTop: 0 }}>
            Jeton animateur absent ou lien incomplet. Rouvrir le lien
            après création.
          </p>
          <button type="button" className="bz-primary" onClick={() => nav("/create")}>
            Créer une nouvelle partie
          </button>
        </div>
      </Shell>
    );

  if (adminBootstrap === "loading")
    return (
      <Shell title="Animateur">
        <p className="bz-muted">Chargement…</p>
      </Shell>
    );

  if (adminBootstrap === "unavailable")
    return (
      <Shell title="Animateur">
        <div className="bz-card" style={{ marginTop: 24 }}>
          <h2 style={{ marginTop: 0, fontSize: 22 }}>
            {adminUnavailableKind === "bad_token"
              ? "Jeton refusé"
              : adminUnavailableKind === "network"
                ? "Connexion impossible"
                : adminUnavailableKind === "gone"
                  ? "Partie introuvable"
                  : "Partie indisponible"}
          </h2>
          <p>
            {adminUnavailableKind === "bad_token"
              ? "Jeton animateur refusé. Rouvrez le lien reçu à la création de la partie."
              : adminUnavailableKind === "network"
                ? "Connexion impossible. Réessayez dans un instant."
                : "Cette partie n'existe plus côté serveur (inactivité ou redémarrage). Le lien « Reprendre » sur l'accueil ne peut pas restaurer une partie effacée."}
          </p>
          <button
            type="button"
            onClick={() => {
              if (adminUnavailableKind !== "gone") purgeAdminSessionForPartyRouteId(pid);
              setToken(null);
              nav("/", { replace: true });
            }}
          >
            Retour à l'accueil
          </button>
        </div>
      </Shell>
    );

  if (snap === null)
    return (
      <Shell title="Animateur">
        <p className="bz-muted">Synchronisation…</p>
      </Shell>
    );

  const joinUrl = `${window.location.origin}${BASE_PATH}/join?code=${encodeURIComponent(snap.joinCode)}`;

  const activeMancheEntry =
    snap.activeMancheId === null
      ? undefined
      : snap.mancheScript.find((m) => m.id === snap.activeMancheId);
  const hostGameBoard = snap.gameBoard ?? null;
  const showMediaReplayCue =
    snap.state === "round_active" &&
    activeMancheEntry?.kind === "pack_quiz" &&
    hostGameBoard !== null &&
    (hostGameBoard.kind === "video" || hostGameBoard.kind === "audio_blind");

  const showCueAdvanceButton =
    snap.state === "round_active" &&
    activeMancheEntry?.kind === "pack_quiz" &&
    hostGameBoard !== null &&
    hostGameBoard.kind !== "video";

  const cueAdvanceLabel =
    hostGameBoard !== null && hostGameBoard.kind === "audio_blind"
      ? "Extrait suivant →"
      : hostGameBoard !== null && hostGameBoard.kind === "image_buzz"
        ? "Image suivante →"
        : hostGameBoard !== null && hostGameBoard.kind === "progressive_guess"
          ? "Indice / révélation suivant(e) →"
          : hostGameBoard !== null && hostGameBoard.kind === "free_buzz"
            ? "Question suivante (oral) →"
            : "Question suivante →";

  const goodPts = hostGoodPointsHint(hostGameBoard);
  const manchePlaying =
    snap.activeMancheId !== null &&
    snap.state === "round_active" &&
    snap.mancheScript.some((row) => row.id === snap.activeMancheId);
  const momentActions = (loose: boolean): JSX.Element => (
    <HostMomentActions
      snap={snap}
      loose={loose}
      showCueAdvance={showCueAdvanceButton}
      cueAdvanceLabel={cueAdvanceLabel}
      cueAdvanceDisabled={showCueAdvanceButton && cueAdvanceWouldExhaust(hostGameBoard)}
      showMediaReplay={showMediaReplayCue}
      onCloseBuzz={() => void onHostBuzzWindow(false)}
      onLaunchQuestion={() => void onHostLaunchQuestion()}
      onDismissWinner={() => void onHostDismissWinner()}
      onCueNext={() => void onHostCueNext()}
      onCueReplay={() => void onHostCueReplay()}
    />
  );

  return (
    <Shell title={`Animateur · ${snap.joinCode}`} wide>
      <div className="bz-host-layout">
        <main className="bz-host-stage">
          {/* Hero — code, share, QR */}
          <section className="bz-host-hero">
            <div className="bz-host-hero-info">
              <span className="bz-eyebrow">code joueurs</span>
              <HostJoinCode code={snap.joinCode} />
              <div className="bz-host-join">
                {window.location.host}{BASE_PATH}/join?code=<strong>{snap.joinCode}</strong>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                <span
                  className={`bz-pill ${
                    snap.state === "round_active" ? "bz-live" : ""
                  }`}
                >
                  {snap.state === "round_active" ? (
                    <span className="bz-dot" />
                  ) : null}
                  {snap.state}
                </span>
                <span className="bz-pill">
                  {snap.players.length} joueur
                  {snap.players.length === 1 ? "" : "s"}
                </span>
                {snap.buzzWindowOpen ? (
                  <span className="bz-pill bz-good">
                    <span className="bz-dot" />
                    buzzer ouvert
                  </span>
                ) : null}
                <a
                  href={withBase(`/party/${encodeURIComponent(pid)}/broadcast`)}
                  target="_blank"
                  rel="noreferrer"
                  className="bz-cta"
                  style={{ height: 40, alignSelf: "flex-start", fontSize: 13 }}
                >
                  📺 Ouvrir la diffusion (nouvel onglet)
                </a>
                <button
                  type="button"
                  className="bz-host-party-delete-btn"
                  onClick={() => void onHostDeleteParty()}
                >
                  Supprimer la partie
                </button>
              </div>
            </div>
            <div className="bz-host-hero-qr">
              <QRCodeSVG
                value={joinUrl}
                size={112}
                level="M"
                includeMargin
                aria-label="QR code rejoindre la partie"
              />
              <span className="bz-host-qr-cap">scanne pour rejoindre</span>
            </div>
          </section>

          {err ? <pre className="bz-err">{err}</pre> : null}

          {snap.quizIntermission != null ? <QuizIntermissionPanel intermission={snap.quizIntermission} /> : null}

          {/* Game board — same component, with revealCorrect for host */}
          <GameBoardPanel
            board={snap.gameBoard ?? null}
            partyState={snap.state}
            revealCorrect
            lexicon={{
              audience: "host",
              partyId: pid,
              players: snap.players,
              snapshotUpdatedAt: snap.updatedAt,
              hostBearer: bearer,
              hostBasePath,
              onHostSnapshot: (next) => setSnap(next as PartySnapshot),
            }}
            blindHostPresenter={snap.gameBoard?.kind === "audio_blind"}
            hostQuizBuzzHighlights={hostQuizBuzzHighlights}
          />

          <section className="bz-host-pack">
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "10px 14px",
                alignItems: "center",
              }}
            >
              <h2 style={{ margin: 0 }}>Scénario — liste des manches</h2>
              <button
                type="button"
                title="Ajouter une manche"
                aria-label="Ajouter une manche"
                onClick={() => {
                  setErr(null);
                  setAddMancheOpen(true);
                  setModalMancheTitle("");
                  setModalSiteUrl("");
                }}
              >
                + Ajouter
              </button>
              <button
                type="button"
                title="Importer un pack ZIP"
                aria-label="Importer un pack ZIP"
                onClick={() => {
                  setErr(null);
                  setImportZipOpen(true);
                  setImportZipError(null);
                }}
                style={{ backgroundColor: "#4CAF50", color: "white" }}
              >
                Importer un pack (ZIP)
              </button>
              <label className="bz-muted" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                Pack
                <select
                  aria-label="Pack à modifier"
                  value={editorPackId}
                  onChange={(event) => setEditorPackId(event.target.value)}
                >
                  {packsList.map((pk) => (
                    <option key={pk.basename} value={pk.id}>
                      {pk.title}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={editorPackId === ""}
                onClick={() => void openPackEditor(editorPackId)}
              >
                Modifier le pack
              </button>
            </div>
            <p className="bz-muted" style={{ margin: "10px 0 0", fontSize: 13 }}>
              « ▶ Lancer la manche » joue et met en <strong>tête</strong> la première ligne ; réordonnez avec les
              flèches avant de lancer. Les packs JSON (quiz à choix, questions libres orales, séries d’images
              sans QCM, blind test audio…) se chargent avec la manche ; les vidéos directes et YouTube suivent le
              scénario habituel.
            </p>
            {snap.mancheScript.length === 0 ? (
              <p style={{ margin: "14px 0 0" }} className="bz-muted">
                Aucune étape encore — utilisez « + Ajouter » pour un pack, une page (HTTPS), une vidéo YouTube ou
                une vidéo directe.
              </p>
            ) : (
              <ul className="bz-manche-list">
                {snap.mancheScript.map((mancheRow, mi) => {
                  const playing =
                    snap.activeMancheId === mancheRow.id && snap.state === "round_active";
                  return (
                    <li
                      key={mancheRow.id}
                      className={playing ? "bz-manche-row bz-manche-row--playing" : "bz-manche-row"}
                    >
                      <span className="bz-manche-row-title">
                        <span
                          className="bz-manche-row-icon"
                          aria-hidden="true"
                          style={{ marginRight: 6 }}
                        >
                          {mancheMeta(mancheRow.kind, mancheRow.gameKind).icon}
                        </span>
                        <strong>{mancheRow.title}</strong>
                        <span className="bz-manche-row-kind bz-muted">
                          ({mancheMeta(mancheRow.kind, mancheRow.gameKind).label})
                        </span>
                        {mancheRow.launchMode !== null ? (
                          <span
                            className="bz-manche-badge"
                            style={{
                              marginLeft: 8,
                              padding: "2px 8px",
                              borderRadius: 4,
                              fontSize: 11,
                              fontWeight: "bold",
                              backgroundColor: mancheRow.launchMode === "autonomous" ? "#4CAF50" : "#2196F3",
                              color: "white",
                            }}
                          >
                            {mancheRow.launchMode === "autonomous" ? "Auto" : "Manuel"}
                          </span>
                        ) : null}
                        {playing ? <span className="bz-manche-row-live">● en cours</span> : null}
                      </span>
                      {mancheRow.kind === "pack_quiz" ? (
                        <span className="bz-manche-quiz-mode">
                          {/* INCERTAIN: FB Coding Agent, 24/12/2026, libellés admin « Rapidité » / « Tout le monde répond » / « Bonus de rapidité (+1 pt) », à confirmer par Minipen */}
                          <label>
                            <select
                              value={mancheRow.quizMode === "speed" || mancheRow.quizMode === "everyone" ? mancheRow.quizMode : "everyone"}
                              disabled={playing}
                              onChange={(event) => {
                                const next = event.target.value === "speed" ? "speed" : "everyone";
                                void callHostSnapshot(`${hostBasePath}/host/manche/quiz-mode`, "POST", {
                                  id: mancheRow.id,
                                  quizMode: next,
                                  speedBonusEnabled: next === "everyone" && mancheRow.speedBonusEnabled === true,
                                }).then(setSnap);
                              }}
                            >
                              <option value="speed">Rapidité</option>
                              <option value="everyone">Tout le monde répond</option>
                            </select>
                          </label>
                          {mancheRow.quizMode !== "speed" ? (
                            <label>
                              <input
                                type="checkbox"
                                checked={mancheRow.speedBonusEnabled === true}
                                disabled={playing}
                                onChange={(event) => {
                                  void callHostSnapshot(`${hostBasePath}/host/manche/quiz-mode`, "POST", {
                                    id: mancheRow.id,
                                    quizMode: "everyone",
                                    speedBonusEnabled: event.target.checked,
                                  }).then(setSnap);
                                }}
                              />
                              Bonus de rapidité (+1 pt)
                            </label>
                          ) : null}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        title="Jouer cette manche"
                        onClick={() => {
                          setLaunchDialogMancheId(mancheRow.id);
                          setLaunchDialogOpen(true);
                        }}
                      >
                        ▶
                      </button>
                      <button
                        type="button"
                        disabled={mi === 0}
                        title="Monter dans la liste"
                        aria-label="Monter dans la liste"
                        onClick={() => void onHostMancheMove(mancheRow.id, "up")}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={mi === snap.mancheScript.length - 1}
                        title="Descendre dans la liste"
                        aria-label="Descendre dans la liste"
                        onClick={() => void onHostMancheMove(mancheRow.id, "down")}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        title="Supprimer cette manche"
                        aria-label="Supprimer cette manche"
                        onClick={() => void onHostMancheRemove(mancheRow.id)}
                      >
                        🗑
                      </button>
                      {playing ? momentActions(false) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {manchePlaying ? null : momentActions(true)}
            {editorSession !== null ? (
              <QuestionEditor
                pack={editorSession.pack}
                saving={editorSaving}
                notices={editorSession.notices}
                onPack={(pack) => {
                  setEditorSession((prev) => (prev === null ? prev : { ...prev, pack }));
                }}
                onSave={() => void saveEditor()}
              />
            ) : null}
          </section>

          {importJob !== null ? (
            <PackPreviewMeasure pack={importJob.pack} onReady={onImportMeasured} />
          ) : null}

          <HostPartySettings
            partyId={pid ?? snap.id}
            snap={snap}
            onAutoOpen={(enabled) => void onHostBuzzAutoCueAdvance(enabled)}
            onQuizAuto={(enabled) => void onHostQuizAutoAllBuzzed(enabled)}
            onGrace={(ms) => onHostBuzzGraceWindowChange(ms)}
            onBuzzerSec={(sec) => onHostCountdownDurationChange(sec)}
            onReady={(enabled) => void onHostReadyCheckChange(enabled)}
            onReadyTimeout={(sec) => onHostReadyTimeoutChange(sec)}
            onNextSec={(sec) => onHostNextQuestionCountdownChange(sec)}
            onVerdict={(enabled) => void onHostVerdictSoundsToggle(enabled)}
            onCycleBuzz={() => void onCycleBuzzSoundMode()}
            onWinnerMode={(mode) => void onHostWinnerScreenModeChange(mode)}
            onPlayerAudio={(enabled) => void onHostPlayerAudioAllowed(enabled)}
          />

          {snap.liveRoundPausedAt != null ? <p className="bz-live-pause">Pause</p> : null}
          <div className="bz-host-controls">
            <button type="button" className="bz-primary" onClick={() => void onHostRoundStart()}>
              ▶ Lancer la manche
            </button>
            <button type="button" onClick={() => void onHostBuzzWindow(true)}>
              🔔 Ouvrir buzzer
            </button>
            <button
              type="button"
              title={snap.liveRoundPausedAt != null ? "Reprendre la manche" : "Geler l'écran et les comptes à rebours"}
              onClick={() => void onHostRoundPause()}
            >
              {snap.liveRoundPausedAt != null ? "▶ Reprendre" : "⏸ Pause"}
            </button>
            <button
              type="button"
              onClick={() => void onHostShowWinner()}
              disabled={snap.manchePodium != null}
              title={snap.manchePodium != null ? "Le podium est déjà affiché" : "Afficher le podium"}
            >
              🏆 Afficher gagnant
            </button>
          </div>
        </main>

        <aside className="bz-host-aside">
          <HostAsideBlock partyId={pid} blockId="preview" title="Aperçu diffusion">
            <BroadcastPreviewCard
              snap={snap}
              partyId={pid}
              hideHeading
              onChange={(patch) => void onHostBroadcastDisplay(patch)}
            />
          </HostAsideBlock>
          <HostAsideBlock
            partyId={pid}
            blockId="buzz"
            title="File de buzz"
            titleExtra={
              snap.buzzOrder.length > 0 ? (
                <span className="bz-pill bz-live">
                  <span className="bz-dot" />
                  live
                </span>
              ) : null
            }
          >
            {snap.buzzOrder.length === 0 ? (
              <p className="bz-muted" style={{ margin: 0, fontSize: 12 }}>
                Vide.
              </p>
            ) : (
              <ol className="bz-host-queue-list">
                {snap.buzzOrder.map((idBuzz2, ix) => {
                  const pw = snap.players.find((zz) => zz.id === idBuzz2);
                  const qRow = snap.buzzQuizQueueDetail?.[ix];
                  return (
                    <li key={`${idBuzz2}-${ix}`} className="bz-host-queue-item">
                      <span className="bz-rank">{ix + 1}</span>
                      <div className="bz-host-queue-main">
                        <div className="bz-host-queue-name-line">
                          <span className="bz-name">{pw?.displayName ?? idBuzz2}</span>
                          {pw?.teamId != null ? (
                            <span className="bz-host-team">éq. {pw.teamId}</span>
                          ) : null}
                        </div>
                        {qRow !== undefined && snap.gameBoard?.kind === "quiz" ? (
                          <div
                            className={`bz-host-qcm-pick ${
                              qRow.correct ? "bz-host-qcm-pick--good" : "bz-host-qcm-pick--bad"
                            }`}
                          >
                            <span className="bz-host-qcm-pick-letter">{qRow.letter}.</span>
                            <span className="bz-host-qcm-pick-text">{qRow.choiceLabel}</span>
                          </div>
                        ) : null}
                      </div>
                      <span className="bz-host-queue-actions">
                        <button
                          type="button"
                          className="bz-host-resolve-btn bz-host-resolve-btn--good"
                          title={`Bonne réponse — +${goodPts} point${goodPts === 1 ? "" : "s"}`}
                          onClick={() => void onHostBuzzResolve(idBuzz2, "good")}
                        >
                          Bon (+{goodPts})
                        </button>
                        <button
                          type="button"
                          className="bz-host-resolve-btn bz-host-resolve-btn--bad"
                          title="Mauvaise réponse — son « mauvais »"
                          onClick={() => void onHostBuzzResolve(idBuzz2, "bad")}
                        >
                          Mauvais
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </HostAsideBlock>

          <HostAsideBlock partyId={pid} blockId="scores" title="Scores">
            <ul className="bz-host-scores">
              {sortedPlayers.map((pl2, idx) => (
                <li key={pl2.id} className="bz-host-score-row">
                  <span className="bz-host-rank">{idx + 1}</span>
                  <span className="bz-host-name">
                    <ReadyListMark snap={snap} playerId={pl2.id} />
                    {pl2.displayName}
                    {pl2.teamId != null ? (
                      <span className="bz-host-team">éq. {pl2.teamId}</span>
                    ) : null}
                  </span>
                  <span className="bz-host-score-value">{pl2.score}</span>
                  <span className="bz-host-delta">
                    <input
                      value={deltaById[pl2.id] ?? ""}
                      placeholder="±"
                      onChange={(ev) =>
                        setDeltaById((m) => ({
                          ...m,
                          [pl2.id]: ev.target.value,
                        }))
                      }
                    />
                    <button
                      type="button"
                      onClick={() => void onDeltaScoreApply(pl2.id)}
                    >
                      OK
                    </button>
                    <button
                      type="button"
                      className="bz-host-kick-player-btn"
                      title="Retire la session de ce joueur"
                      aria-label={`Expulser ${pl2.displayName}`}
                      onClick={() => void onHostKickPlayerClick(pl2.id, pl2.displayName)}
                    >
                      Expulser
                    </button>
                  </span>
                </li>
              ))}
            </ul>
            {sortedPlayers.length >= 2 ? (
              <button
                type="button"
                className="bz-host-merge-players-btn"
                title="Réunit les deux inscriptions d’un joueur qui a perdu sa session"
                onClick={() => setMergePlayersOpen(true)}
              >
                Fusionner deux joueurs
              </button>
            ) : null}
            {mergePlayersOpen ? (
              <MergePlayersDialog
                players={sortedPlayers}
                teamsOn={snap.maxTeams !== null && snap.maxTeams >= 2}
                onCancel={() => setMergePlayersOpen(false)}
                onConfirm={(body) => void onHostMergePlayers(body)}
              />
            ) : null}
          </HostAsideBlock>

          <HostAsideBlock partyId={pid} blockId="chat" title="Chat">
            <div className="bz-chat">
            <ul className="bz-chat-list">
              {snap.chatTail.length === 0 ? (
                <li
                  className="bz-chat-row bz-muted"
                  style={{ fontSize: 12 }}
                >
                  Aucun message pour l'instant.
                </li>
              ) : (
                snap.chatTail.slice(-80).map((m) => (
                  <li key={m.id} className="bz-chat-row">
                    <strong>{m.displayName}</strong>
                    <span>{m.text}</span>
                  </li>
                ))
              )}
            </ul>
            <div className="bz-chat-input">
              <textarea
                rows={2}
                value={hostChat}
                placeholder="Message animateur…"
                onChange={(evh) => setHostChat(evh.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.shiftKey) return;
                  e.preventDefault();
                  void onHostChatSend(e.currentTarget.value);
                }}
              />
              <button
                type="button"
                onClick={() => void onHostChatSend()}
              >
                Publier
              </button>
            </div>
            </div>
          </HostAsideBlock>
        </aside>

        {addMancheOpen ? (
          <div
            role="presentation"
            className="bz-modal-overlay"
            onMouseDown={(evt) => {
              if (evt.target === evt.currentTarget) setAddMancheOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="add-manche-title"
              className="bz-modal-dialog"
              onMouseDown={(evt) => {
                evt.stopPropagation();
              }}
            >
              <h2 id="add-manche-title">Ajouter une manche au scénario</h2>
              <div className="bz-modal-tab-row bz-modal-tab-row--wrap">
                <button
                  type="button"
                  aria-pressed={addMancheFlavor === "pack"}
                  onClick={() => setAddMancheFlavor("pack")}
                  className="bz-modal-tab"
                >
                  Pack quiz
                </button>
                <button
                  type="button"
                  aria-pressed={addMancheFlavor === "youtube"}
                  onClick={() => setAddMancheFlavor("youtube")}
                  className="bz-modal-tab"
                >
                  Vidéo YouTube
                </button>
                <button
                  type="button"
                  aria-pressed={addMancheFlavor === "local_video"}
                  onClick={() => setAddMancheFlavor("local_video")}
                  className="bz-modal-tab"
                >
                  Vidéo locale
                </button>
              </div>

              {addMancheFlavor === "pack" ? (
                <>
                  <label style={{ display: "block", marginBottom: 10 }}>
                    Pack à ajouter
                    <select
                      style={{ display: "block", width: "100%", marginTop: 6 }}
                      value={
                        modalPackBasename !== "" &&
                        packsList.some((p2) => p2.basename === modalPackBasename)
                          ? modalPackBasename
                          : packsList[0]?.basename ?? ""
                      }
                      onChange={(ev2) => {
                        setModalPackBasename(ev2.target.value);
                        setModalPackRound("all");
                      }}
                    >
                      {packsList.map((pk) => (
                        <option key={pk.basename} value={pk.basename}>
                          {pk.title} ({pk.roundCount ?? 0} segments)
                        </option>
                      ))}
                    </select>
                  </label>
                  {(() => {
                    const pk =
                      packsList.find((p2) => p2.basename === modalPackBasename) ?? packsList[0];
                    const rounds = pk?.rounds ?? [];
                    if (rounds.length <= 1) return null;
                    return (
                      <label style={{ display: "block", marginBottom: 10 }}>
                        Manche du pack
                        <select
                          aria-label="Manche du pack"
                          style={{ display: "block", width: "100%", marginTop: 6 }}
                          value={modalPackRound === "all" ? "all" : String(modalPackRound)}
                          onChange={(event) =>
                            setModalPackRound(
                              event.target.value === "all" ? "all" : Number(event.target.value),
                            )
                          }
                        >
                          <option value="all">
                            Toutes ({rounds.length} manches ajoutées séparément)
                          </option>
                          {rounds.map((round, index) => (
                            <option key={index} value={String(index)}>
                              {mancheMeta("pack_quiz", round.gameKind).icon} {index + 1}. {round.title} (
                              {round.itemCount})
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })()}
                  {(() => {
                    const pk =
                      packsList.find((p2) => p2.basename === modalPackBasename) ?? packsList[0];
                    const rounds = pk?.rounds ?? [];
                    const chosen =
                      rounds.length <= 1 || modalPackRound === "all" ? rounds : [rounds[modalPackRound]];
                    const hasWords = chosen.some(
                      (r) =>
                        r?.gameKind === "lexicon_list" ||
                        r?.gameKind === "lexicon_chain" ||
                        r?.gameKind === "lexicon_bac",
                    );
                    const hasChain = chosen.some((r) => r?.gameKind === "lexicon_chain");
                    if (!hasWords) return null;
                    return (
                      <>
                        <label style={{ display: "block", marginBottom: 8 }}>
                          <input
                            type="checkbox"
                            checked={modalSpellingTolerance}
                            onChange={(event) => setModalSpellingTolerance(event.target.checked)}
                          />{" "}
                          Jeux de mots : petites fautes d&apos;orthographe tolérées (sinon orthographe exacte)
                        </label>
                        {hasChain ? (
                          <>
                            <label style={{ display: "block", marginBottom: 8 }}>
                              Patate chaude : secondes par tour{" "}
                              <input
                                type="number"
                                min={2}
                                max={60}
                                value={modalChainTurnSec}
                                style={{ width: 70 }}
                                onChange={(event) => setModalChainTurnSec(Number(event.target.value))}
                              />
                            </label>
                            <label style={{ display: "block", marginBottom: 8 }}>
                              <input
                                type="checkbox"
                                checked={modalChainAllowRetry}
                                onChange={(event) => setModalChainAllowRetry(event.target.checked)}
                              />{" "}
                              Droit à l&apos;erreur : une mauvaise réponse n&apos;élimine pas, le joueur réessaie
                              dans son temps (sinon une seule réponse par tour)
                            </label>
                          </>
                        ) : null}
                      </>
                    );
                  })()}
                  <label style={{ display: "block", marginBottom: 8 }}>
                    Mode QCM
                    <select
                      style={{ display: "block", width: "100%", marginTop: 6 }}
                      value={modalQuizMode}
                      onChange={(event) =>
                        setModalQuizMode(event.target.value === "speed" ? "speed" : "everyone")
                      }
                    >
                      <option value="speed">Rapidité</option>
                      <option value="everyone">Tout le monde répond</option>
                    </select>
                  </label>
                  {modalQuizMode === "everyone" ? (
                    <label style={{ display: "block", marginBottom: 8 }}>
                      <input
                        type="checkbox"
                        checked={modalSpeedBonus}
                        onChange={(event) => setModalSpeedBonus(event.target.checked)}
                      />{" "}
                      Bonus de rapidité (+1 pt)
                    </label>
                  ) : null}
                  <label style={{ display: "block", marginBottom: 8 }}>
                    Titre affiché (optionnel ; par défaut le titre du JSON)
                    <input
                      type="text"
                      style={{
                        display: "block",
                        width: "100%",
                        marginTop: 6,
                        boxSizing: "border-box",
                      }}
                      placeholder="Laisser vide pour reprendre le nom du JSON"
                      value={modalMancheTitle}
                      onChange={(ev2) => setModalMancheTitle(ev2.target.value)}
                    />
                  </label>
                </>
              ) : addMancheFlavor === "youtube" ? (
                <>
                  <label style={{ display: "block", marginBottom: 12 }}>
                    Titre dans la liste
                    <input
                      type="text"
                      style={{
                        display: "block",
                        width: "100%",
                        marginTop: 6,
                        boxSizing: "border-box",
                      }}
                      placeholder="Ex. Sponsor · clip d’introduction"
                      value={modalMancheTitle}
                      onChange={(ev2) => setModalMancheTitle(ev2.target.value)}
                    />
                  </label>
                  <label style={{ display: "block" }}>
                    URL YouTube complète (coller depuis le navigateur)
                    <input
                      type="url"
                      autoComplete="url"
                      style={{
                        display: "block",
                        width: "100%",
                        marginTop: 6,
                        boxSizing: "border-box",
                      }}
                      placeholder={"https://www.youtube.com/watch?v=…"}
                      value={modalSiteUrl}
                      onChange={(ev2) => setModalSiteUrl(ev2.target.value)}
                    />
                  </label>
                  <p className="bz-modal-embed-tip">
                    Lecture dans Buzzy via{" "}
                    <code className="bz-code">youtube-nocookie.com</code>. Une vidéo peut refuser tout lecteur externe si
                    l&apos;auteur désactive l&apos;intégration ou pose des restrictions d&apos;âge / géo / liste
                    privée — ce n&apos;est pas configurable côté Buzzy. Une extension anti-pub peut aussi afficher{" "}
                    <code className="bz-code">ERR_BLOCKED_BY_CLIENT</code> alors que la lecture reste audible.
                  </p>
                </>
              ) : (
                <>
                  <label style={{ display: "block", marginBottom: 12 }}>
                    Titre dans la liste
                    <input
                      type="text"
                      style={{
                        display: "block",
                        width: "100%",
                        marginTop: 6,
                        boxSizing: "border-box",
                      }}
                      placeholder="Ex. Bande annonce événement"
                      value={modalMancheTitle}
                      onChange={(ev2) => setModalMancheTitle(ev2.target.value)}
                    />
                  </label>
                  <label style={{ display: "block", marginBottom: 12 }}>
                    Fichier dans <code className="bz-code">games/video/</code>
                    <select
                      style={{ display: "block", width: "100%", marginTop: 6 }}
                      disabled={hostedVideoListLoading || hostedVideoFiles.length === 0}
                      value={
                        modalLocalVideoPick !== "" && hostedVideoFiles.some((v) => v.url === modalLocalVideoPick)
                          ? modalLocalVideoPick
                          : hostedVideoFiles[0]?.url ?? ""
                      }
                      onChange={(ev2) => setModalLocalVideoPick(ev2.target.value)}
                    >
                      {!hostedVideoListLoading && hostedVideoFiles.length === 0 ? (
                        <option value="">— Aucun fichier —</option>
                      ) : (
                        hostedVideoFiles.map((v) => (
                          <option key={v.url} value={v.url}>
                            {v.name}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                  {hostedVideoListLoading ? (
                    <p className="bz-modal-embed-tip">Chargement de la liste des vidéos…</p>
                  ) : hostedVideoFiles.length === 0 ? (
                    <p className="bz-modal-embed-tip">
                      Ajoute des fichiers <code className="bz-code">.mp4</code>, <code className="bz-code">.webm</code>,
                      etc. dans <code className="bz-code">games/video/</code>, puis recharge cette page ou rouvre cette
                      boîte.
                    </p>
                  ) : null}
                  {modalLocalVideoPick !== "" || hostedVideoFiles[0]?.url ? (
                    <div className="bz-modal-hosted-video-preview">
                      <p className="bz-modal-hosted-video-caption">Aperçu lecture locale</p>
                      <video
                        className="bz-modal-hosted-video-el"
                        controls
                        playsInline
                        preload="metadata"
                        src={(modalLocalVideoPick || hostedVideoFiles[0]?.url) ?? undefined}
                      />
                    </div>
                  ) : null}
                </>
              )}

              <div className="bz-modal-actions">
                <button
                  type="button"
                  onClick={() => {
                    setAddMancheOpen(false);
                    setModalMancheTitle("");
                    setModalSiteUrl("");
                    setModalLocalVideoPick("");
                  }}
                >
                  Annuler
                </button>
                <button type="button" className="bz-primary" onClick={() => void onHostMancheSubmitAdd()}>
                  Ajouter cette manche
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {importZipOpen ? (
          <div
            role="presentation"
            className="bz-modal-overlay"
            onMouseDown={(evt) => {
              if (evt.target === evt.currentTarget) setImportZipOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="import-zip-title"
              className="bz-modal-dialog"
              onMouseDown={(evt) => {
                evt.stopPropagation();
              }}
            >
              <h2 id="import-zip-title">Importer un pack (ZIP)</h2>
              <p style={{ marginBottom: 16, fontSize: 14 }}>
                Sélectionnez un fichier ZIP contenant un pack de jeu JSON et ses ressources (images, audio, vidéo).
                Le pack sera disponible pour cette session uniquement (non persisté au redémarrage).
              </p>
              <input
                type="file"
                accept=".zip"
                disabled={importZipUploading}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    void onImportZip(file);
                  }
                }}
              />
              {importZipError ? (
                <p style={{ color: "crimson", marginTop: 12 }}>{importZipError}</p>
              ) : null}
              {importZipUploading ? (
                <p style={{ marginTop: 12 }}>Import en cours…</p>
              ) : null}
              {importJob !== null ? (
                <p style={{ marginTop: 12 }}>Mesure de l'aperçu…</p>
              ) : null}
              <div className="bz-modal-actions" style={{ marginTop: 16 }}>
                <button
                  type="button"
                  disabled={importZipUploading || importJob !== null}
                  onClick={() => {
                    setImportZipOpen(false);
                    setImportZipError(null);
                  }}
                >
                  {importZipUploading || importJob !== null ? "Mesure en cours" : "Annuler"}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {launchDialogOpen && launchDialogMancheId !== null
          ? createPortal(
              // INCERTAIN: Design UI, 2026-10-22, fond sombre sur tout l'écran, dialogue centré « Comment lancer la manche ? », boutons « Mode normal » et « Mode autonome », à confirmer par Minipen
              <div
                role="presentation"
                className="bz-launch-overlay"
                onMouseDown={(evt) => {
                  if (evt.target === evt.currentTarget) setLaunchDialogOpen(false);
                }}
              >
                <div
                  ref={launchDialogRef}
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="launch-dialog-title"
                  tabIndex={-1}
                  className="bz-modal-dialog bz-launch-dialog"
                  onMouseDown={(evt) => {
                    evt.stopPropagation();
                  }}
                >
                  <h2 id="launch-dialog-title">Comment lancer la manche ?</h2>
                  <div className="bz-launch-cards">
                    <button
                      type="button"
                      className="bz-launch-card"
                      onClick={() => {
                        void onHostMancheLaunch(launchDialogMancheId, "normal", false);
                        setLaunchDialogOpen(false);
                      }}
                    >
                      <span className="bz-launch-icon" aria-hidden="true">▶</span>
                      <span className="bz-launch-card-title">Mode normal</span>
                    </button>
                    <button
                      type="button"
                      className="bz-launch-card bz-launch-card--auto"
                      onClick={() => {
                        void onHostMancheLaunch(launchDialogMancheId, "autonomous", false);
                        setLaunchDialogOpen(false);
                      }}
                    >
                      <span className="bz-launch-icon" aria-hidden="true">⚡</span>
                      <span className="bz-launch-card-title">Mode autonome</span>
                    </button>
                  </div>
                  <div className="bz-launch-footer">
                    <button type="button" className="bz-launch-cancel" onClick={() => setLaunchDialogOpen(false)}>
                      Annuler
                    </button>
                  </div>
                </div>
              </div>,
              document.querySelector(".bz-app") ?? document.body,
            )
          : null}
      </div>
      {teamViewToast ? (
        <div className="bz-team-view-toast" role="status">
          <p>Passer en vue par équipe ?</p>
          <div className="bz-team-view-toast-actions">
            <button
              type="button"
              className="bz-primary"
              onClick={() => {
                setTeamViewToast(false);
                void onHostBroadcastDisplay({ broadcastViewModeGlobal: "team" });
              }}
            >
              Oui
            </button>
            <button type="button" onClick={() => setTeamViewToast(false)}>
              Plus tard
            </button>
          </div>
        </div>
      ) : null}
    </Shell>
  );
}

/** * Host preview never shows the point modal or the §4.5 winner screen. */
function snapshotForBroadcastPreview(snap: PartySnapshot): PartySnapshot {
  const stripped: PartySnapshot = { ...snap, winnerDisplay: null, pointAward: null, manchePodium: undefined };
  const board = stripped.gameBoard;
  if (board === undefined || board === null) return stripped;
  if (board.kind === "quiz") {
    const { correctChoiceIndex: _correct, ...rest } = board;
    return { ...stripped, gameBoard: rest };
  }
  if (board.kind === "audio_blind") {
    const { revealTitle: _title, revealArtist: _artist, ...rest } = board;
    return { ...stripped, gameBoard: rest };
  }
  return stripped;
}

function BroadcastStandingBlock(props: {
  snap: PartySnapshot;
  showScores: boolean;
}): JSX.Element | null {
  const view = resolveBroadcastViewMode({
    maxTeams: props.snap.maxTeams,
    state: props.snap.state,
    activeMancheId: props.snap.activeMancheId,
    broadcastViewModeGlobal:
      props.snap.broadcastViewModeGlobal ??
      (props.snap.maxTeams !== null && props.snap.maxTeams >= 2 ? "team" : "individual"),
    mancheScript: props.snap.mancheScript,
  });
  const standing = buildBroadcastStanding({
    view,
    players: props.snap.players,
    teamScores: props.snap.teamScores ?? {},
  });
  if (standing.rows.length === 0 && standing.unteamed.length === 0) return null;
  return (
    <div className="bz-bc-standings">
      {standing.view === "individual" ? (
        <ol className="bz-bc-player-list">
          {standing.rows.map((row) => (
            <li key={row.key}>
              {row.avatarUrl !== null && row.avatarUrl !== "" ? (
                <AvatarFigure src={row.avatarUrl} sizePx={36} />
              ) : null}
              <span className="bz-bc-player-name">
                <ReadyListMark snap={props.snap} playerId={row.key} />
                {row.label}
              </span>
              <span className="bz-bc-player-value">
                {props.showScores ? row.score : frenchOrdinal(row.rank)}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <div className="bz-bc-teams">
          {standing.rows.map((row) => (
            <div key={row.key} className="bz-bc-team">
              <div className="bz-bc-team-label">{row.label}</div>
              <div className="bz-bc-team-value">
                {props.showScores ? row.score : frenchOrdinal(row.rank)}
              </div>
            </div>
          ))}
        </div>
      )}
      {standing.unteamed.length > 0 ? (
        <section className="bz-bc-unteamed">
          <h3>Sans équipe</h3>
          <ol className="bz-bc-player-list">
            {standing.unteamed.map((row) => (
              <li key={row.key}>
                {row.avatarUrl !== null && row.avatarUrl !== "" ? (
                  <AvatarFigure src={row.avatarUrl} sizePx={36} />
                ) : null}
                <span className="bz-bc-player-name">
                  <ReadyListMark snap={props.snap} playerId={row.key} />
                  {row.label}
                </span>
                <span className="bz-bc-player-value">
                  {props.showScores ? row.score : frenchOrdinal(row.rank)}
                </span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}

function BroadcastPreviewCard(props: {
  snap: PartySnapshot;
  partyId: string;
  hideHeading?: boolean;
  onChange: (patch: {
    broadcastShowRanking?: boolean;
    broadcastShowScores?: boolean;
    playerShowScores?: boolean;
    highlightBuzzWinner?: boolean;
    broadcastViewModeGlobal?: BroadcastViewMode;
  }) => void;
}): JSX.Element {
  const rankingOn = props.snap.broadcastShowRanking !== false;
  const scoresOn = props.snap.broadcastShowScores !== false;
  const playerScoresOn = props.snap.playerShowScores !== false;
  const highlightOn = props.snap.highlightBuzzWinner !== false;
  const teamsEnabled = props.snap.maxTeams !== null && props.snap.maxTeams >= 2;
  const globalView: BroadcastViewMode =
    props.snap.broadcastViewModeGlobal === "team" && teamsEnabled ? "team" : "individual";
  return (
    <section className="bz-projected-card" aria-label="Aperçu diffusion">
      {props.hideHeading ? null : <h2 className="bz-projected-title">Aperçu diffusion</h2>}
      <div className="bz-bc-preview-frame">
        <BroadcastSurface
          snap={snapshotForBroadcastPreview(props.snap)}
          partyId={props.partyId}
          mode="preview"
        />
        <span className="bz-bc-preview-mute" role="img" aria-label="Son coupé" title="Son coupé">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              fill="currentColor"
              d="M3 9v6h4l5 4V5L7 9H3zm13.5 3 2.2-2.2 1.3 1.3L17.8 13.3l2.2 2.2-1.3 1.3-2.2-2.2-2.2 2.2-1.3-1.3 2.2-2.2-2.2-2.2 1.3-1.3 2.2 2.2z"
            />
          </svg>
        </span>
      </div>
      <div className="bz-projected-panel" aria-label="Affichage projeté">
        <h3>Affichage projeté</h3>
        <label>
          <input
            type="checkbox"
            checked={rankingOn}
            onChange={(event) =>
              props.onChange({ broadcastShowRanking: event.target.checked })
            }
          />
          Afficher le classement
        </label>
        <label className={rankingOn ? undefined : "is-disabled"}>
          <input
            type="checkbox"
            checked={scoresOn}
            disabled={!rankingOn}
            onChange={(event) =>
              props.onChange({ broadcastShowScores: event.target.checked })
            }
          />
          Scores sur le grand écran
        </label>
        <label>
          <input
            type="checkbox"
            checked={playerScoresOn}
            onChange={(event) => props.onChange({ playerShowScores: event.target.checked })}
          />
          Scores côté joueurs
        </label>
        <div className="bz-projected-views">
          <button
            type="button"
            aria-pressed={globalView === "individual"}
            onClick={() => props.onChange({ broadcastViewModeGlobal: "individual" })}
          >
            Vue individuelle
          </button>
          {teamsEnabled ? (
            <button
              type="button"
              aria-pressed={globalView === "team"}
              onClick={() => props.onChange({ broadcastViewModeGlobal: "team" })}
            >
              Vue par équipe
            </button>
          ) : null}
        </div>
        <label>
          <input
            type="checkbox"
            checked={highlightOn}
            onChange={(event) =>
              props.onChange({ highlightBuzzWinner: event.target.checked })
            }
          />
          Mettre en avant le gagnant du buzz
        </label>
      </div>
    </section>
  );
}

/** * Full-screen spectator view (same payload as joueurs socket); no JWT — party id in URL only. */
function Broadcast(): JSX.Element {
  const { partyId } = useParams<{ partyId: string }>();
  const pid = canonicalPartyIdFromRoute(partyId);
  const [snap, setSnap] = useState<PartySnapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tutorialGameKind, setTutorialGameKind] = useState<string | null>(null);
  const [tutorialCanSkip, setTutorialCanSkip] = useState(false);
  /**
   * * Nobody touches the projected screen: its tutorial closes by itself after 30 s, or as soon as a
   *   « Le plus de mots » timer starts (it hid the whole manche, reveal included).
   */
  const broadcastLexiconPhase =
    snap?.gameBoard?.kind === "lexicon_list" ||
    snap?.gameBoard?.kind === "lexicon_chain" ||
    snap?.gameBoard?.kind === "lexicon_bac"
      ? snap.gameBoard.phase
      : null;
  useEffect(() => {
    if (tutorialGameKind === null) return undefined;
    const close = (): void => {
      markTutorialSeen(persistentBucket(), "broadcast", pid, tutorialGameKind);
      setTutorialGameKind(null);
    };
    if (broadcastLexiconPhase !== null && broadcastLexiconPhase !== "ready") {
      close();
      return undefined;
    }
    const t = window.setTimeout(close, 30_000);
    return () => window.clearTimeout(t);
  }, [tutorialGameKind, broadcastLexiconPhase, pid]);
  const [showHostReturn, setShowHostReturn] = useState(false);

  useEffect(() => {
    if (!pid || typeof localStorage === "undefined") {
      setShowHostReturn(false);
      return;
    }
    migrateHostTokenStorage();
    setShowHostReturn(shouldShowHostReturnLink(readHostToken(localStorage, pid)));
  }, [pid]);

  useEffect(() => {
    if (!pid) return undefined;
    let cancelled = false;

    void fetchJson<PartySnapshot>(`/api/parties/${encodeURIComponent(pid)}`)
      .then((s) => {
        if (!cancelled) {
          setSnap(s);
          setErr(null);
        }
      })
      .catch((e) => {
        if (!cancelled) setErr(String(e));
      });

    const s: Socket = io({
      path: SOCKET_PATH,
      transports: ["websocket", "polling"],
      auth: { partyId: pid, role: "broadcast" },
    });

    const onSnap = (p: PartySnapshot): void => {
      if (!cancelled) {
        setSnap((prev) => newestSnapshot(prev, p));
        setErr(null);
      }
    };
    refreshSnapshotOnConnect(s, pid, undefined, onSnap);
    const onAnswerFx = (payload: { url: string }): void => {
      playSfxUrl(payload.url);
    };
    const onTutorial = (payload: { gameKind?: string; canSkip?: boolean }): void => {
      if (cancelled || typeof payload.gameKind !== "string") return;
      if (readSeenTutorials(persistentBucket(), "broadcast", pid).has(payload.gameKind)) return;
      setTutorialGameKind(payload.gameKind);
      setTutorialCanSkip(payload.canSkip === true);
    };
    const onTerminated = (): void => {
      if (typeof localStorage !== "undefined") forgetHostToken(localStorage, pid);
      if (typeof sessionStorage !== "undefined") forgetLegacyHostToken(sessionStorage, pid);
      setShowHostReturn(false);
    };
    s.on("party:patch", onSnap);
    s.on("party:answer_fx", onAnswerFx);
    s.on("party:tutorial", onTutorial);
    s.on("party:terminated", onTerminated);

    return (): void => {
      cancelled = true;
      s.off("party:patch", onSnap);
      s.off("party:answer_fx", onAnswerFx);
      s.off("party:tutorial", onTutorial);
      s.off("party:terminated", onTerminated);
      s.disconnect();
    };
  }, [pid]);

  if (!pid) return <Navigate to="/" replace />;

  if (snap === null) {
    return (
      <div className="bz-broadcast">
        <div className={err === null ? "bz-bc-loading" : "bz-bc-error"}>
          {err === null ? "Connexion à la partie…" : "Partie introuvable."}
        </div>
      </div>
    );
  }

  return (
    <VisibleErrorBoundary>
    <BroadcastSurface
      snap={snap}
      partyId={pid}
      mode="live"
      showHostReturn={showHostReturn}
      tutorial={
        tutorialGameKind === null
          ? null
          : {
              gameKind: tutorialGameKind,
              canSkip: tutorialCanSkip,
              onClose: () => {
                markTutorialSeen(persistentBucket(), "broadcast", pid, tutorialGameKind);
                setTutorialGameKind(null);
              },
            }
      }
    />
    {typeof snap.activeGameKind === "string" && tutorialGameKind === null ? (
      <TutorialHelpButton
        onOpen={() => {
          setTutorialGameKind(snap.activeGameKind ?? null);
          setTutorialCanSkip(true);
        }}
      />
    ) : null}
    </VisibleErrorBoundary>
  );
}

function BroadcastSurface(props: {
  snap: PartySnapshot;
  partyId: string;
  mode: "live" | "preview";
  showHostReturn?: boolean;
  tutorial?: {
    gameKind: string;
    canSkip: boolean;
    onClose: () => void;
    onDismiss?: () => void;
  } | null;
}): JSX.Element {
  const { snap, partyId, mode } = props;
  const preview = mode === "preview";
  const pauseStartedAt =
    typeof snap.nextQuestionCountdownStartedAt === "number" ? snap.nextQuestionCountdownStartedAt : null;
  const livePausedAt = typeof snap.liveRoundPausedAt === "number" ? snap.liveRoundPausedAt : null;
  const countdownNow = useServerCountdownNow(pauseStartedAt ?? snap.countdownStartedAt ?? null, livePausedAt);
  const gapSec = appliedNextQuestionSec(snap);
  const buzzerSec = appliedBuzzerCountdownSec(snap);
  const joinUrl = `${window.location.origin}${BASE_PATH}/join?code=${encodeURIComponent(snap.joinCode)}`;
  const board = snap.gameBoard ?? null;
  const quizBoard = board !== null && board.kind === "quiz" ? board : null;
  const videoBoard = board !== null && board.kind === "video" ? board : null;
  const showRanking = snap.broadcastShowRanking !== false;
  const showScores = snap.broadcastShowScores !== false;
  const highlightOn = snap.highlightBuzzWinner !== false;
  const winnerPlayer =
    typeof snap.decidedBuzzWinnerId === "string"
      ? snap.players.find((player) => player.id === snap.decidedBuzzWinnerId)
      : undefined;
  const showBuzzWinner = highlightOn && winnerPlayer !== undefined;
  const gapMs = visibleBuzzGapMs(highlightOn, snap.buzzTimeGapMs);
  const podiumLive = !preview && snap.state === "round_active" && snap.manchePodium != null ? snap.manchePodium : null;

  return (
    <div
      className={[
        "bz-broadcast",
        preview ? "bz-broadcast--preview" : "",
        podiumLive !== null ? "bz-broadcast--podium" : "",
        snap.state === "round_active" && showRanking && podiumLive === null ? "bz-broadcast--with-sidebar" : "",
      ]
        .filter((part) => part !== "")
        .join(" ")}
    >
      {preview || props.showHostReturn !== true ? null : (
        <button
          type="button"
          className="bz-bc-exit"
          onClick={() => {
            window.open(withBase(hostAdminPath(partyId)), "_blank", "noopener,noreferrer");
          }}
        >
          ← retour tableau
        </button>
      )}

      <header className="bz-bc-header">
        <span className="bz-logo" style={{ fontSize: 36 }}>
          <span>buzzy</span>
          <span className="bz-logo-dot" />
        </span>
        <div className="bz-bc-header-right">
          <span
            className={`bz-pill ${snap.state === "round_active" ? "bz-live" : ""}`}
          >
            {snap.state === "round_active" ? <span className="bz-dot" /> : null}
            {snap.state}
          </span>
          <span className="bz-bc-code-chip">{snap.joinCode}</span>
          <div className="bz-bc-qr">
            <QRCodeSVG value={joinUrl} size={preview ? 48 : 96} level="M" />
          </div>
        </div>
      </header>

      <main className="bz-bc-stage">
        {livePausedAt !== null ? <p className="bz-live-pause">Pause</p> : null}
        {podiumLive !== null ? (
          <ManchePodiumView podium={podiumLive} surface="broadcast" />
        ) : (
        <>
        {showBuzzWinner && winnerPlayer !== undefined ? (
          <div className="bz-bc-buzz-winner">
            <span className="bz-bc-buzz-winner-kicker">Gagnant du buzz</span>
            <strong>{winnerPlayer.displayName}</strong>
            {gapMs !== null ? <span>Écart 1er/2e : {gapMs} ms</span> : null}
          </div>
        ) : null}

        {/* INCERTAIN: Design UI, 2026-10-21, la diffusion garde la notification de point, à confirmer par Minipen. Le clic qui ferme est décidé pour le joueur ; le même clic sur la diffusion reste ouvert (CA-47). */}
        {!preview && snap.pointAward != null && pauseStartedAt !== null && gapSec > 0 ? (
          <PointAwardModal
            award={snap.pointAward}
            startedAt={pauseStartedAt}
            durationSec={gapSec}
            nowMs={countdownNow}
            closeAfterMs={BROADCAST_POINT_MODAL_CLOSE_MS}
            variant="broadcast"
            dismissed={false}
          />
        ) : null}

        {readyPhaseOnScreen(snap) ? (
          <p className="bz-bc-ready-count">
            {readyStatusLabel(snap.readyPlayers?.length ?? 0, snap.players.length, "summary")}
          </p>
        ) : null}

        {snap.quizIntermission != null ? <QuizIntermissionPanel intermission={snap.quizIntermission} /> : null}

        {/* INCERTAIN: the broadcast screen still shows the pre-buzzer countdown as large digits, in addition to the player button. */}
        {snap.state === "round_active" &&
        snap.countdownStartedAt !== null &&
        !snap.buzzWindowOpen &&
        buzzerSec > 0 ? (
          <CountdownDisplay
            countdownStartedAt={snap.countdownStartedAt}
            durationSec={buzzerSec}
            frozenAt={livePausedAt}
            onComplete={() => {
              /* * Countdown completes when server opens buzz; no client action needed. */
            }}
          />
        ) : null}

        {snap.state === "lobby" ? (
          <div className="bz-bc-lobby">
            <div>
              <span className="bz-eyebrow" style={{ fontSize: 18 }}>
                scanne · rejoins · joue
              </span>
              <h1 className="bz-bc-lobby-title">Buzzy.</h1>
              <p className="bz-bc-lobby-sub">
                {snap.players.length === 0
                  ? "En attente des joueurs."
                  : `${snap.players.length} joueur${snap.players.length === 1 ? "" : "s"} déjà dans le lobby.`}
              </p>
              <div className="bz-bc-lobby-code">{snap.joinCode}</div>
            </div>
            <div className="bz-bc-lobby-qr">
              <QRCodeSVG value={joinUrl} size={preview ? 96 : 320} level="M" includeMargin />
            </div>
          </div>
        ) : null}

        <QuestionCountdownFrame
          startedAt={snap.state === "round_active" && gapSec > 0 ? pauseStartedAt : null}
          durationSec={gapSec}
          nowMs={countdownNow}
          variant="broadcast"
        >
        {snap.state === "round_active" && board !== null && board.kind === "ready_hold" ? (
          <>
            <div className="bz-bc-meta">
              Question {board.questionNumberHuman} / {board.questionCount} · en préparation
            </div>
            <h1 className="bz-bc-prompt">{board.tagline}</h1>
          </>
        ) : null}

        {snap.state === "round_active" && quizBoard !== null && snap.quizIntermission == null ? (
          <>
            <div className="bz-bc-meta">
              Manche {quizBoard.roundNumberHuman} · Question{" "}
              {quizBoard.questionIndexInRound + 1} · +{quizBoard.points}{" "}
              {quizBoard.points === 1 ? "pt" : "pts"}
            </div>
            {typeof quizBoard.imageUrl === "string" && quizBoard.imageUrl.trim() !== "" ? (
              <QuizIllustration imageUrl={quizBoard.imageUrl} variant="broadcast" />
            ) : null}
            <h1 className="bz-bc-prompt">{quizBoard.prompt}</h1>
            <ol className="bz-bc-choices" data-count={quizBoard.choices.length}>
              {quizBoard.choices.map((c, i) => {
                const counts = quizBoard.choiceCounts;
                const total = (counts ?? []).reduce((sum, count) => sum + (count > 0 ? count : 0), 0);
                const correct =
                  counts != null &&
                  typeof quizBoard.correctChoiceIndex === "number" &&
                  quizBoard.correctChoiceIndex === i;
                return (
                  <li
                    key={`${quizBoard.roundIndex}-${quizBoard.questionIndexInRound}-${i}`}
                    className={correct ? "bz-bc-choice bz-choice--correct" : "bz-bc-choice"}
                  >
                    <span className="bz-bc-choice-letter">{String.fromCharCode(65 + i)}</span>
                    <span className="bz-bc-choice-text">{c}</span>
                    {correct ? <span className="bz-choice-check">✓</span> : null}
                    {counts ? (
                      <span className="bz-choice-votes">{quizChoiceVoteLabel(counts[i] ?? 0, total)}</span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </>
        ) : null}

        {snap.state === "round_active" && videoBoard !== null ? (
          <>
            <div className="bz-bc-meta">
              Manche {videoBoard.roundNumberHuman} — {videoBoard.roundTitle}
            </div>
            <video
              key={videoBoard.replaySerial}
              autoPlay={!preview}
              controls={!preview}
              muted={preview}
              playsInline
              preload="auto"
              className="bz-bc-video"
              src={videoBoard.videoUrl}
            >
              Lecture vidéo non supportée par ce navigateur.
            </video>
          </>
        ) : null}

        {snap.state === "round_active" &&
        board !== null &&
        board.kind !== "quiz" &&
        board.kind !== "video" ? (
          <GameBoardPanel
            board={board}
            partyState={snap.state}
            revealCorrect={false}
            lexicon={{ audience: "broadcast", partyId, players: snap.players, snapshotUpdatedAt: snap.updatedAt, preview }}
            allowBlindPlaybackOnClients={!preview && snap.allowPlayerAudioControl === true}
            silentPreview={preview}
          />
        ) : null}

        {snap.state === "round_active" && board === null ? (
          <div className="bz-bc-meta">
            En attente — l'animateur doit charger un pack quiz.
          </div>
        ) : null}
        </QuestionCountdownFrame>

        {snap.state === "between_rounds" || snap.state === "ended" ? (
          <div className="bz-bc-end">
            <h1>{snap.state === "ended" ? "Bravo." : "Pause."}</h1>
            {showRanking ? <BroadcastStandingBlock snap={snap} showScores={showScores} /> : null}
          </div>
        ) : null}
        </>
        )}
      </main>

      {snap.state === "round_active" && showRanking && podiumLive === null ? (
        <footer className="bz-bc-footer">
          <div className="bz-bc-queue">
            <h3>
              {snap.buzzOrder.length > 0
                ? "File de buzz"
                : snap.buzzWindowOpen
                  ? "Buzzer ouvert · personne n'a buzzé"
                  : "Buzzer fermé"}
            </h3>
            {snap.buzzOrder.length > 0 ? (
              <ol className={highlightOn ? "bz-bc-queue-list" : "bz-bc-queue-list bz-bc-queue-list--plain"}>
                {snap.buzzOrder.slice(0, 3).map((idBuzz, idx) => {
                  const pl = snap.players.find((p) => p.id === idBuzz);
                  const isWinner = showBuzzWinner && idBuzz === snap.decidedBuzzWinnerId;
                  return (
                    <li key={`${idBuzz}-${idx}`} className={isWinner ? "bz-bc-queue-winner" : undefined}>
                      <span className="bz-bc-queue-rank">{idx + 1}</span>
                      <span className="bz-bc-queue-name">
                        {pl?.displayName ?? idBuzz}
                      </span>
                    </li>
                  );
                })}
              </ol>
            ) : null}
          </div>
          <BroadcastStandingBlock snap={snap} showScores={showScores} />
        </footer>
      ) : null}
      {!preview && props.tutorial ? (
        <TutorialOverlay
          gameKind={props.tutorial.gameKind}
          canSkip={props.tutorial.canSkip}
          onClose={props.tutorial.onClose}
          onDismiss={props.tutorial.onDismiss}
        />
      ) : null}
    </div>
  );
}

/**
 * * « Nouvelle version disponible » : a tab opened before a deploy keeps the old code until it
 *   reloads. Checks the served build on load, every 2 minutes and when the tab comes back.
 */
function NewVersionBanner(): JSX.Element | null {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const running = buildIdFromScriptSources(
      [...document.querySelectorAll<HTMLScriptElement>("script[src]")].map((script) => script.src),
    );
    if (running === null) return undefined;
    let stopped = false;
    const check = (): void => {
      void fetchJson<{ clientBuild?: string | null }>("/api/version")
        .then((res) => {
          if (!stopped && isNewBuildAvailable(running, res.clientBuild ?? null)) setAvailable(true);
        })
        .catch(() => {
          /* * Offline or server restarting: try again on the next tick. */
        });
    };
    check();
    const timer = window.setInterval(check, 120_000);
    const onVisible = (): void => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return (): void => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  if (!available) return null;
  return (
    <div
      role="status"
      className="bz-new-version-banner"
      style={{
        position: "fixed",
        top: 8,
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "8px 14px",
        borderRadius: 10,
        background: "#ffc928",
        color: "#14110a",
        fontWeight: 700,
        boxShadow: "0 4px 18px rgba(0, 0, 0, 0.45)",
      }}
    >
      Nouvelle version du site disponible.
      <button type="button" onClick={() => window.location.reload()}>
        Recharger
      </button>
    </div>
  );
}

export default function App(): JSX.Element {
  return (
    <VisibleErrorBoundary>
    <NewVersionBanner />
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/join" element={<Join />} />
      <Route path="/create" element={<Create />} />
      <Route path="/party/:partyId/play" element={<Play />} />
      <Route path="/party/:partyId/admin" element={<Admin />} />
      <Route path="/party/:partyId/broadcast" element={<Broadcast />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </VisibleErrorBoundary>
  );
}

