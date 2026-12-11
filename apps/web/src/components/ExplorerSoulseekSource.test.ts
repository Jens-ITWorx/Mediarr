import { describe, expect, it } from "vitest";
import {
  canStartSoulseekAcquire,
  filterSoulseekCandidates,
  type SoulseekExplorerCandidate,
} from "./ExplorerSoulseekSource.js";
import { isSoulseekTarget } from "../pages/ExplorerPage.js";

const candidate = (id: string, decision: string): SoulseekExplorerCandidate => ({
  id,
  source: "soulseek",
  peer: id,
  folder: `/share/${id}`,
  uploadSpeed: null,
  queueLength: null,
  hasFreeUploadSlot: false,
  audioFileCount: 1,
  totalSizeBytes: 1,
  completeness: null,
  peerScore: 1,
  decision,
  reason: null,
  capturedAt: "2026-10-23T00:00:00.000Z",
});

describe("Explorer Soulseek source", () => {
  it("routes only album targets to the Soulseek source", () => {
    expect(isSoulseekTarget("album:abc")).toBe(true);
    expect(isSoulseekTarget("movie:abc")).toBe(false);
    expect(isSoulseekTarget("audiobook-edition:abc")).toBe(false);
  });

  it.each([
    ["admin", false, true, false, true],
    ["user", false, true, false, false],
    ["admin", true, true, false, false],
    ["admin", null, true, false, false],
    ["admin", false, false, false, false],
    ["admin", false, true, true, false],
  ])(
    "starts a guarded search only for a current admin outside Observe: %s observe=%s configured=%s active=%s",
    (role, observe, configured, jobActive, expected) => {
      expect(canStartSoulseekAcquire({ role, observe, configured, jobActive })).toBe(expected);
    }
  );

  it("filters selected/pending versus rejected peer folders", () => {
    const all = [candidate("a", "selected"), candidate("b", "pending"), candidate("c", "rejected")];
    expect(filterSoulseekCandidates(all, "all")).toHaveLength(3);
    expect(filterSoulseekCandidates(all, "selected").map((c) => c.id)).toEqual(["a", "b"]);
    expect(filterSoulseekCandidates(all, "rejected").map((c) => c.id)).toEqual(["c"]);
  });
});
