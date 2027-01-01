/**
 * * « Le plus de mots » (`lexicon_list`, cahier des charges §4.11) on the three screens.
 *   Player: types words, sees his own list (private until the reveal).
 *   Host: starts the timer, arbitrates unknown words, reveals and scores.
 *   Broadcast: timer and live counters, then the reveal (found / missed).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";

import { withBase } from "./paths";

export interface LexiconRevealView {
  perPlayer: Array<{ playerId: string; points: number; words: Array<{ key: string; label: string; points: number; finderCount: number }> }>;
  found: Array<{ key: string; label: string; finderIds: string[] }>;
  missed: string[];
  totalValid: number;
  foundCount: number;
}

export interface LexiconListBoardView {
  kind: "lexicon_list";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  prompt: string;
  lexiconTitle: string;
  phase: "ready" | "playing" | "arbitration" | "revealed";
  durationSec: number;
  startedAt: number | null;
  endsAt: number | null;
  spellingTolerance: boolean;
  scoring: "rarity" | "flat";
  totalValid: number;
  counts: Array<{ playerId: string; valid: number }>;
  pending?: Array<{ normalized: string; example: string; count: number }>;
  reveal?: LexiconRevealView;
}

interface LexiconWordView {
  raw: string;
  normalized: string;
  status: "valid" | "off_criteria" | "unknown" | "duplicate";
  label?: string;
  corrected?: boolean;
  decision?: "accepted" | "refused";
}

export interface LexiconBoardContext {
  audience: "player" | "host" | "broadcast";
  partyId: string;
  players: ReadonlyArray<{ id: string; displayName: string }>;
  /** * Server time of the snapshot (`updatedAt`): used to estimate the server clock offset. */
  snapshotUpdatedAt?: number;
  playerJwt?: string;
  playerId?: string | null;
  hostBearer?: string;
  hostBasePath?: string;
  onHostSnapshot?: (snapshot: unknown) => void;
  /** * Broadcast miniature in the host page: no giant prompt, no chips. */
  preview?: boolean;
}

/** * Readable message from an API error body (`{"error","message"}`) or plain text. */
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
    headers: {
      "Content-Type": "application/json",
      ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || `${res.status}`);
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

