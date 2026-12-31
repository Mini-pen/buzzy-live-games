/**
 * * Tutorials already seen on this device, per party and per screen (player or broadcast),
 *   one entry per game type: a type seen once is not shown again in the same party.
 *   The « ? » button still reopens it on demand.
 *   INCERTAIN: Jarvis, 2026-12-31, « déjà vu » suivi par appareil (localStorage) et par type de
 *   manche, à confirmer par Minipen
 */

export interface SeenBucket {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type TutorialScreen = "player" | "broadcast";

export function tutorialSeenKey(screen: TutorialScreen, partyId: string): string {
  return `partygames:tutoSeen:${screen}:${partyId.trim().toLowerCase()}`;
}

export function readSeenTutorials(
  storage: SeenBucket | null,
  screen: TutorialScreen,
  partyId: string,
): Set<string> {
  if (storage === null) return new Set();
  try {
    const raw = storage.getItem(tutorialSeenKey(screen, partyId));
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

export function markTutorialSeen(
  storage: SeenBucket | null,
  screen: TutorialScreen,
  partyId: string,
  gameKind: string,
): void {
  if (storage === null) return;
  const seen = readSeenTutorials(storage, screen, partyId);
  if (seen.has(gameKind)) return;
  seen.add(gameKind);
  try {
    storage.setItem(tutorialSeenKey(screen, partyId), JSON.stringify([...seen].sort()));
  } catch {
    /* * Private mode can reject storage: the tutorial may show again, nothing breaks. */
  }
}

/**
 * * Whether the player screen should open the tutorial on its own: tutorials on, a manche
 *   running, a type with a tutorial, not seen yet in this party on this device.
 */
export function shouldAutoOpenTutorial(opts: {
  tutorialsEnabled: boolean | undefined;
  activeGameKind: string | null | undefined;
  seen: ReadonlySet<string>;
  available: ReadonlySet<string>;
}): boolean {
  const kind = opts.activeGameKind;
  return (
    opts.tutorialsEnabled !== false &&
    typeof kind === "string" &&
    opts.available.has(kind) &&
    !opts.seen.has(kind)
  );
}
