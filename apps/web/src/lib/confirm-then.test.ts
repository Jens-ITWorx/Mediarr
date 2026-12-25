import { describe, expect, it, vi } from "vitest";
import { t } from "../i18n/messages.js";
import { confirmThen } from "./confirm-then.js";

describe("confirm before a destructive action", () => {
  it("runs the action only after a yes", async () => {
    const action = vi.fn();
    expect(await confirmThen(async () => false, "Remove?", action)).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(await confirmThen(async () => true, "Remove?", action)).toBe(true);
    expect(action).toHaveBeenCalledOnce();
  });

  it("names what is removed in each question", () => {
    expect(t("metadataProvidersPanel.removeCredentialsQuestion", { name: "TMDB" })).toContain("TMDB");
    expect(t("providerCache.clearQuestion", { name: "TMDB" })).toContain("TMDB");
    expect(t("configDrafts.discardQuestion", { kind: "Indexer" })).toContain("Indexer");
  });
});
