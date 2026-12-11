import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { MusicRenameBatch } from "./MusicRenameBatch.js";

afterEach(() => onlineManager.setOnline(true));
const props = {
  resourceRef: "album:00000000-0000-4000-8000-000000000001",
  scopeKey: "fixture",
  canMutate: true,
  isCurrent: () => true,
  verifyAccess: async () => {},
  onBusy: () => {},
  onQueued: () => {},
  onBack: () => {},
  rows: [
    {
      fileAssetId: "00000000-0000-4000-8000-000000000002",
      currentPath: "/music/old.flac",
      proposedPath: "/music/new.flac",
      status: "ready" as const,
      representation: null,
      quality: null,
      releaseGroup: null,
      warnings: [],
    },
  ],
};
it.each([undefined, "organize"] as const)(
  "does not expose current selection controls while offline (%s)",
  (mode) => {
    onlineManager.setOnline(false);
    const html = renderToStaticMarkup(createElement(MusicRenameBatch, { ...props, ...(mode ? { mode } : {}) }));
    expect(html).toContain("Connection lost. Select and review the current files again.");
    const checkboxes = html.match(/<input\b[^>]*type="checkbox"[^>]*>/g)!;
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes.every((input) => input.includes("disabled"))).toBe(true);
  }
);
it("retains explicit selection on a current online view", () => {
  onlineManager.setOnline(true);
  const html = renderToStaticMarkup(createElement(MusicRenameBatch, props));
  expect(html).not.toContain("Connection lost");
  expect(
    html.match(/<input\b[^>]*type="checkbox"[^>]*>/g)?.every((input) => !input.includes("disabled"))
  ).toBe(true);
});
