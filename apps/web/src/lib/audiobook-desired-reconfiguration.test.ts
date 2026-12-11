import { afterEach, expect, it, vi } from "vitest";
import type { AudiobookDesiredSettingsReview } from "@mediarr/contracts";
import {
  assertAudiobookDesiredReconfigurationMatches,
  assertAudiobookDesiredReconfigurationPersistence,
  assertAudiobookDesiredReconfigurationPreflight,
  audiobookDesiredReconfigurationActor,
  audiobookDesiredReconfigurationPath,
  audiobookDesiredReconfigurationQuery,
  getAudiobookDesiredReconfiguration,
  parseAudiobookDesiredReconfigurationReview,
  putAudiobookDesiredReconfiguration,
  type AudiobookDesiredReconfigurationSelection,
} from "./audiobook-desired-reconfiguration.js";

const editionId = "00000000-0000-4000-8000-000000000001";
const rootId = "00000000-0000-4000-8000-000000000002";
const oldRootId = "00000000-0000-4000-8000-000000000003";
const sha = (letter: string) => letter.repeat(64);
const selection: AudiobookDesiredReconfigurationSelection = {
  qualityProfile: { kind: "current" },
  rootFolder: { kind: "value", value: rootId },
  audioTarget: { kind: "current" },
};

function settings(): AudiobookDesiredSettingsReview {
  const stored = { qualityProfileId: null, rootFolderId: oldRootId, audioTarget: null };
  const assignment = { ...stored, rootFolderId: rootId };
  return {
    editionId,
    snapshot: {
      editionId,
      source: "desired",
      sequence: 4,
      createdAt: "2026-10-01T12:00:00.000Z",
      updatedAt: "2026-10-10T12:00:00.000Z",
      revision: sha("a"),
      assignment: stored,
    },
    assignment,
    editable: false,
    reason: "Populated Edition requires separate reconfiguration.",
    resolvedProfileId: rootId,
    audioPolicy: { version: 1, target: { version: 1, tier: "lossless", codec: "flac" } },
    libraryRoot: "/audio/selected",
    rootOptions: [
      { id: oldRootId, label: "Old root", path: "/audio/old" },
      { id: rootId, label: "Selected root", path: "/audio/selected" },
    ],
    rootOptionsTruncated: false,
    revision: sha("b"),
    policyRevision: sha("c"),
    rootRevision: sha("d"),
  };
}

function review() {
  return {
    version: 1 as const,
    purpose: "populated-desired-settings" as const,
    settings: settings(),
    readiness: {
      populated: true,
      editable: true,
      blockers: [],
      revision: sha("e"),
      materialRevision: sha("f"),
    },
    jobHistoryRevision: sha("1"),
    canSave: true,
    reason: null,
    revision: sha("2"),
  };
}

function baselineReview() {
  const value = review();
  value.settings.assignment = value.settings.snapshot.assignment;
  value.settings.libraryRoot = "/audio/old";
  return value;
}

function acknowledgement() {
  const initial = review();
  const saved = structuredClone(initial);
  if (saved.settings.snapshot.source !== "desired") throw new Error("Expected desired fixture");
  saved.settings.snapshot = {
    ...saved.settings.snapshot,
    sequence: saved.settings.snapshot.sequence + 1,
    updatedAt: "2026-10-19T12:00:00.000Z",
    revision: sha("3"),
    assignment: saved.settings.assignment,
  };
  saved.revision = sha("4");
  return saved;
}

afterEach(() => vi.unstubAllGlobals());

it("refuses a save-enabled envelope with unsettled material", () => {
  const value = {
    ...review(),
    readiness: { ...review().readiness, editable: false, blockers: ["job_active"] },
  };
  expect(() => parseAudiobookDesiredReconfigurationReview(value, editionId, selection)).toThrow();
});

it.each(["material", "jobs"])(
  "refuses changed %s in a valid-shaped acknowledgement",
  async (kind) => {
    const ack = acknowledgement();
    if (kind === "material") ack.readiness.materialRevision = sha("9");
    else ack.jobHistoryRevision = sha("9");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(ack))
    );
    await expect(
      putAudiobookDesiredReconfiguration(editionId, review(), selection)
    ).rejects.toThrow();
  }
);

it("binds current administrator session and MFA state and rejects expiry or enrollment", () => {
  const session = {
    user: { id: "admin-id", username: "fixture", role: "admin" as const },
    expiresAt: "2099-01-01T00:00:00.000Z",
    mfaRequired: false,
    mfaVerifiedAt: null,
    stepUpExpiresAt: null,
    mfaEnrollmentRequired: false,
    mfaPolicy: "optional" as const,
  };
  const actor = audiobookDesiredReconfigurationActor(session, Date.UTC(2026, 9, 19));
  expect(
    audiobookDesiredReconfigurationActor(
      { ...session, mfaVerifiedAt: "2026-10-19T12:00:00.000Z" },
      Date.UTC(2026, 9, 19)
    )
  ).not.toBe(actor);
  expect(() =>
    audiobookDesiredReconfigurationActor({ ...session, expiresAt: "2020-01-01T00:00:00.000Z" })
  ).toThrow();
  expect(() =>
    audiobookDesiredReconfigurationActor({ ...session, mfaEnrollmentRequired: true })
  ).toThrow();
  expect(() =>
    audiobookDesiredReconfigurationActor({ ...session, user: { ...session.user, role: "user" } })
  ).toThrow();
});

