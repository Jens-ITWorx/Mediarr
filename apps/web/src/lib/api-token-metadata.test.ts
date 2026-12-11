import { describe, expect, it, vi } from "vitest";
vi.mock("../auth.js", () => ({ useSession: vi.fn(), mixedReadScope: vi.fn(), isCurrentMixedReadScope: vi.fn() }));
import { liveCalendarFeedLinks, tokenLifeState } from "./api-token-metadata.js";

describe("calendar feed links (FE121)", () => {
  const row = (id: string, patch: Record<string, unknown> = {}) => ({
    id, name: id, scopes: ["calendar-feed"], createdAt: `2026-11-0${id.length}T00:00:00Z`, expiresAt: null,
    expired: false, lastUsedAt: null, revokedAt: null, ...patch,
  });
  it("lists only live calendar-only links, newest first", () => {
    const now = Date.parse("2026-11-09T12:00:00Z");
    const links = liveCalendarFeedLinks([
      row("a"),
      row("bb"),
      row("ccc", { revokedAt: "2026-11-05T00:00:00Z" }),
      row("dddd", { expired: true }),
      row("eeeee", { scopes: ["calendar-feed", "metrics"] }),
      row("ffffff", { scopes: ["compat:radarr"] }),
    ], now);
    expect(links.map((link) => link.id)).toEqual(["bb", "a"]);
  });
});

const now = Date.parse("2026-11-09T12:00:00Z");
const base = { revokedAt: null, expired: false, expiresAt: null as string | null };
describe("tokenLifeState (ST100)", () => {
  it("warns within seven days of expiry", () => {
    expect(tokenLifeState({ ...base, expiresAt: "2026-11-12T12:00:00Z" }, now)).toBe("expiringSoon");
    expect(tokenLifeState({ ...base, expiresAt: "2026-12-30T12:00:00Z" }, now)).toBe("active");
    expect(tokenLifeState(base, now)).toBe("active");
  });
  it("revoked and server-expired win; unparseable or past expiry fails closed", () => {
    expect(tokenLifeState({ ...base, revokedAt: "x", expiresAt: "2026-11-10T00:00:00Z" }, now)).toBe("revoked");
    expect(tokenLifeState({ ...base, expired: true, expiresAt: "2027-01-01T00:00:00Z" }, now)).toBe("expired");
    expect(tokenLifeState({ ...base, expiresAt: "soon" }, now)).toBe("expired");
    expect(tokenLifeState({ ...base, expiresAt: "2026-11-01T00:00:00Z" }, now)).toBe("expired");
  });
});