/** * Seconds left, ticking, corrected by the server/client clock offset seen in the snapshot. */
function useSecondsLeft(endsAt: number | null, snapshotUpdatedAt: number | undefined): number | null {
  const offsetRef = useRef(0);
  useEffect(() => {
    if (typeof snapshotUpdatedAt === "number") offsetRef.current = snapshotUpdatedAt - Date.now();
  }, [snapshotUpdatedAt]);
  const compute = useCallback(
    () => (endsAt === null ? null : Math.max(0, Math.ceil((endsAt - (Date.now() + offsetRef.current)) / 1000))),
    [endsAt],
  );
  const [left, setLeft] = useState<number | null>(compute);
  useEffect(() => {
    setLeft(compute());
    if (endsAt === null) return undefined;
    const t = window.setInterval(() => setLeft(compute()), 250);
    return () => window.clearInterval(t);
  }, [endsAt, compute]);
  return left;
}

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}`;
}

const STATUS_TEXT: Record<LexiconWordView["status"], string> = {
  valid: "reconnu",
  off_criteria: "pas dans la catégorie",
  unknown: "en arbitrage",
  duplicate: "déjà donné",
};

function wordLine(w: LexiconWordView): { text: string; tone: string; note: string } {
  if (w.status === "valid") return { text: w.label ?? w.raw, tone: "good", note: w.corrected ? `corrigé depuis « ${w.raw} »` : "" };
  if (w.status === "off_criteria") return { text: w.label ?? w.raw, tone: "warn", note: STATUS_TEXT.off_criteria };
  if (w.status === "unknown") {
    if (w.decision === "accepted") return { text: w.raw, tone: "good", note: "accepté par l'animateur" };
    if (w.decision === "refused") return { text: w.raw, tone: "bad", note: "refusé par l'animateur" };
    return { text: w.raw, tone: "muted", note: STATUS_TEXT.unknown };
  }
  return { text: w.label ?? w.raw, tone: "muted", note: STATUS_TEXT.duplicate };
}

function Header(props: { board: LexiconListBoardView; secondsLeft: number | null; big?: boolean }): JSX.Element {
  const { board, secondsLeft } = props;
  return (
    <div className="bz-lex-head">
      <p className="bz-lex-kicker">
        ✍️ Le plus de mots · {board.lexiconTitle} · Manche {board.roundNumberHuman}
      </p>
      <h2 className={props.big ? "bz-lex-prompt bz-lex-prompt--big" : "bz-lex-prompt"}>{board.prompt}</h2>
      <p className="bz-lex-rules">
        {board.spellingTolerance ? "Petites fautes tolérées" : "Orthographe exacte exigée"} ·{" "}
        {board.scoring === "rarity" ? "3 pts si tu es seul, 2 à deux, 1 au-delà" : "1 point par mot"} ·{" "}
        {board.totalValid} réponses possibles
      </p>
      {board.phase === "playing" && secondsLeft !== null ? (
        <p className={secondsLeft <= 10 ? "bz-lex-timer bz-lex-timer--hot" : "bz-lex-timer"} aria-live="off">
          {formatClock(secondsLeft)}
        </p>
      ) : null}
    </div>
  );
}

function Counters(props: { board: LexiconListBoardView; players: LexiconBoardContext["players"] }): JSX.Element {
  const name = new Map(props.players.map((p) => [p.id, p.displayName]));
  const rows = [...props.board.counts].sort((a, b) => b.valid - a.valid);
  return (
    <ul className="bz-lex-counters" aria-label="Mots reconnus par joueur">
      {rows.map((r) => (
        <li key={r.playerId}>
          <span>{name.get(r.playerId) ?? "?"}</span>
          <strong>{r.valid}</strong>
        </li>
      ))}
    </ul>
  );
}

function RevealPanel(props: { board: LexiconListBoardView; players: LexiconBoardContext["players"]; compact?: boolean }): JSX.Element | null {
  const reveal = props.board.reveal;
  if (!reveal) return null;
  const name = new Map(props.players.map((p) => [p.id, p.displayName]));
  const ranking = [...reveal.perPlayer].sort((a, b) => b.points - a.points);
  return (
    <div className="bz-lex-reveal">
      <p className="bz-lex-total">
        {reveal.foundCount} / {reveal.totalValid} trouvés
      </p>
      <ol className="bz-lex-ranking">
        {ranking.slice(0, props.compact ? 5 : 10).map((r) => (
          <li key={r.playerId}>
            <span>{name.get(r.playerId) ?? "?"}</span>
            <strong>+{r.points}</strong>
          </li>
        ))}
      </ol>
      <h3 className="bz-lex-subtitle">Trouvés</h3>
      <ul className="bz-lex-chips">
        {reveal.found.map((f) => (
          <li key={f.key} className={f.finderIds.length === 1 ? "bz-lex-chip bz-lex-chip--solo" : "bz-lex-chip"}>
            {f.label}
            <span className="bz-lex-chip-count">×{f.finderIds.length}</span>
          </li>
        ))}
      </ul>
      {reveal.missed.length > 0 ? (
        <>
          <h3 className="bz-lex-subtitle">Personne ne les a trouvés</h3>
          <ul className="bz-lex-chips bz-lex-chips--missed">
            {reveal.missed.map((m) => (
              <li key={m} className="bz-lex-chip bz-lex-chip--missed">
                {m}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

function PlayerView(props: { board: LexiconListBoardView; ctx: LexiconBoardContext; secondsLeft: number | null }): JSX.Element {
  const { board, ctx } = props;
  const [words, setWords] = useState<LexiconWordView[]>([]);
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const reload = useCallback(() => {
    if (!ctx.playerJwt) return;
    void call<{ words: LexiconWordView[] }>(`/api/parties/${encodeURIComponent(ctx.partyId)}/me/lexicon/words`, {
      method: "GET",
      bearer: ctx.playerJwt,
    })
      .then((r) => setWords(r.words))
      .catch(() => {
        /* * Round not started yet: empty list. */
      });
  }, [ctx.partyId, ctx.playerJwt]);
  // * Reload on every phase change (arbitration decisions, reveal) and after a reconnect.
  useEffect(() => reload(), [reload, board.phase, board.roundIndex, ctx.snapshotUpdatedAt]);
  useEffect(() => {
    if (board.phase === "playing") inputRef.current?.focus();
  }, [board.phase]);
  const send = async (): Promise<void> => {
    const t = text.trim();
    if (t === "" || !ctx.playerJwt) return;
    setText("");
    setErr(null);
    try {
      const r = await call<{ words: LexiconWordView[] }>(`/api/parties/${encodeURIComponent(ctx.partyId)}/me/lexicon/word`, {
        method: "POST",
        bearer: ctx.playerJwt,
        body: JSON.stringify({ text: t }),
      });
      setWords(r.words);
    } catch (e) {
      setErr(apiMessage(e));
    }
    inputRef.current?.focus();
  };
  const valid = words.filter((w) => w.status === "valid" || w.decision === "accepted").length;
  const mine = board.reveal?.perPlayer.find((p) => p.playerId === ctx.playerId);
  return (
    <section className="bz-board bz-lex bz-lex--player">
      <Header board={board} secondsLeft={props.secondsLeft} />
      {board.phase === "ready" ? <p className="bz-lex-wait">Prépare-toi : l&apos;animateur va lancer le chrono.</p> : null}
      {board.phase === "playing" ? (
        <form
          className="bz-lex-form"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            ref={inputRef}
            type="text"
            inputMode="text"
            enterKeyHint="send"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={60}
            value={text}
            placeholder="Tape un mot puis Entrée"
            aria-label="Ton mot"
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="bz-primary">
            Envoyer
          </button>
        </form>
      ) : null}
      {err !== null ? <p className="bz-lex-error">{err}</p> : null}
      {board.phase === "arbitration" ? (
        <p className="bz-lex-wait">Temps écoulé ! L&apos;animateur vérifie les mots inconnus.</p>
      ) : null}
      {board.phase === "revealed" ? (
        <p className="bz-lex-mine">
          Tu marques <strong>{mine?.points ?? 0}</strong> point{(mine?.points ?? 0) > 1 ? "s" : ""} sur cette manche.
        </p>
      ) : (
        <p className="bz-lex-mine">
          {valid} mot{valid > 1 ? "s" : ""} reconnu{valid > 1 ? "s" : ""}
        </p>
      )}
      <ul className="bz-lex-words">
        {[...words].reverse().map((w, i) => {
          const line = wordLine(w);
          const pts = mine?.words.find((x) => x.label === (w.label ?? w.raw))?.points;
          return (
            <li key={`${words.length - i}-${w.raw}`} className={`bz-lex-word bz-lex-word--${line.tone}`}>
              <span className="bz-lex-word-text">{line.text}</span>
              {line.note !== "" ? <span className="bz-lex-word-note">{line.note}</span> : null}
              {typeof pts === "number" && board.phase === "revealed" ? <strong className="bz-lex-word-pts">+{pts}</strong> : null}
            </li>
          );
        })}
      </ul>
      {board.phase === "revealed" ? <RevealPanel board={board} players={ctx.players} compact /> : null}
    </section>
  );
}

function HostView(props: { board: LexiconListBoardView; ctx: LexiconBoardContext; secondsLeft: number | null }): JSX.Element {
  const { board, ctx } = props;
  const [err, setErr] = useState<string | null>(null);
  const act = async (path: string, body?: unknown): Promise<void> => {
    setErr(null);
    try {
      const snap = await call<unknown>(`${ctx.hostBasePath ?? ""}/host/lexicon/${path}`, {
        method: "POST",
        bearer: ctx.hostBearer,
        body: JSON.stringify(body ?? {}),
      });
      ctx.onHostSnapshot?.(snap);
    } catch (e) {
      setErr(apiMessage(e));
    }
  };
  const pending = board.pending ?? [];
  return (
    <section className="bz-board bz-lex bz-lex--host">
      <Header board={board} secondsLeft={props.secondsLeft} />
      {board.phase === "ready" ? (
        <button type="button" className="bz-primary bz-lex-action bz-lex-action--go" onClick={() => void act("start")}>
          ▶ Lancer le chrono ({formatClock(board.durationSec)}{board.durationSec >= 60 ? "" : " s"})
        </button>
      ) : null}
      {board.phase === "playing" ? (
        <button type="button" className="bz-lex-action" onClick={() => void act("end")}>
          ⏹ Terminer maintenant
        </button>
      ) : null}
      {board.phase === "arbitration" ? (
        <div className="bz-lex-arbitration">
          <h3 className="bz-lex-subtitle">
            {pending.length === 0 ? "Aucun mot inconnu à juger." : `${pending.length} mot${pending.length > 1 ? "s" : ""} inconnu${pending.length > 1 ? "s" : ""} à juger`}
          </h3>
          <ul className="bz-lex-pending">
            {pending.map((p) => (
              <li key={p.normalized}>
                <span>
                  « {p.example} »{p.count > 1 ? ` · ${p.count} joueurs` : ""}
                </span>
                <button type="button" className="bz-host-resolve-btn bz-host-resolve-btn--good" onClick={() => void act("decide", { normalized: p.normalized, accept: true })}>
                  Accepter
                </button>
                <button type="button" className="bz-host-resolve-btn bz-host-resolve-btn--bad" onClick={() => void act("decide", { normalized: p.normalized, accept: false })}>
                  Refuser
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="bz-primary bz-lex-action bz-lex-action--go" onClick={() => void act("reveal")}>
            Compter les points et révéler{pending.length > 0 ? " (les mots non jugés seront refusés)" : ""}
          </button>
        </div>
      ) : null}
      {err !== null ? <p className="bz-lex-error">{err}</p> : null}
      {board.phase !== "revealed" ? <Counters board={board} players={ctx.players} /> : <RevealPanel board={board} players={ctx.players} />}
      {board.phase === "revealed" ? <p className="bz-muted">Manche terminée : lance la manche suivante quand tu veux.</p> : null}
    </section>
  );
}

function BroadcastView(props: { board: LexiconListBoardView; ctx: LexiconBoardContext; secondsLeft: number | null }): JSX.Element {
  const { board, ctx } = props;
  return (
    <section className="bz-board bz-lex bz-lex--broadcast">
      <Header board={board} secondsLeft={props.secondsLeft} big={ctx.preview !== true} />
      {board.phase === "ready" ? <p className="bz-lex-wait">Préparez vos téléphones…</p> : null}
      {board.phase === "arbitration" ? <p className="bz-lex-wait">Temps écoulé ! Vérification des mots inconnus…</p> : null}
      {board.phase === "revealed" ? (
        <RevealPanel board={board} players={ctx.players} compact={ctx.preview === true} />
      ) : (
        <Counters board={board} players={ctx.players} />
      )}
    </section>
  );
}

export function LexiconListBoard(props: { board: LexiconListBoardView; ctx: LexiconBoardContext }): JSX.Element {
  const secondsLeft = useSecondsLeft(props.board.phase === "playing" ? props.board.endsAt : null, props.ctx.snapshotUpdatedAt);
  const view = useMemo(() => props.ctx.audience, [props.ctx.audience]);
  if (view === "player") return <PlayerView board={props.board} ctx={props.ctx} secondsLeft={secondsLeft} />;
  if (view === "host") return <HostView board={props.board} ctx={props.ctx} secondsLeft={secondsLeft} />;
  return <BroadcastView board={props.board} ctx={props.ctx} secondsLeft={secondsLeft} />;
}
