import { describe, expect, it } from "vitest";
import { clientSupportsJobControls } from "./client-job-controls.js";

const view = {
  clients: [
    { id: "qb", kind: "qbittorrent" },
    { id: "hole", kind: "blackhole" },
    { id: "odd", kind: "unknown-kind" },
  ],
  supportedKinds: [
    { kind: "qbittorrent", capabilities: { supportsFilePriorities: true, reportsTrackers: true } },
    {
      kind: "blackhole",
      capabilities: {
        supportsFilePriorities: false,
        reportsTrackers: false,
        supportsReannounce: false,
        supportsSeedPolicy: false,
        supportsMoveCompleted: false,
      },
    },
  ],
};

describe("OP031 per-job controls only where the client has them", () => {
  it("offers the controls for a client that declares one", () => {
    expect(clientSupportsJobControls("qb", view)).toBe(true);
  });

  it("hides them for a client that declares none", () => {
    expect(clientSupportsJobControls("hole", view)).toBe(false);
  });

  it("stays unknown, not hidden, without evidence", () => {
    expect(clientSupportsJobControls("qb", undefined)).toBeNull();
    expect(clientSupportsJobControls("missing", view)).toBeNull();
    expect(clientSupportsJobControls("odd", view)).toBeNull();
    expect(clientSupportsJobControls("qb", { clients: view.clients })).toBeNull();
  });
});
