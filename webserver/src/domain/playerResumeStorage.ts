/**
 * * Player token storage, one entry per party id (the UUID, lowercase), same key in both buckets.
 *   sessionStorage is always written: a reload in the same tab keeps the player.
 *   localStorage is written only when the party allows player resume: closing the tab, scanning
 *   the QR code again (new tab) or coming back later still finds the player.
 *   INCERTAIN: Jarvis, 2026-12-31, jeton joueur dans localStorage seulement si la partie l'autorise
 *   (option « Reprise de partie » à la création), à confirmer par Minipen
 */

import type { HostTokenBucket } from "./hostReturnLink.js";

const PLAYER_TOKEN_PREFIX = "partygames:playerJwt:";

export type TokenBucket = HostTokenBucket;

export function playerTokenKey(partyId: string): string {
  return `${PLAYER_TOKEN_PREFIX}${partyId.trim().toLowerCase()}`;
}

/** * Keys of `bucket` holding a token for `partyId`, whatever the case of the stored id. */
function matchingKeys(bucket: TokenBucket, partyId: string): string[] {
  const needle = partyId.trim().toLowerCase();
  const keys: string[] = [];
  for (let i = 0; i < bucket.length; i += 1) {
    const key = bucket.key(i);
    if (key === null || !key.startsWith(PLAYER_TOKEN_PREFIX)) continue;
    if (key.slice(PLAYER_TOKEN_PREFIX.length).toLowerCase() === needle) keys.push(key);
  }
  return keys;
}

function readFrom(bucket: TokenBucket, partyId: string): string | null {
  for (const key of matchingKeys(bucket, partyId)) {
    const token = bucket.getItem(key);
    if (typeof token === "string" && token.trim() !== "") return token;
  }
  return null;
}

/**
 * * Token for `partyId`: the tab's copy first, then the persistent one (copied back into the tab).
 *   Legacy keys with another letter case are normalised.
 */
export function readPlayerToken(
  session: TokenBucket,
  local: TokenBucket | null,
  partyId: string,
): string | null {
  if (partyId.trim() === "") return null;
  const canonical = playerTokenKey(partyId);
  const fromSession = readFrom(session, partyId);
  if (fromSession !== null) {
    for (const key of matchingKeys(session, partyId)) if (key !== canonical) session.removeItem(key);
    session.setItem(canonical, fromSession);
    return fromSession;
  }
  const fromLocal = local === null ? null : readFrom(local, partyId);
  if (fromLocal !== null) session.setItem(canonical, fromLocal);
  return fromLocal;
}

/** * Stores the token; `persistent` mirrors the party's « reprise de partie » option. */
export function rememberPlayerToken(
  session: TokenBucket,
  local: TokenBucket | null,
  partyId: string,
  token: string,
  persistent: boolean,
): void {
  if (partyId.trim() === "" || token.trim() === "") return;
  session.setItem(playerTokenKey(partyId), token);
  if (local === null) return;
  if (persistent) local.setItem(playerTokenKey(partyId), token);
  else for (const key of matchingKeys(local, partyId)) local.removeItem(key);
}

/** * Forgets the player for `partyId` in both buckets (kicked, party over, token refused). */
export function forgetPlayerToken(
  session: TokenBucket,
  local: TokenBucket | null,
  partyId: string,
): void {
  for (const key of matchingKeys(session, partyId)) session.removeItem(key);
  if (local !== null) for (const key of matchingKeys(local, partyId)) local.removeItem(key);
}

/** * Party ids with a stored player token, tab and persistent copies merged, sorted, lowercase. */
export function listPlayerTokenPartyIds(session: TokenBucket, local: TokenBucket | null): string[] {
  const ids = new Set<string>();
  for (const bucket of local === null ? [session] : [session, local]) {
    for (let i = 0; i < bucket.length; i += 1) {
      const key = bucket.key(i);
      if (key === null || !key.startsWith(PLAYER_TOKEN_PREFIX)) continue;
      const token = bucket.getItem(key);
      if (typeof token === "string" && token.trim() !== "") {
        ids.add(key.slice(PLAYER_TOKEN_PREFIX.length).toLowerCase());
      }
    }
  }
  return [...ids].sort();
}

/** * Display name of the player behind `token` in this snapshot, or null if the player is gone. */
export function resumablePlayerName(
  token: string,
  players: ReadonlyArray<{ id: string; displayName: string }>,
): string | null {
  const sub = playerIdFromToken(token);
  if (sub === null) return null;
  return players.find((p) => p.id === sub)?.displayName ?? null;
}

/** * JWT `sub` (player row id). No signature check: the server checks the token on every call. */
export function playerIdFromToken(token: string): string | null {
  try {
    const [, body = ""] = token.split(".");
    if (body === "") return null;
    let b64 = body.replace(/-/gu, "+").replace(/_/gu, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const payload = JSON.parse(globalThis.atob(b64)) as { sub?: unknown };
    return typeof payload.sub === "string" && payload.sub !== "" ? payload.sub : null;
  } catch {
    return null;
  }
}
