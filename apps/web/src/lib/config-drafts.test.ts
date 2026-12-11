import { describe, expect, it } from "vitest";
import { applyRequest, parseConfigDrafts } from "./config-drafts.js";

const draft = {
  id: "d1",
  kind: "quality-profile",
  targetId: "hd 1",
  label: "HD",
  payload: { name: "HD", cutoff: "WEBDL-1080p", expectedUpdatedAt: "stale" },
  baseRevision: "2026-11-01T00:00:00.000Z",
  actor: null,
  createdAt: "2026-11-09T00:00:00.000Z",
  updatedAt: "2026-11-09T00:00:00.000Z",
};

describe("config drafts (ST004)", () => {
  it("reads drafts fail-closed and refuses unknown kinds", () => {
    expect(parseConfigDrafts({ drafts: [draft] })).toHaveLength(1);
    expect(() => parseConfigDrafts({ drafts: [{ ...draft, kind: "download-client" }] })).toThrow();
    expect(() => parseConfigDrafts({ drafts: [{ ...draft, payload: [] }] })).toThrow();
    expect(() => parseConfigDrafts(null)).toThrow();
  });

  it("applies through the guarded route with the revision the draft was made against", () => {
    const request = applyRequest(parseConfigDrafts({ drafts: [draft] })[0]!);
    expect(request.path).toBe("/policy/profiles/hd%201");
    expect(request.method).toBe("PUT");
    expect(JSON.parse(request.body)).toMatchObject({ cutoff: "WEBDL-1080p", expectedUpdatedAt: "2026-11-01T00:00:00.000Z" });
  });
});
