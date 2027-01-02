/**
 * * Patate chaude (`lexicon_chain`, cahier des charges §4.11, règles de Minipen du 02/01/2027).
 *   Player: types in turn; a word sent before one's turn waits and leaves at the start of the turn.
 *   Host: starts the game. Broadcast: whose turn, timer, said words, eliminated players.
 */

import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import { withBase } from "./paths";

export interface LexiconChainBoardView {
  kind: "lexicon_chain";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  prompt: string;
  lexiconTitle: string;
  phase: "ready" | "playing" | "over";
  turnSec: number;
  allowRetry: boolean;
  spellingTolerance: boolean;
  totalValid: number;
  remaining: number;
  order: string[];
  alive: string[];
  eliminated: Array<{ playerId: string; reason: "timeout" | "wrong" }>;
  currentPlayerId: string | null;
  turnStartedAt: number | null;
  turnEndsAt: number | null;
  turnSerial: number;
  said: Array<{ label: string; playerId: string }>;
  lastAttempt: {
    playerId: string;
    raw: string;
    outcome: "accepted" | "rejected" | "eliminated";
    reason?: "off_criteria" | "unknown" | "already_said";
    label?: string;
  } | null;
  winners: string[];
  exhausted: boolean;
  points: Array<{ playerId: string; points: number }>;
}

export interface ChainBoardContext {
  audience: "player" | "host" | "broadcast";
  partyId: string;
  players: ReadonlyArray<{ id: string; displayName: string }>;
  snapshotUpdatedAt?: number;
  playerJwt?: string;
  playerId?: string | null;
  hostBearer?: string;
  hostBasePath?: string;
  onHostSnapshot?: (snapshot: unknown) => void;
  preview?: boolean;
}

const REASON: Record<NonNullable<LexiconChainBoardView["lastAttempt"]>["reason"] & string, string> = {
  off_criteria: "pas dans la catégorie",
  unknown: "mot inconnu",
  already_said: "déjà dit",
};

function apiMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  try {
    const body = JSON.parse(text) as { message?: string; error?: string };
    return body.message ?? body.error ?? text;
  } catch {
    return text;
  }
}

