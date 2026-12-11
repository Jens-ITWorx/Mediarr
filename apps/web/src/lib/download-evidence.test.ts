import { describe, expect, it } from "vitest";
import type { DownloadRow } from "@mediarr/contracts/list-responses";
import { landingView, queueText, removalSafety, trackerProblem } from "./download-evidence.js";
import { t } from "../i18n/messages.js";
import { formatBytes } from "./format.js";

const transfer = (over: Partial<NonNullable<DownloadRow["transfer"]>> = {}): NonNullable<DownloadRow["transfer"]> => ({
  state: "downloading",
  sizeBytes: 100,
  downloadedBytes: 0,
  ratio: null,
  seeding: false,
  lastSeenAt: "2026-11-10T00:00:00Z",
  ...over,
});

describe("trackerProblem (OP038)", () => {
  it("flags an unregistered torrent from the tracker status or the client error", () => {
    expect(trackerProblem({ status: "downloading", transfer: transfer({ trackerState: "Error: Unregistered torrent" }) })?.kind).toBe("unregistered");
    expect(trackerProblem({ status: "downloading", transfer: transfer({ errorMessage: "Torrent not registered with this tracker" }) })?.kind).toBe("unregistered");
  });

  it("flags a tracker error but not a healthy announce", () => {
    expect(trackerProblem({ status: "downloading", transfer: transfer({ trackerState: "Error: Connection timed out" }) })?.kind).toBe("trackerError");
    expect(trackerProblem({ status: "downloading", transfer: transfer({ trackerState: "Announce OK" }) })).toBeNull();
  });

  it("keeps the client's own words and stays silent without tracker text or after the grab ended", () => {
    const problem = trackerProblem({ status: "sent", transfer: transfer({ trackerState: "unregistered torrent" }) });
    expect(problem?.message).toBe("unregistered torrent");
    expect(problem?.explanation).toBe(t("downloadEvidence.tracker.unregistered"));
    expect(trackerProblem({ status: "downloading", transfer: transfer() })).toBeNull();
    expect(trackerProblem({ status: "downloading", transfer: null })).toBeNull();
    expect(trackerProblem({ status: "imported", transfer: transfer({ trackerState: "unregistered torrent" }) })).toBeNull();
  });

  it("does not treat a local client error as a tracker problem", () => {
    expect(trackerProblem({ status: "downloading", transfer: transfer({ errorMessage: "client state: missingFiles" }) })).toBeNull();
  });
});

describe("queueText (OP125)", () => {
  it("names the place and the expected start", () => {
    expect(queueText({ queue: { position: 4, expectedStartSeconds: 1500 } })).toBe(
      `${t("downloadEvidence.queue.place", { position: 4 })} · ${t("downloadEvidence.queue.startAfter", { duration: t("activityHints.minutes", { value: 25 }) })}`
    );
  });

  it("says unknown instead of guessing", () => {
    expect(queueText({ queue: { position: null, expectedStartSeconds: null } })).toBe(
      `${t("downloadEvidence.queue.placeUnknown")} · ${t("downloadEvidence.queue.startUnknown")}`
    );
    expect(queueText({ queue: { position: 1, expectedStartSeconds: 10 } })).toContain(t("downloadEvidence.queue.startSoon"));
    expect(queueText({ queue: null })).toBeNull();
    expect(queueText({})).toBeNull();
  });
});

const outcome = (files: NonNullable<DownloadRow["importOutcome"]>["files"], totalFiles = files.length): NonNullable<DownloadRow["importOutcome"]> => ({
  planStatus: "completed",
  totalFiles,
  files,
});

describe("landingView (OP063)", () => {
  it("lists path, size and method for an imported row", () => {
    const view = landingView({
      status: "imported",
      importOutcome: outcome([{ path: "/lib/Dune.mkv", sizeBytes: 4_000_000, mode: "hardlink", placed: true }], 3),
    });
    expect(view).toEqual({
      files: [{ path: "/lib/Dune.mkv", size: formatBytes(4_000_000), mode: t("downloadEvidence.mode.hardlink"), placed: true }],
      more: 2,
    });
  });

  it("is empty (not recorded) for an imported row without a plan and absent otherwise", () => {
    expect(landingView({ status: "imported", importOutcome: null })).toEqual({ files: [], more: 0 });
    expect(landingView({ status: "failed", importOutcome: null })).toBeNull();
  });

  it("does not invent a size or method", () => {
    const view = landingView({ status: "imported", importOutcome: outcome([{ path: "/x", sizeBytes: null, mode: null, placed: false }]) });
    expect(view?.files[0]).toEqual({ path: "/x", size: t("downloadEvidence.sizeUnknown"), mode: t("downloadEvidence.mode.unknown"), placed: false });
  });
});

describe("removalSafety (OP039)", () => {
  const seeding = transfer({ state: "completed", seeding: true, ratio: 0.4 });
  const placed = (mode: "hardlink" | "reflink" | "copy" | "move" | null) => outcome([{ path: "/lib/a.mkv", sizeBytes: 1, mode, placed: true }]);

  it("is shown only in a seeding context", () => {
    expect(removalSafety({ status: "imported", transfer: transfer({ seeding: false }), seedRatioGoal: null, importOutcome: placed("hardlink") })).toBeNull();
    expect(removalSafety({ status: "imported", transfer: null, seedRatioGoal: 2, importOutcome: placed("hardlink") })).toBeNull();
  });

  it("says a hardlink or a copy keeps the library file", () => {
    expect(removalSafety({ status: "imported", transfer: seeding, seedRatioGoal: 2, importOutcome: placed("hardlink") })).toEqual({ tone: "safe", text: t("downloadEvidence.removal.hardlink") });
    expect(removalSafety({ status: "imported", transfer: seeding, seedRatioGoal: 2, importOutcome: placed("copy") })?.text).toBe(t("downloadEvidence.removal.copy"));
    expect(removalSafety({ status: "imported", transfer: seeding, seedRatioGoal: 2, importOutcome: placed("reflink") })?.tone).toBe("safe");
  });

  it("warns for a move, an unfinished import and an unknown method", () => {
    expect(removalSafety({ status: "imported", transfer: seeding, seedRatioGoal: null, importOutcome: placed("move") })?.tone).toBe("caution");
    expect(removalSafety({ status: "completed", transfer: seeding, seedRatioGoal: null, importOutcome: null })).toEqual({ tone: "unsafe", text: t("downloadEvidence.removal.notImported") });
    expect(removalSafety({ status: "imported", transfer: seeding, seedRatioGoal: null, importOutcome: null })?.tone).toBe("unknown");
    expect(removalSafety({ status: "imported", transfer: seeding, seedRatioGoal: null, importOutcome: placed(null) })?.tone).toBe("unknown");
    expect(removalSafety({
      status: "completed",
      transfer: seeding,
      seedRatioGoal: null,
      importOutcome: outcome([{ path: "/lib/a.mkv", sizeBytes: 1, mode: "hardlink", placed: false }]),
    })?.tone).toBe("unsafe");
  });
});
