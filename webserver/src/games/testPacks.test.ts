import { describe, expect, it } from "vitest";

import { isTestPackBasename } from "./testPacks.js";

describe("isTestPackBasename (packs masqués §4.10)", () => {
  it("flags the curated demo and example packs", () => {
    expect(isTestPackBasename("demo-mixed-pack")).toBe(true);
    expect(isTestPackBasename("example-quiz-pack")).toBe(true);
    expect(isTestPackBasename("demo/blind_test_demo")).toBe(true);
    expect(isTestPackBasename("questions_libres")).toBe(true);
    expect(isTestPackBasename("questions_libres.json")).toBe(true);
  });

  it("does not flag ordinary game packs", () => {
    expect(isTestPackBasename("CultureG_QCM")).toBe(false);
    expect(isTestPackBasename("CultureG_quizz")).toBe(false);
    expect(isTestPackBasename("guess_by_color")).toBe(false);
    expect(isTestPackBasename("guess_the_movie")).toBe(false);
  });
});