it("reuses desired-settings choice encoding while binding a populated Edition review", () => {
  expect(audiobookDesiredReconfigurationPath(editionId)).toBe(
    `/audiobooks/${editionId}/desired-reconfiguration`
  );
  expect(
    audiobookDesiredReconfigurationQuery({
      qualityProfile: { kind: "current" },
      rootFolder: { kind: "current" },
      audioTarget: { kind: "current" },
    })
  ).toBe("");
  expect(
    new URLSearchParams(audiobookDesiredReconfigurationQuery(selection)).get("rootFolderId")
  ).toBe(rootId);
  expect(
    audiobookDesiredReconfigurationQuery({
      qualityProfile: { kind: "default" },
      rootFolder: { kind: "default" },
      audioTarget: { kind: "default" },
    })
  ).toBe("?qualityProfileId=default&rootFolderId=default&audioTarget=default");
  expect(parseAudiobookDesiredReconfigurationReview(review(), editionId, selection)).toEqual(
    review()
  );
  expect(() => audiobookDesiredReconfigurationPath("../escape")).toThrow();
});

it("rejects pristine, unpopulated, wrong-Edition and stale source/readiness/job reviews", () => {
  expect(() =>
    parseAudiobookDesiredReconfigurationReview(
      { ...review(), settings: { ...settings(), editable: true } },
      editionId,
      selection
    )
  ).toThrow();
  expect(() =>
    parseAudiobookDesiredReconfigurationReview(
      { ...review(), readiness: { ...review().readiness, populated: false } },
      editionId,
      selection
    )
  ).toThrow();
  expect(() =>
    parseAudiobookDesiredReconfigurationReview(review(), oldRootId, selection)
  ).toThrow();
  expect(() =>
    assertAudiobookDesiredReconfigurationMatches(
      { ...baselineReview(), jobHistoryRevision: sha("9") },
      review(),
      selection
    )
  ).toThrow();
  expect(() =>
    assertAudiobookDesiredReconfigurationMatches(
      baselineReview(),
      { ...review(), readiness: { ...review().readiness, materialRevision: sha("9") } },
      selection
    )
  ).toThrow();
  expect(() =>
    assertAudiobookDesiredReconfigurationMatches(
      baselineReview(),
      { ...review(), jobHistoryRevision: sha("9") },
      selection
    )
  ).toThrow();
  expect(() =>
    assertAudiobookDesiredReconfigurationMatches(
      baselineReview(),
      { ...review(), canSave: false, reason: "Selected root is not writable." },
      selection
    )
  ).not.toThrow();
  expect(() =>
    assertAudiobookDesiredReconfigurationPreflight(review(), {
      ...review(),
      settings: { ...settings(), policyRevision: sha("9") },
    })
  ).toThrow();
});

it("reads the exact candidate with same-origin no-store semantics", async () => {
  const request = vi.fn(async () => Response.json(review()));
  vi.stubGlobal("fetch", request);
  await expect(getAudiobookDesiredReconfiguration(editionId, selection)).resolves.toEqual(review());
  const [url, options] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(
    `/api/v1/audiobooks/${editionId}/desired-reconfiguration?rootFolderId=${rootId}`
  );
  expect(options.credentials).toBe("same-origin");
  expect(options.cache).toBe("no-store");
});

it("sends one strict CAS write and accepts only the exact persisted HTTP 200 envelope", async () => {
  const request = vi.fn(async () => Response.json(acknowledgement()));
  vi.stubGlobal("fetch", request);
  expect(await putAudiobookDesiredReconfiguration(editionId, review(), selection)).toEqual(
    acknowledgement()
  );
  const [url, options] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(`/api/v1/audiobooks/${editionId}/desired-reconfiguration`);
  expect(options.method).toBe("PUT");
  expect(options.credentials).toBe("same-origin");
  expect(JSON.parse(options.body as string)).toEqual({
    assignment: review().settings.assignment,
    expectedRevision: review().revision,
  });
  for (const status of [202, 204, 403, 409, 503]) {
    request.mockImplementationOnce(async () => new Response(null, { status }));
    await expect(
      putAudiobookDesiredReconfiguration(editionId, review(), selection)
    ).rejects.toThrow(`HTTP ${status}`);
  }
  expect(request).toHaveBeenCalledTimes(6);
});

it("keeps read-only candidate reviews out of the write path", async () => {
  const request = vi.fn(async () => Response.json(acknowledgement()));
  vi.stubGlobal("fetch", request);
  await expect(
    putAudiobookDesiredReconfiguration(
      editionId,
      { ...review(), canSave: false, reason: "An active job is present." },
      selection
    )
  ).rejects.toThrow("An active job is present.");
  expect(request).not.toHaveBeenCalled();
});

it("requires the fresh persisted envelope to match the exact acknowledgement", () => {
  expect(() =>
    assertAudiobookDesiredReconfigurationPersistence(acknowledgement(), acknowledgement())
  ).not.toThrow();
  expect(() =>
    assertAudiobookDesiredReconfigurationPersistence(
      { ...acknowledgement(), jobHistoryRevision: sha("9") },
      acknowledgement()
    )
  ).toThrow();
});
