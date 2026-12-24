import { describe, expect, it } from "vitest";

import {
  FAMILY_AVATAR_FOLDER,
  getAvatarCatalog,
  isFamilyAvatarKey,
  refreshAvatarCatalog,
  tryParseAvatarKey,
} from "./catalog.js";

describe("refonte avatars §4.10", () => {
  it("expose 27 avatars de base kawaii, stylisé et animal", () => {
    refreshAvatarCatalog();
    const keys = getAvatarCatalog().map((entry) => entry.key.replace(/\\/gu, "/"));
    const kawaii = keys.filter((key) => /\/kawaii_/u.test(key));
    const stylise = keys.filter((key) => /\/stylise_/u.test(key));
    const animal = keys.filter((key) => /\/animal_/u.test(key));
    expect(kawaii).toHaveLength(9);
    expect(stylise).toHaveLength(9);
    expect(animal).toHaveLength(9);
  });

  it("ne propose plus les anciens avatars de base supprimés", () => {
    refreshAvatarCatalog();
    const keys = getAvatarCatalog().map((entry) => entry.key.toLowerCase());
    expect(keys.some((key) => key.includes("avatar_base_001"))).toBe(false);
    expect(keys.some((key) => key.includes("planche_avatars_visages"))).toBe(false);
  });

  it("masque les photos famille tant que le menu secret ne les active pas", () => {
    refreshAvatarCatalog();
    const defaultKeys = getAvatarCatalog().map((entry) => entry.key);
    expect(defaultKeys.some((key) => isFamilyAvatarKey(key))).toBe(false);
    const withFamily = getAvatarCatalog({ includeFamilyAvatars: true }).map((entry) => entry.key);
    expect(withFamily.some((key) => key.toLowerCase().startsWith(`${FAMILY_AVATAR_FOLDER.toLowerCase()}/`))).toBe(
      true,
    );
    expect(tryParseAvatarKey("Cousinades_2026/fred.png", { includeFamilyAvatars: false })).toBeNull();
    expect(tryParseAvatarKey("Cousinades_2026/fred.png", { includeFamilyAvatars: true })).toBe(
      "Cousinades_2026/fred.png",
    );
  });
});