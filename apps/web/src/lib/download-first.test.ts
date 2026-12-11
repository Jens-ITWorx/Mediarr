import { describe, expect, it } from "vitest";
import { canDownloadFirst } from "./download-first.js";

const view = (supportsSetPriority: boolean) => ({
  clients: [{ id: "c1", kind: "qbittorrent" }],
  supportedKinds: [{ kind: "qbittorrent", capabilities: { supportsSetPriority } }],
});
const row = (extra: Record<string, unknown> = {}) => ({
  status: "sent",
  queue: { position: 4, expectedStartSeconds: null },
  downloadClientId: "c1",
  externalClientJobId: "hash",
  ...extra,
});

describe("canDownloadFirst (OP028)", () => {
  it("offers it for a queued job at a client that can reorder", () => {
    expect(canDownloadFirst(row() as never, view(true))).toBe(true);
  });
  it("offers nothing when the client cannot reorder or its kind is unknown", () => {
    expect(canDownloadFirst(row() as never, view(false))).toBe(false);
    expect(canDownloadFirst(row() as never, undefined)).toBe(false);
  });
  it("offers nothing outside the queue, at the front, or without a client job", () => {
    expect(canDownloadFirst(row({ queue: null }) as never, view(true))).toBe(false);
    expect(canDownloadFirst(row({ queue: { position: 1, expectedStartSeconds: 0 } }) as never, view(true))).toBe(false);
    expect(canDownloadFirst(row({ externalClientJobId: null }) as never, view(true))).toBe(false);
    expect(canDownloadFirst(row({ status: "completed" }) as never, view(true))).toBe(false);
  });
});
