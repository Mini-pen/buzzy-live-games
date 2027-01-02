/**
 * * Petit bac (`lexicon_bac`, cahier des charges §4.11) on the three screens.
 *   Player: one field per column, « Stop ! » once the grid is full, his own results.
 *   Host: draws/starts letters, arbitrates unknown answers, reveals. Broadcast: letter, timer, results.
 */

import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import { withBase } from "./paths";

type CellStatus = "valid" | "wrong_letter" | "off_criteria" | "unknown";

export interface LexiconBacBoardView {
  kind: "lexicon_bac";
  packTitle: string;
  roundIndex: number;
  roundTitle: string;
  roundNumberHuman: number;
  prompt: string | null;
  columns: Array<{ id: string; label: string }>;
  phase: "ready" | "playing" | "arbitration" | "revealed" | "over";
  letter: string | null;
  letterNumber: number;
  letterCount: number;
  durationSec: number;
  startedAt: number | null;
  endsAt: number | null;
  stopSec: number;
  stoppedBy: string | null;
  spellingTolerance: boolean;
  filled: Array<{ playerId: string; filled: number }>;
  pending?: Array<{ columnId: string; normalized: string; example: string; count: number }>;
  results: Array<{
    letter: string;
    grids: Record<string, Record<string, { text: string; status: CellStatus | "refused" | "accepted"; points: number }>>;
    examples: Record<string, string>;
  }>;
  points: Array<{ playerId: string; points: number }>;
}

