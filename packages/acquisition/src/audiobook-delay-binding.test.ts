import { randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAudiobookDelayBinding,
  matchesAudiobookDelayBinding,
  parseAudiobookDelayBinding,
  serializeAudiobookDelayBinding,
} from "./audiobook-delay-binding.js";

const payload = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  editionId: randomUUID(),
  manual: false,
  materialBindingSha256: "a".repeat(64),
  policySha256: "b".repeat(64),
  qualityProfileId: randomUUID(),
  resolvedProfileId: randomUUID(),
  audioTarget: { version: 1, tier: "lossy", codec: "aac" },
  libraryRoot: path.resolve("fixture-audio-library"),
  ...overrides,
});

describe("Audiobook delay binding", () => {
  const descriptor = {
    sequence: 1,
    assignmentSha256: "c".repeat(64),
    rootAuthoritySha256: "d".repeat(64),
  };
  it("retains exact V1 bytes for legacy pick-shaped callers and roundtrips V2 separately", () => {
    const source = payload();
    const legacy = {
      editionId: source.editionId,
      manual: false,
      materialBindingSha256: source.materialBindingSha256,
      libraryRoot: source.libraryRoot,
    };
    const v1 = createAudiobookDelayBinding(legacy);
    expect(serializeAudiobookDelayBinding(v1)).toBe(
      `{"version":1,"editionId":"${source.editionId}","manual":false,"materialBindingSha256":"${"a".repeat(64)}","libraryRoot":${JSON.stringify(source.libraryRoot)}}`
    );
    const v2Source = { ...source, version: 2, desiredAssignment: descriptor };
    const v2 = createAudiobookDelayBinding(v2Source);
    expect(v2).toEqual({ ...v1, version: 2, desiredAssignment: descriptor });
    expect(parseAudiobookDelayBinding(serializeAudiobookDelayBinding(v2))).toEqual(v2);
    expect(matchesAudiobookDelayBinding(v1, v2Source)).toBe(false);
    expect(matchesAudiobookDelayBinding(v2, legacy)).toBe(false);
    const editedPolicy = { ...v2Source, policySha256: "e".repeat(64) };
    expect(matchesAudiobookDelayBinding(v2, editedPolicy)).toBe(true);
    for (const desiredAssignment of [
      { ...descriptor, sequence: 2 },
      { ...descriptor, assignmentSha256: "e".repeat(64) },
      { ...descriptor, rootAuthoritySha256: "e".repeat(64) },
    ])
      expect(matchesAudiobookDelayBinding(v2, { ...v2Source, desiredAssignment })).toBe(false);
  });
  it("refuses unversioned or V1 desired fields, unsupported versions and malformed V2 descriptors", () => {
    const source = payload();
    const { version: _version, ...legacy } = source;
    for (const value of [
      { ...legacy, desiredAssignment: descriptor },
      { ...source, desiredAssignment: descriptor },
      { ...source, version: undefined },
      { ...source, version: 3 },
      { ...source, version: 2 },
      ...[
        null,
        {},
        [],
        { ...descriptor, sequence: 0 },
        { ...descriptor, sequence: 2147483648 },
        { ...descriptor, assignmentSha256: "X".repeat(64) },
        { ...descriptor, source: "desired" },
      ].map((desiredAssignment) => ({ ...source, version: 2, desiredAssignment })),
    ])
      expect(() => createAudiobookDelayBinding(value)).toThrow();
    const v1 = createAudiobookDelayBinding(source);
    for (const value of [
      { ...v1, desiredAssignment: descriptor },
      { ...v1, version: 2 },
      { ...v1, version: 2, desiredAssignment: { ...descriptor, extra: true } },
      { ...v1, version: 2, desiredAssignment: descriptor, policySha256: "f".repeat(64) },
    ])
      expect(() => parseAudiobookDelayBinding(JSON.stringify(value))).toThrow();
  });
  it("projects only the stable automatic target and round-trips a canonical closed payload", () => {
    const source = payload();
    const binding = createAudiobookDelayBinding(source);
    expect(binding).toEqual({
      version: 1,
      editionId: source.editionId,
      manual: false,
      materialBindingSha256: "a".repeat(64),
      libraryRoot: source.libraryRoot,
    });
    const raw = serializeAudiobookDelayBinding(binding);
    expect(parseAudiobookDelayBinding(raw)).toEqual(binding);
  });

  it("requires exact edition/material/root but ignores historical policy fingerprint edits", () => {
    const source = payload();
    const binding = createAudiobookDelayBinding(source);
    const editedPolicyPayload = { ...source, policySha256: "c".repeat(64) };
    expect(matchesAudiobookDelayBinding(binding, editedPolicyPayload)).toBe(true);
    expect(
      matchesAudiobookDelayBinding(binding, {
        ...source,
        materialBindingSha256: "d".repeat(64),
      })
    ).toBe(false);
    expect(
      matchesAudiobookDelayBinding(binding, { ...source, libraryRoot: `${source.libraryRoot}-2` })
    ).toBe(false);
    expect(matchesAudiobookDelayBinding(binding, { ...source, editionId: randomUUID() })).toBe(
      false
    );
  });

  it.each([
    { manual: true },
    { editionId: "not-a-uuid" },
    { materialBindingSha256: "A".repeat(64) },
    { libraryRoot: "relative/path" },
    { libraryRoot: `C:\\unsafe\u0000root` },
  ])("rejects malformed or nonautomatic authority %#", (override) => {
    expect(() => createAudiobookDelayBinding(payload(override))).toThrow();
  });

  it("rejects malformed JSON, unknown keys, and oversized serialized bindings", () => {
    const source = payload();
    const binding = createAudiobookDelayBinding(source);
    expect(() => parseAudiobookDelayBinding("{")).toThrow();
    expect(() => parseAudiobookDelayBinding(JSON.stringify({ ...binding, extra: true }))).toThrow();
    expect(() =>
      parseAudiobookDelayBinding(
        JSON.stringify({ ...binding, libraryRoot: `${path.resolve("x")}\\${"x".repeat(8192)}` })
      )
    ).toThrow();
  });
});
