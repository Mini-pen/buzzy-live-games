/**
 * * Which build of the web client is running, and which one the server now serves.
 *   A tab opened before a deploy keeps running the old code until it reloads (seen on 2026-12-31:
 *   the host could not see the « Manche du pack » menu). The build id is the hashed name of the
 *   client entry script (`assets/index-<hash>.js`), identical on both sides without extra config.
 */

const ENTRY = /assets\/(index-[A-Za-z0-9_-]+\.js)/u;

/** * Build id found in the served `index.html`, or null (dev server, unexpected layout). */
export function buildIdFromIndexHtml(html: string): string | null {
  const m = ENTRY.exec(html);
  return m?.[1] ?? null;
}

/** * Build id of the running page, read from its own entry `<script src>`. */
export function buildIdFromScriptSources(sources: readonly string[]): string | null {
  for (const src of sources) {
    const m = ENTRY.exec(src);
    if (m?.[1] !== undefined) return m[1];
  }
  return null;
}

/** * A reload is worth offering only when both ids are known and differ. */
export function isNewBuildAvailable(running: string | null, served: string | null): boolean {
  return running !== null && served !== null && running !== served;
}