export interface BacBoardContext {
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

interface CellView {
  raw: string;
  status: CellStatus;
  label?: string;
  corrected?: boolean;
}

const STATUS_NOTE: Record<CellStatus, string> = {
  valid: "✓",
  wrong_letter: "mauvaise lettre",
  off_criteria: "pas dans la colonne",
  unknown: "à juger",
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

function useSecondsLeft(endsAt: number | null, snapshotUpdatedAt: number | undefined): number | null {
  const offset = useRef(0);
  useEffect(() => {
    if (typeof snapshotUpdatedAt === "number") offset.current = snapshotUpdatedAt - Date.now();
  }, [snapshotUpdatedAt]);
  const compute = useCallback(
    () => (endsAt === null ? null : Math.max(0, Math.ceil((endsAt - (Date.now() + offset.current)) / 1000))),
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

function Head(props: { board: LexiconBacBoardView; left: number | null; big?: boolean; names: Map<string, string> }): JSX.Element {
  const b = props.board;
  return (
    <div className="bz-lex-head">
      <p className="bz-lex-kicker">
        🔤 {b.roundTitle}
        {b.letterNumber > 0 ? ` · lettre ${b.letterNumber} / ${b.letterCount}` : ""}
      </p>
      {b.prompt ? <h2 className="bz-lex-prompt">{b.prompt}</h2> : null}
      <p className="bz-lex-rules">
        {b.columns.map((c) => c.label).join(" · ")} — {b.spellingTolerance ? "petites fautes tolérées" : "orthographe exacte"} ·
        2 pts si tu es seul, 1 si partagé
      </p>
      {b.letter !== null && b.phase !== "ready" ? (
        <p className={props.big ? "bz-bac-letter bz-bac-letter--big" : "bz-bac-letter"}>{b.letter}</p>
      ) : null}
      {b.phase === "playing" && props.left !== null ? (
        <p className={props.left <= 10 ? "bz-lex-timer bz-lex-timer--hot" : "bz-lex-timer"}>{props.left}</p>
      ) : null}
      {b.phase === "playing" && b.stoppedBy !== null ? (
        <p className="bz-bac-stop-banner">STOP ! crié par {props.names.get(b.stoppedBy) ?? "?"}</p>
      ) : null}
    </div>
  );
}

function ResultsTable(props: { board: LexiconBacBoardView; names: Map<string, string>; onlyLast?: boolean }): JSX.Element | null {
  const res = props.board.results;
  if (res.length === 0) return null;
  const shown = props.onlyLast ? res.slice(-1) : res;
  return (
    <>
      {shown.map((r) => {
        const players = Object.keys(r.grids);
        return (
          <div key={r.letter} className="bz-bac-results">
            <h3 className="bz-lex-subtitle">Lettre {r.letter}</h3>
            <div className="bz-bac-table-wrap">
              <table className="bz-bac-table">
                <thead>
                  <tr>
                    <th>Joueur</th>
                    {props.board.columns.map((c) => (
                      <th key={c.id}>{c.label}</th>
                    ))}
                    <th>Pts</th>
                  </tr>
                </thead>
                <tbody>
                  {players.map((pid) => {
                    const row = r.grids[pid] ?? {};
                    const total = Object.values(row).reduce((s, c) => s + c.points, 0);
                    return (
                      <tr key={pid}>
                        <td>{props.names.get(pid) ?? "?"}</td>
                        {props.board.columns.map((c) => {
                          const cell = row[c.id];
                          return (
                            <td key={c.id} className={cell ? `bz-bac-cell bz-bac-cell--p${cell.points}` : "bz-bac-cell bz-bac-cell--empty"}>
                              {cell ? cell.text : "—"}
                              {cell && cell.points > 0 ? <sup>+{cell.points}</sup> : null}
                            </td>
                          );
                        })}
                        <td>
                          <strong>+{total}</strong>
                        </td>
                      </tr>
                    );
                  })}
                  {Object.keys(r.examples).length > 0 ? (
                    <tr className="bz-bac-examples">
                      <td>Il y avait</td>
                      {props.board.columns.map((c) => (
                        <td key={c.id}>{r.examples[c.id] ?? ""}</td>
                      ))}
                      <td />
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </>
  );
}

function Ranking(props: { board: LexiconBacBoardView; names: Map<string, string> }): JSX.Element | null {
  if (props.board.points.length === 0) return null;
  const rows = [...props.board.points].sort((a, b) => b.points - a.points);
  return (
    <ol className="bz-lex-ranking">
      {rows.map((r) => (
        <li key={r.playerId}>
          <span>{props.names.get(r.playerId) ?? "?"}</span>
          <strong>+{r.points}</strong>
        </li>
      ))}
    </ol>
  );
}

function Filled(props: { board: LexiconBacBoardView; names: Map<string, string> }): JSX.Element {
  const n = props.board.columns.length;
  return (
    <ul className="bz-lex-counters" aria-label="Cases remplies">
      {[...props.board.filled]
        .sort((a, b) => b.filled - a.filled)
        .map((f) => (
          <li key={f.playerId}>
            <span>{props.names.get(f.playerId) ?? "?"}</span>
            <strong>
              {f.filled}/{n}
            </strong>
          </li>
        ))}
    </ul>
  );
}

function PlayerView(props: { board: LexiconBacBoardView; ctx: BacBoardContext }): JSX.Element {
  const { board, ctx } = props;
  const names = new Map(ctx.players.map((p) => [p.id, p.displayName]));
  const left = useSecondsLeft(board.phase === "playing" ? board.endsAt : null, ctx.snapshotUpdatedAt);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [cells, setCells] = useState<Record<string, CellView>>({});
  const [err, setErr] = useState<string | null>(null);
  const refs = useRef<Record<string, HTMLInputElement | null>>({});
  const letterKey = `${board.roundIndex}:${board.letterNumber}`;
  useEffect(() => {
    setTexts({});
    setCells({});
    setErr(null);
    if (board.phase === "playing") window.setTimeout(() => refs.current[board.columns[0]?.id ?? ""]?.focus(), 50);
  }, [letterKey]);
  const sendCell = async (columnId: string): Promise<void> => {
    if (!ctx.playerJwt || board.phase !== "playing") return;
    const text = (texts[columnId] ?? "").trim();
    const prev = cells[columnId]?.raw ?? "";
    if (text === prev) return;
    try {
      const r = await call<{ cells: Record<string, CellView> }>(`/api/parties/${encodeURIComponent(ctx.partyId)}/me/lexicon/bac-cell`, {
        method: "POST",
        bearer: ctx.playerJwt,
        body: JSON.stringify({ columnId, text }),
      });
      setCells(r.cells);
      setErr(null);
    } catch (e) {
      setErr(apiMessage(e));
    }
  };
  const full = board.columns.every((c) => (texts[c.id] ?? "").trim() !== "");
  const stop = async (): Promise<void> => {
    await Promise.all(board.columns.map((c) => sendCell(c.id)));
    try {
      await call(`/api/parties/${encodeURIComponent(ctx.partyId)}/me/lexicon/bac-stop`, { method: "POST", bearer: ctx.playerJwt, body: "{}" });
    } catch (e) {
      setErr(apiMessage(e));
    }
  };
  const last = board.results[board.results.length - 1];
  const myLast = last && ctx.playerId ? last.grids[ctx.playerId] : undefined;
  const myTotal = board.points.find((p) => p.playerId === ctx.playerId)?.points ?? 0;
  return (
    <section className="bz-board bz-lex bz-bac bz-bac--player">
      <Head board={board} left={left} names={names} big />
      {board.phase === "ready" ? <p className="bz-lex-wait">Prépare-toi : l&apos;animateur va tirer la lettre.</p> : null}
      {board.phase === "playing" ? (
        <form
          className="bz-bac-grid"
          onSubmit={(e) => {
            e.preventDefault();
          }}
        >
          {board.columns.map((c, i) => {
            const cell = cells[c.id];
            return (
              <label key={c.id} className="bz-bac-field">
                <span className="bz-bac-field-label">{c.label}</span>
                <input
                  ref={(el) => {
                    refs.current[c.id] = el;
                  }}
                  type="text"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint={i + 1 < board.columns.length ? "next" : "done"}
                  maxLength={60}
                  placeholder={`${board.letter ?? ""}…`}
                  value={texts[c.id] ?? ""}
                  onChange={(e) => setTexts((t) => ({ ...t, [c.id]: e.target.value }))}
                  onBlur={() => void sendCell(c.id)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    void sendCell(c.id);
                    refs.current[board.columns[i + 1]?.id ?? ""]?.focus();
                  }}
                />
                {cell ? (
                  <span className={`bz-bac-field-status bz-bac-field-status--${cell.status}`}>
                    {cell.status === "valid" && cell.corrected ? `✓ ${cell.label}` : STATUS_NOTE[cell.status]}
                  </span>
                ) : null}
              </label>
            );
          })}
          <button type="button" className="bz-primary bz-lex-action bz-lex-action--go" disabled={!full || board.stoppedBy !== null} onClick={() => void stop()}>
            ✋ Stop !
          </button>
        </form>
      ) : null}
      {err !== null ? <p className="bz-lex-error">{err}</p> : null}
      {board.phase === "arbitration" ? <p className="bz-lex-wait">Temps écoulé ! L&apos;animateur vérifie les réponses inconnues.</p> : null}
      {(board.phase === "revealed" || board.phase === "over") && last ? (
        <p className="bz-lex-mine">
          Lettre {last.letter} : +{Object.values(myLast ?? {}).reduce((s, c) => s + c.points, 0)} point(s) · total de la manche : {myTotal}
        </p>
      ) : null}
      {board.phase === "revealed" || board.phase === "over" ? <ResultsTable board={board} names={names} onlyLast /> : null}
      {board.phase === "over" ? <Ranking board={board} names={names} /> : null}
    </section>
  );
}

function SharedView(props: { board: LexiconBacBoardView; ctx: BacBoardContext }): JSX.Element {
  const { board, ctx } = props;
  const names = new Map(ctx.players.map((p) => [p.id, p.displayName]));
  const left = useSecondsLeft(board.phase === "playing" ? board.endsAt : null, ctx.snapshotUpdatedAt);
  const host = ctx.audience === "host";
  const [err, setErr] = useState<string | null>(null);
  const act = (path: string, body?: unknown): void => {
    setErr(null);
    void call<unknown>(`${ctx.hostBasePath ?? ""}/host/lexicon/${path}`, { method: "POST", bearer: ctx.hostBearer, body: JSON.stringify(body ?? {}) })
      .then((snap) => ctx.onHostSnapshot?.(snap))
      .catch((e: unknown) => setErr(apiMessage(e)));
  };
  const colLabel = new Map(board.columns.map((c) => [c.id, c.label]));
  const pending = board.pending ?? [];
  return (
    <section className={host ? "bz-board bz-lex bz-bac bz-bac--host" : "bz-board bz-lex bz-bac bz-bac--broadcast"}>
      <Head board={board} left={left} names={names} big={!host && ctx.preview !== true} />
      {host && board.phase === "ready" ? (
        <button type="button" className="bz-primary bz-lex-action bz-lex-action--go" onClick={() => act("bac-next")}>
          🔤 Tirer la lettre et lancer ({board.durationSec} s)
        </button>
      ) : null}
      {host && board.phase === "revealed" ? (
        <button type="button" className="bz-primary bz-lex-action bz-lex-action--go" onClick={() => act("bac-next")}>
          Lettre suivante ({board.letterNumber + 1} / {board.letterCount})
        </button>
      ) : null}
      {host && board.phase === "playing" ? (
        <button type="button" className="bz-lex-action" onClick={() => act("bac-end")}>
          ⏹ Terminer la lettre maintenant
        </button>
      ) : null}
      {host && board.phase === "arbitration" ? (
        <div className="bz-lex-arbitration">
          <h3 className="bz-lex-subtitle">
            {pending.length === 0 ? "Aucune réponse inconnue à juger." : `${pending.length} réponse${pending.length > 1 ? "s" : ""} inconnue${pending.length > 1 ? "s" : ""} à juger`}
          </h3>
          <ul className="bz-lex-pending">
            {pending.map((p) => (
              <li key={`${p.columnId}:${p.normalized}`}>
                <span>
                  {colLabel.get(p.columnId) ?? p.columnId} : « {p.example} »{p.count > 1 ? ` · ${p.count} joueurs` : ""}
                </span>
                <button type="button" className="bz-host-resolve-btn bz-host-resolve-btn--good" onClick={() => act("bac-decide", { columnId: p.columnId, normalized: p.normalized, accept: true })}>
                  Accepter
                </button>
                <button type="button" className="bz-host-resolve-btn bz-host-resolve-btn--bad" onClick={() => act("bac-decide", { columnId: p.columnId, normalized: p.normalized, accept: false })}>
                  Refuser
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="bz-primary bz-lex-action bz-lex-action--go" onClick={() => act("bac-reveal")}>
            Révéler la lettre{pending.length > 0 ? " (les réponses non jugées seront refusées)" : ""}
          </button>
        </div>
      ) : null}
      {err !== null ? <p className="bz-lex-error">{err}</p> : null}
      {!host && board.phase === "ready" ? <p className="bz-lex-wait">Préparez vos téléphones…</p> : null}
      {!host && board.phase === "arbitration" ? <p className="bz-lex-wait">Temps écoulé ! Vérification des réponses…</p> : null}
      {board.phase === "playing" || board.phase === "arbitration" ? <Filled board={board} names={names} /> : null}
      {board.phase === "revealed" || board.phase === "over" ? <ResultsTable board={board} names={names} onlyLast={!host || board.phase === "revealed"} /> : null}
      {board.phase === "over" ? (
        <>
          <p className="bz-lex-total">Fin du petit bac</p>
          <Ranking board={board} names={names} />
        </>
      ) : null}
    </section>
  );
}

export function LexiconBacBoard(props: { board: LexiconBacBoardView; ctx: BacBoardContext }): JSX.Element {
  if (props.ctx.audience === "player") return <PlayerView board={props.board} ctx={props.ctx} />;
  return <SharedView board={props.board} ctx={props.ctx} />;
}
