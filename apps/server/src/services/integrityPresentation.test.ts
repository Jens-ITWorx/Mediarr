import { expect, it } from "vitest";
import { successMessage } from "@mediarr/contracts/success-messages";
import { integrityClassPresentation, integrityPlanPresentation, integrityStepPresentation } from "./integrityPresentation.js";

it("presents bounded Music repairs from public track evidence and holds unknown codecs", () => {
  const id = "corruption.music-rendition-recycle";
  const summary = { domain: "music", format: "aac", codec: "aac", trackTitle: "Owned $& {apiValue0}", artistName: "Owned artist", albumTitle: "Owned album", slotKey: "flac", monitoringPreserved: true, healthyTracksPreserved: true };
  expect(integrityClassPresentation(id).labelMessage?.key).toBe("successMessage.integrity.musicCorruption.label");
  expect(integrityPlanPresentation(id, summary).titleMessage?.params).toEqual({ apiValue0: summary.trackTitle, apiValue1: summary.artistName, apiValue2: summary.albumTitle, apiValue3: summary.slotKey });
  expect(integrityStepPresentation(id, summary, "recycle-music-corruption", {}).descriptionMessage?.key).toBe("successMessage.integrity.musicCorruption.recycleStep");
  expect(integrityStepPresentation(id, summary, "reopen-music-rendition-track", {}).descriptionMessage?.key).toBe("successMessage.integrity.musicCorruption.reopenStep");
  expect(integrityPlanPresentation(id, { ...summary, codec: "unknown", privatePath: "/host/secret" })).toEqual({});
});

it("presents verified non-FLAC audio repairs without exposing private parameters", () => {
  const summary = { domain: "podcast", format: "ogg", codec: "opus", episodeTitle: "Owned", monitoringPreserved: true, attachmentPreserved: true };
  expect(integrityPlanPresentation("corruption.podcast-recycle", summary).titleMessage?.key)
    .toBe("successMessage.integrity.podcastCorruption.title");
  expect(integrityStepPresentation("corruption.podcast-recycle", summary, "recycle-podcast-corruption", {}).descriptionMessage?.key)
    .toBe("successMessage.integrity.podcastCorruption.recycleStep");
  expect(integrityPlanPresentation("corruption.podcast-recycle", { ...summary, codec: "unknown" })).toEqual({});
});

it("describes known class outputs from public evidence without changing that evidence", () => {
  const summary = { owner: 'Provider $& {apiValue0}', recycleRetentionDays: 30, privatePath: "/host/secret" };
  const preconditions = { relativePath: "library/Reader.flac", revision: "a".repeat(64), secret: "/host/secret" };
  const before = structuredClone({ summary, preconditions });
  const title = integrityPlanPresentation("corruption.recycle", summary).titleMessage!;
  const step = integrityStepPresentation("corruption.recycle", summary, "recycle-corrupt-file", preconditions).descriptionMessage!;
  expect(title).toEqual(successMessage("successMessage.integrity.corruption.title", { apiValue0: summary.owner }).displayMessage);
  expect(step.params).toEqual({ apiValue0: "library/Reader.flac", apiValue1: "30", apiValue2: summary.owner });
  expect(JSON.stringify({ title, step })).not.toContain("/host/secret");
  expect({ summary, preconditions }).toEqual(before);
});

it("keeps custom, incomplete and legacy projections opaque instead of guessing from English text", () => {
  expect(integrityClassPresentation("__proto__")).toEqual({});
  expect(integrityClassPresentation("custom-corrupt-file")).toEqual({});
  expect(integrityPlanPresentation("corruption.recycle", { title: "Recycle corrupt file of Reader" })).toEqual({});
  expect(integrityStepPresentation("corruption.recycle", { owner: "Reader" }, "unknown-kind", {})).toEqual({});
  expect(integrityPlanPresentation("corruption.recycle", null as never)).toEqual({});
  expect(integrityStepPresentation("corruption.recycle", {}, "recycle-corrupt-file", null as never)).toEqual({});
});