async function call<T>(path: string, init: RequestInit & { bearer?: string }): Promise<T> {
  const res = await fetch(withBase(path), {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || `${res.status}`);
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

/** * Tenths of seconds left in the current turn, corrected by the server clock offset. */
function useTurnLeft(endsAt: number | null, snapshotUpdatedAt: number | undefined): number | null {
  const offset = useRef(0);
  useEffect(() => {
    if (typeof snapshotUpdatedAt === "number") offset.current = snapshotUpdatedAt - Date.now();
  }, [snapshotUpdatedAt]);
  const compute = useCallback(
    () => (endsAt === null ? null : Math.max(0, (endsAt - (Date.now() + offset.current)) / 1000)),
    [endsAt],
  );
  const [left, setLeft] = useState<number | null>(compute);
  useEffect(() => {
    setLeft(compute());
    if (endsAt === null) return undefined;
    const t = window.setInterval(() => setLeft(compute()), 100);
    return () => window.clearInterval(t);
  }, [endsAt, compute]);
  return left;
}

function TimerBar(props: { left: number | null; total: number }): JSX.Element | null {
  if (props.left === null) return null;
  const pct = Math.max(0, Math.min(100, (props.left / props.total) * 100));
  return (
    <div className="bz-chain-timer" aria-label={`${props.left.toFixed(1)} secondes`}>
      <div className={pct < 35 ? "bz-chain-timer-fill bz-chain-timer-fill--hot" : "bz-chain-timer-fill"} style={{ width: `${pct}%` }} />
      <span>{props.left.toFixed(1)} s</span>
    </div>
  );
}

function Head(props: { board: LexiconChainBoardView; big?: boolean }): JSX.Element {
  const b = props.board;
  return (
    <div className="bz-lex-head">
      <p className="bz-lex-kicker">
        🥔 Patate chaude · {b.lexiconTitle} · Manche {b.roundNumberHuman}
      </p>
      <h2 className={props.big ? "bz-lex-prompt bz-lex-prompt--big" : "bz-lex-prompt"}>{b.prompt}</h2>
      <p className="bz-lex-rules">
        {b.turnSec} s par tour · {b.allowRetry ? "droit à l'erreur" : "une seule réponse par tour"} ·{" "}
        {b.spellingTolerance ? "petites fautes tolérées" : "orthographe exacte"} · encore {b.remaining} réponse
        {b.remaining > 1 ? "s" : ""} possible{b.remaining > 1 ? "s" : ""}
      </p>
    </div>
  );
}

function Lineup(props: { board: LexiconChainBoardView; names: Map<string, string>; me?: string | null }): JSX.Element {
  const b = props.board;
  const out = new Set(b.eliminated.map((e) => e.playerId));
  return (
    <ol className="bz-chain-lineup" aria-label="Ordre de passage">
      {b.order.map((id) => (
        <li
          key={id}
          className={[
            "bz-chain-player",
            id === b.currentPlayerId ? "bz-chain-player--turn" : "",
            out.has(id) ? "bz-chain-player--out" : "",
            id === props.me ? "bz-chain-player--me" : "",
          ].join(" ")}
        >
          {props.names.get(id) ?? "?"}
          {out.has(id) ? " ✗" : ""}
        </li>
      ))}
    </ol>
  );
}

function Said(props: { board: LexiconChainBoardView; names: Map<string, string> }): JSX.Element | null {
  if (props.board.said.length === 0) return null;
  const list = [...props.board.said].reverse();
  return (
    <ul className="bz-lex-chips bz-chain-said" aria-label="Mots déjà dits">
      {list.map((w, i) => (
        <li key={`${w.label}-${i}`} className={i === 0 ? "bz-lex-chip bz-lex-chip--solo" : "bz-lex-chip"} title={props.names.get(w.playerId)}>
          {w.label}
        </li>
      ))}
    </ul>
  );
}

function Over(props: { board: LexiconChainBoardView; names: Map<string, string> }): JSX.Element | null {
  const b = props.board;
  if (b.phase !== "over") return null;
  const winners = b.winners.map((w) => props.names.get(w) ?? "?");
  const pts = [...b.points].sort((a, c) => c.points - a.points);
  return (
    <div className="bz-lex-reveal">
      <p className="bz-lex-total">
        {winners.length === 0 ? "Personne ne gagne" : winners.length === 1 ? `🏆 ${winners[0]} gagne !` : `🏆 Victoire partagée : ${winners.join(", ")}`}
      </p>
      {b.exhausted ? <p className="bz-muted">Toutes les réponses ont été données !</p> : null}
      <ol className="bz-lex-ranking">
        {pts.map((p) => (
          <li key={p.playerId}>
            <span>{props.names.get(p.playerId) ?? "?"}</span>
            <strong>+{p.points}</strong>
          </li>
        ))}
      </ol>
    </div>
  );
}

function PlayerView(props: { board: LexiconChainBoardView; ctx: ChainBoardContext }): JSX.Element {
  const { board, ctx } = props;
  const names = new Map(ctx.players.map((p) => [p.id, p.displayName]));
  const me = ctx.playerId ?? null;
  const myTurn = board.phase === "playing" && board.currentPlayerId === me;
  const alive = me !== null && board.alive.includes(me);
  const inGame = me !== null && board.order.includes(me);
  const left = useTurnLeft(board.phase === "playing" ? board.turnEndsAt : null, ctx.snapshotUpdatedAt);
  const [text, setText] = useState("");
  const [queued, setQueued] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const sentForTurn = useRef<number>(-1);

  const send = useCallback(
    async (word: string): Promise<void> => {
      if (!ctx.playerJwt) return;
      setFeedback(null);
      try {
        const r = await call<{ attempt: NonNullable<LexiconChainBoardView["lastAttempt"]> }>(
          `/api/parties/${encodeURIComponent(ctx.partyId)}/me/lexicon/chain-word`,
          { method: "POST", bearer: ctx.playerJwt, body: JSON.stringify({ text: word }) },
        );
        const a = r.attempt;
        if (a.outcome === "accepted") setFeedback(`✓ ${a.label ?? word}`);
        else if (a.outcome === "rejected") setFeedback(`« ${word} » : ${REASON[a.reason ?? "unknown"]}, réessaie !`);
        else setFeedback(`« ${word} » : ${REASON[a.reason ?? "unknown"]}. Éliminé !`);
      } catch (e) {
        setFeedback(apiMessage(e));
      }
      inputRef.current?.focus();
    },
    [ctx.partyId, ctx.playerJwt],
  );

  // * Start of my turn: vibrate, and send the word prepared in advance, once per turn.
  useEffect(() => {
    if (!myTurn) return;
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") navigator.vibrate(150);
    inputRef.current?.focus();
    if (queued !== null && sentForTurn.current !== board.turnSerial) {
      sentForTurn.current = board.turnSerial;
      const w = queued;
      setQueued(null);
      void send(w);
    }
  }, [myTurn, board.turnSerial, queued, send]);

  const submit = (): void => {
    const w = text.trim();
    if (w === "") return;
    setText("");
    if (myTurn) {
      sentForTurn.current = board.turnSerial;
      void send(w);
    } else {
      setQueued(w);
    }
  };

  const others = board.lastAttempt && board.lastAttempt.playerId !== me ? board.lastAttempt : null;
  return (
    <section className={myTurn ? "bz-board bz-lex bz-chain bz-chain--myturn" : "bz-board bz-lex bz-chain"}>
      <Head board={board} />
      {board.phase === "ready" ? <p className="bz-lex-wait">Prépare-toi : l&apos;animateur va lancer la patate.</p> : null}
      {board.phase === "playing" ? (
        <>
          <p className="bz-chain-status">
            {!inGame
              ? `Partie en cours : tu regardes. Tour de ${names.get(board.currentPlayerId ?? "") ?? "?"}.`
              : !alive
                ? "Tu es éliminé. Regarde la fin !"
                : myTurn
                  ? "À toi !"
                  : `Tour de ${names.get(board.currentPlayerId ?? "") ?? "?"}`}
          </p>
          <TimerBar left={left} total={board.turnSec} />
          {alive ? (
            <form
              className="bz-lex-form"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <input
                ref={inputRef}
                type="text"
                enterKeyHint="send"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={60}
                value={text}
                aria-label="Ton mot"
                placeholder={myTurn ? "Vite, un mot !" : "Prépare ton mot…"}
                onChange={(e) => setText(e.target.value)}
              />
              <button type="submit" className="bz-primary">
                {myTurn ? "Envoyer" : "Préparer"}
              </button>
            </form>
          ) : null}
          {queued !== null ? (
            <p className="bz-chain-queued">
              Prêt à partir dès ton tour : « {queued} »{" "}
              <button type="button" onClick={() => setQueued(null)}>
                Annuler
              </button>
            </p>
          ) : null}
        </>
      ) : null}
      {feedback !== null ? <p className="bz-chain-feedback">{feedback}</p> : null}
      {others && board.phase === "playing" ? (
        <p className="bz-muted">
          {names.get(others.playerId) ?? "?"} :{" "}
          {others.outcome === "accepted"
            ? `« ${others.label ?? others.raw} » ✓`
            : others.raw === ""
              ? "temps écoulé, éliminé"
              : `« ${others.raw} » ✗ ${REASON[others.reason ?? "unknown"]}`}
        </p>
      ) : null}
      <Over board={board} names={names} />
      <Lineup board={board} names={names} me={me} />
      <Said board={board} names={names} />
    </section>
  );
}

function SharedView(props: { board: LexiconChainBoardView; ctx: ChainBoardContext }): JSX.Element {
  const { board, ctx } = props;
  const names = new Map(ctx.players.map((p) => [p.id, p.displayName]));
  const left = useTurnLeft(board.phase === "playing" ? board.turnEndsAt : null, ctx.snapshotUpdatedAt);
  const [err, setErr] = useState<string | null>(null);
  const host = ctx.audience === "host";
  const last = board.lastAttempt;
  return (
    <section className={host ? "bz-board bz-lex bz-chain bz-chain--host" : "bz-board bz-lex bz-chain bz-chain--broadcast"}>
      <Head board={board} big={!host && ctx.preview !== true} />
      {board.phase === "ready" && host ? (
        <button
          type="button"
          className="bz-primary bz-lex-action bz-lex-action--go"
          disabled={ctx.players.length < 2}
          onClick={() => {
            setErr(null);
            void call<unknown>(`${ctx.hostBasePath ?? ""}/host/lexicon/chain-start`, { method: "POST", bearer: ctx.hostBearer, body: "{}" })
              .then((snap) => ctx.onHostSnapshot?.(snap))
              .catch((e: unknown) => setErr(apiMessage(e)));
          }}
        >
          🥔 Lancer la patate ({ctx.players.length} joueurs)
        </button>
      ) : null}
      {board.phase === "ready" && !host ? <p className="bz-lex-wait">Préparez vos téléphones…</p> : null}
      {err !== null ? <p className="bz-lex-error">{err}</p> : null}
      {board.phase === "playing" ? (
        <>
          <p className="bz-chain-status bz-chain-status--big">🥔 {names.get(board.currentPlayerId ?? "") ?? "?"}</p>
          <TimerBar left={left} total={board.turnSec} />
          {last ? (
            <p className="bz-chain-last">
              {names.get(last.playerId) ?? "?"} :{" "}
              {last.outcome === "accepted"
                ? `« ${last.label ?? last.raw} » ✓`
                : last.raw === ""
                  ? "temps écoulé, éliminé !"
                  : `« ${last.raw} » ✗ ${REASON[last.reason ?? "unknown"]}${last.outcome === "eliminated" ? ", éliminé !" : ""}`}
            </p>
          ) : null}
        </>
      ) : null}
      <Over board={board} names={names} />
      <Lineup board={board} names={names} />
      <Said board={board} names={names} />
    </section>
  );
}

export function LexiconChainBoard(props: { board: LexiconChainBoardView; ctx: ChainBoardContext }): JSX.Element {
  if (props.ctx.audience === "player") return <PlayerView board={props.board} ctx={props.ctx} />;
  return <SharedView board={props.board} ctx={props.ctx} />;
}
