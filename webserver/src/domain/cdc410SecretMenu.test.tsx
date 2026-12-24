// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import App from "../../client/src/App";

/**
 * * CDC §4.10 — menu secret avant création de partie.
 *   Le parcours `/create` n'est pas exercé ici : le logo est un lien vers `/`, donc les
 *   clics intermédiaires quittent la page avant le 7e (écart signalé dans la PR).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("socket.io-client", () => ({
  io: () => ({
    on: () => undefined,
    off: () => undefined,
    disconnect: () => undefined,
    emit: () => undefined,
  }),
}));

const roots: Root[] = [];

function installHomeFetch(): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let body: unknown = {};
    if (url.includes("/api/sounds")) {
      body = {
        defaultBuzzerKey: "good1",
        sounds: [{ key: "good1", label: "Good", url: "/games/sounds/good1.mp3" }],
      };
    } else if (url.includes("/api/packs")) {
      body = { packs: [] };
    } else if (url.includes("/api/avatars")) {
      body = { avatars: [] };
    } else if (url.includes("/api/parties/")) {
      body = { id: "resume", joinCode: "ABCD" };
    }
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
}

async function mountRoute(route: string): Promise<HTMLElement> {
  installHomeFetch();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[route]}>
        <App />
      </MemoryRouter>,
    );
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
  return container;
}

async function clickLogo(logo: Element | null): Promise<void> {
  await act(async () => {
    logo?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
  });
}

afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  roots.length = 0;
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("menu secret §4.10", () => {
  it("s'ouvre au 7e clic sur le logo avec deux options désactivées par défaut", async () => {
    vi.useFakeTimers();
    const home = await mountRoute("/");
    const logo = home.querySelector("a.bz-logo");
    expect(logo).not.toBeNull();
    for (let i = 0; i < 6; i += 1) {
      await clickLogo(logo);
    }
    expect(home.querySelector(".bz-secret-menu")).toBeNull();
    await clickLogo(logo);
    const dialog = home.querySelector(".bz-secret-menu");
    expect(dialog).not.toBeNull();
    expect(home.textContent).toContain("Activer les packs de tests");
    expect(home.textContent).toContain("Activer les avatars de la famille");
    const toggles = home.querySelectorAll<HTMLInputElement>(".bz-secret-toggle input[type=checkbox]");
    expect(toggles.length).toBe(2);
    expect(toggles[0]?.checked).toBe(false);
    expect(toggles[1]?.checked).toBe(false);
  });

});