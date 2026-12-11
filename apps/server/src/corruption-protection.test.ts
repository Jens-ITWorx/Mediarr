import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  captureDurableMediaIntegrityEvidence,
  canReuseMediaIntegrityEvidence,
} from "@mediarr/storage";
import { persistedFullDecodeCorruption } from "./services/corruptionEvidence.js";

let directory = "";
let file = "";
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "mediarr-protection-cache-"));
  file = path.join(directory, "owned.flac");
  await writeFile(file, "owned deterministic corruption-protocol fixture");
});
afterEach(async () => {
  if (!directory) return;
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(tmpdir()) ||
    !path.basename(resolved).startsWith("mediarr-protection-cache-")
  )
    throw new Error("Refuse cleanup outside the owned temporary fixture directory");
  await rm(resolved, { recursive: true, force: true });
});

async function currentRecord() {
  const captured = await captureDurableMediaIntegrityEvidence(file, {
    hasAudio: true,
    toolVersionRunner: async () => "owned fixture ffmpeg",
    corruptionRunner: async () => ({
      ok: false,
      failureKind: "decode_frame_errors",
      contentProtection: "clear" as const,
      verifiedAudio: { container: "flac", codec: "flac" },
    }),
  });
  if (!captured.record) throw new Error("Owned fixture changed");
  return {
    ...captured.record,
    evidence: { ...captured.record.evidence, contentProtection: "clear" as const },
  };
}

it("holds historical full-decode repair evidence without a content-protection witness", async () => {
  const current = await currentRecord();
  expect(persistedFullDecodeCorruption(JSON.stringify({ integrity: current }))).toBeTruthy();
  const { contentProtection: _protection, ...oldEvidence } = current.evidence;
  const legacy = { ...current, evidence: oldEvidence };
  expect(persistedFullDecodeCorruption(JSON.stringify({ integrity: legacy }))).toBeNull();
});

it("refreshes old corrupt caches even with matching source and positive audio identity", async () => {
  const current = await currentRecord();
  expect(canReuseMediaIntegrityEvidence(current, current.source)).toBe(true);
  const { contentProtection: _protection, ...oldEvidence } = current.evidence;
  const legacy = { ...current, evidence: oldEvidence };
  expect(canReuseMediaIntegrityEvidence(legacy, legacy.source)).toBe(false);
  expect(
    canReuseMediaIntegrityEvidence(
      {
        ...legacy,
        evidence: { ...legacy.evidence, status: "healthy" },
      },
      legacy.source
    )
  ).toBe(true);
});

it("does not turn unproven or encrypted runner failures into corruption authority", async () => {
  for (const contentProtection of [undefined, "encrypted", "unknown"] as const) {
    const captured = await captureDurableMediaIntegrityEvidence(file, {
      hasAudio: true,
      toolVersionRunner: async () => "owned fixture ffmpeg",
      corruptionRunner: async () => ({
        ok: false,
        failureKind: "decode_frame_errors",
        ...(contentProtection ? { contentProtection } : {}),
        verifiedAudio: { container: "flac", codec: "flac" },
      }),
    });
    expect(captured.record?.evidence.status).toBe("unavailable");
    expect(
      persistedFullDecodeCorruption(JSON.stringify({ integrity: captured.record }))
    ).toBeNull();
  }
});

it("retains explicit clear-content provenance with newly captured full-decode evidence", async () => {
  const captured = await captureDurableMediaIntegrityEvidence(file, {
    hasAudio: true,
    toolVersionRunner: async () => "owned fixture ffmpeg",
    corruptionRunner: async () => ({
      ok: false,
      failureKind: "decode_frame_errors",
      contentProtection: "clear" as const,
      verifiedAudio: { container: "flac", codec: "flac" },
    }),
  });
  expect(captured.record?.evidence).toMatchObject({
    status: "corrupt",
    corruptionChecked: true,
    contentProtection: "clear",
  });
});
