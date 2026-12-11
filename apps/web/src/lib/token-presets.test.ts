import { describe, expect, it } from "vitest";
import { daysUntilExpiry, needsReplacement, TOKEN_PRESETS, tokenPresetLabel } from "./token-presets.js";

const now = Date.parse("2026-11-06T12:00:00.000Z");
const token = (expiresAt: string | null, over: Partial<{ expired: boolean; revokedAt: string | null }> = {}) => ({
  expiresAt,
  expired: false,
  revokedAt: null,
  ...over,
});

describe("token presets and replacement", () => {
  it("ST099: every preset has a label and only narrow scopes", () => {
    for (const preset of TOKEN_PRESETS) {
      expect(tokenPresetLabel(preset)).not.toBe(preset.label);
      expect(preset.scopes.length).toBeGreaterThan(0);
    }
    expect(TOKEN_PRESETS.find((preset) => preset.id === "prometheus")?.scopes).toEqual(["metrics"]);
  });

  it("ST098: offers a replacement only within seven days of expiry", () => {
    expect(daysUntilExpiry(token("2026-11-09T12:00:00.000Z"), now)).toBe(3);
    expect(needsReplacement(token("2026-11-09T12:00:00.000Z"), now)).toBe(true);
    expect(needsReplacement(token("2026-12-09T12:00:00.000Z"), now)).toBe(false);
    expect(needsReplacement(token(null), now)).toBe(false);
    expect(needsReplacement(token("2026-11-09T12:00:00.000Z", { revokedAt: "2026-11-01T00:00:00.000Z" }), now)).toBe(false);
    expect(needsReplacement(token("2026-11-01T12:00:00.000Z", { expired: true }), now)).toBe(false);
  });
});