it("uses whole singular/plural messages and preserves provider names and relative collision paths", () => {
  for (const fileCount of [1, 2]) {
    const summary = { fileCount, integration: { name: "Provider $& {name}", kind: "plex", privateToken: "opaque-secret" } };
    const title = integrityPlanPresentation("media-server.not-listed", summary).titleMessage!;
    expect(title.key).toBe(`successMessage.integrity.mediaServer.title${fileCount === 1 ? "One" : "Many"}`);
    expect(title.params).toEqual({ apiValue0: String(fileCount), apiValue1: summary.integration.name });
    expect(JSON.stringify(title)).not.toContain("opaque-secret");
  }
  const value = integrityPlanPresentation("case-fold-collision.review", { paths: ["Movie/A.mkv", "Movie/a.mkv"] }).titleMessage;
  expect(value?.params).toEqual({ apiValue0: "Movie/A.mkv", apiValue1: "Movie/a.mkv" });
});


it("presents bounded repairs using only their guarded public summary", () => {
  const stale = { file: "owned/file.flac", mediaBytesMutated: false, recoveryEvidenceRetained: true, privatePath: "/private/absolute" };
  const podcast = { domain: "podcast", format: "flac", episodeTitle: "Owned episode $& {apiValue0}", monitoringPreserved: true, attachmentPreserved: true, privatePath: "/private/absolute" };
  const before = structuredClone({ stale, podcast });
  const absent = integrityPlanPresentation("stale-record.forget-absent-unreferenced", stale).titleMessage!;
  const corrupt = integrityPlanPresentation("corruption.podcast-recycle", podcast).titleMessage!;
  expect(absent.params).toEqual({ apiValue0: stale.file });
  expect(corrupt.params).toEqual({ apiValue0: podcast.episodeTitle });
  expect(integrityPlanPresentation("stale-record.forget-absent-unreferenced", { ...stale, mediaBytesMutated: true })).toEqual({});
  expect(integrityPlanPresentation("corruption.podcast-recycle", { ...podcast, format: "unknown" })).toEqual({});
  const steps = [
    integrityStepPresentation("stale-record.forget-absent-unreferenced", stale, "archive-absent-record", {}),
    integrityStepPresentation("corruption.podcast-recycle", podcast, "recycle-podcast-corruption", {}),
    integrityStepPresentation("corruption.podcast-recycle", podcast, "rewant-podcast-gap", {}),
  ];
  expect(steps.every(step => !!step.descriptionMessage)).toBe(true);
  expect(JSON.stringify({ absent, corrupt, steps })).not.toContain("/private/absolute");
  expect({ stale, podcast }).toEqual(before);
});

it("presents exact Audiobook parts from guarded public evidence without leaking private fields", () => {
  const id = "corruption.audiobook-part-recycle";
  const summary = { domain: "audiobook", format: "aac", codec: "aac", workTitle: "Owned $& {apiValue0}", partNumber: 2, partTitle: "Chapter", monitoringPreserved: true, attachmentPreserved: true, privatePath: "/host/private", rootId: "private-root" };
  const before = structuredClone(summary);
  const label = integrityClassPresentation(id);
  expect(label.labelMessage?.key).toBe("successMessage.integrity.audiobookCorruption.label");
  expect(label.descriptionMessage?.key).toBe("successMessage.integrity.audiobookCorruption.description");
  const title = integrityPlanPresentation(id, summary).titleMessage!;
  expect(title.params).toEqual({ apiValue0: "2", apiValue1: summary.workTitle });
  const recycle = integrityStepPresentation(id, summary, "recycle-audiobook-corruption", { privatePath: "/host/private" });
  const reopen = integrityStepPresentation(id, summary, "reopen-audiobook-part", {});
  expect(recycle.descriptionMessage?.key).toBe("successMessage.integrity.audiobookCorruption.recycleStep");
  expect(reopen.descriptionMessage?.key).toBe("successMessage.integrity.audiobookCorruption.reopenStep");
  expect(JSON.stringify({ label, title, recycle, reopen })).not.toMatch(/host|private-root/);
  for (const patch of [{ domain: "podcast" }, { codec: "unknown" }, { partNumber: -1 }, { partNumber: 1.5 }, { workTitle: undefined }, { attachmentPreserved: false }, { monitoringPreserved: false }]) {
    expect(integrityPlanPresentation(id, { ...summary, ...patch })).toEqual({});
  }
  expect(integrityStepPresentation(id, { ...summary, codec: "unknown" }, "recycle-audiobook-corruption", {})).toEqual({});
  expect(integrityStepPresentation(id, summary, "unknown-step", {})).toEqual({});
  expect(summary).toEqual(before);
});
