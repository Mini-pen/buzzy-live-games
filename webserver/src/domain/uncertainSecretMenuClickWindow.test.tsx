// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import App from "../../client/src/App";

/**
 * * CHOIX INCERTAIN — fenêtre de 3 s entre les 7 clics logo (§4.10), à confirmer par Minipen.
 *   Ce test documente le comportement actuel ; ce n'est pas un contrat CDC figé.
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

afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  roots.length = 0;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CHOIX INCERTAIN — fenêtre temporelle des clics logo", () => {
  it("réinitialise le compteur après 3 s sans clic", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      let body: unknown = {};
      if (url.includes("/api/sounds")) {
        body = {
          defaultBuzzerKey: "good1",
          sounds: [{ key: "good1", label: "Good", url: "/games/sounds/good1.mp3" }],
        };
      }
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/"]}>
          <App />
        </MemoryRouter>,
      );
    });
    const logo = container.querySelector("a.bz-logo");
    for (let i = 0; i < 6; i += 1) {
      logo?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    logo?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector(".bz-secret-menu")).toBeNull();
  });
});