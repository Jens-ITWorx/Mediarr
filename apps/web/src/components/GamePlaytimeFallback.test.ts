import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GamePlaytimeFallback } from "./GamePlaytimeFallback.js";
const id = "11111111-1111-4111-8111-111111111111";
const value = {
  gameId: id,
  provider: "howlongtobeat",
  state: "unavailable",
  reason: "native-contract-unverified",
  identityMapping: "unknown",
  mainStoryHours: null,
  completionistHours: null,
  link: { kind: "provider-home", url: "https://howlongtobeat.com/" },
};
it("shows only the exact provider-home fallback without fabricated hours or a title search", () => {
  const html = renderToStaticMarkup(createElement(GamePlaytimeFallback, { value, gameId: id }));
  expect(html).toContain("Playtime is unavailable");
  expect(html).toContain('href="https://howlongtobeat.com/"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).not.toContain("hours");
  expect(html).not.toContain("native-contract");
  expect(
    renderToStaticMarkup(
      createElement(GamePlaytimeFallback, { value: { ...value, mainStoryHours: 12 }, gameId: id })
    )
  ).toBe("");
  expect(
    renderToStaticMarkup(
      createElement(GamePlaytimeFallback, { value, gameId: "22222222-2222-4222-8222-222222222222" })
    )
  ).toBe("");
});
