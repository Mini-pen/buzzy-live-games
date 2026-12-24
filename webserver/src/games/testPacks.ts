/**
 * * Disk packs treated as test / demo content and hidden unless the party enabled them.
 *   INCERTAIN: FB Coding Agent, 24/12/2026, liste des packs de tests (demo-mixed-pack, example-quiz-pack, demo/blind_test_demo, questions_libres) vs packs de jeu (CultureG_QCM, CultureG_quizz, guess_by_color, guess_the_movie), à confirmer par Minipen
 */
const TEST_PACK_KEYS = new Set([
  "demo-mixed-pack",
  "example-quiz-pack",
  "demo/blind_test_demo",
  "questions_libres",
]);

/** * True when `basename` (path without `.json`) is a hidden test pack. */
export function isTestPackBasename(basename: string): boolean {
  const key = basename.replace(/\\/gu, "/").replace(/\.json$/iu, "").replace(/^\//u, "");
  return TEST_PACK_KEYS.has(key);
}
