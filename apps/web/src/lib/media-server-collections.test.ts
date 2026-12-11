import { describe, expect, it } from "vitest";
import {
  collectionLibrariesSchema,
  mediaCollectionAckSchema,
  mediaCollectionBusy,
  mediaCollectionStatusSchema,
  readMediaCollectionPreview,
  type MediaCollectionRequest,
} from "./media-server-collections.js";
const id = "11111111-1111-4111-8111-111111111111",
  member = "22222222-2222-4222-8222-222222222222",
  token = "33333333-3333-4333-8333-333333333333";
const request: MediaCollectionRequest = {
  sourceKind: "collection",
  sourceId: id,
  domain: "movie",
  libraryId: "section1",
  autoEnabled: false,
};
const now = Date.parse("2026-11-16T12:00:00Z");
const base = {
  status: "ready",
  previewToken: token,
  expiresAt: "2026-11-16T12:10:00Z",
  ruleId: id,
  source: {
    sourceKind: request.sourceKind,
    sourceId: request.sourceId,
    domain: request.domain,
    libraryId: request.libraryId,
  },
  sourceTitle: "My collection",
  title: "My collection [Mediarr]",
  autoEnabled: false,
  action: "create",
  reasonCodes: [],
  memberCount: 1,
  currentMemberCount: 0,
  additions: 1,
  removals: 0,
  members: [{ identityId: member, title: "A title" }],
};
describe("reviewed native collection evidence", () => {
  it("binds a ready complete preview to exact source, destination, policy and finite expiry", () => {
    expect(readMediaCollectionPreview(base, request, now)).not.toBeNull();
    expect(readMediaCollectionPreview(base, { ...request, libraryId: "other" }, now)).toBeNull();
    expect(readMediaCollectionPreview(base, { ...request, autoEnabled: true }, now)).toBeNull();
    expect(readMediaCollectionPreview(base, { ...request, sourceId: "bad" }, now)).toBeNull();
    expect(readMediaCollectionPreview(base, request, now + 600000)).toBeNull();
    expect(readMediaCollectionPreview({ ...base, accountId: "private" }, request, now)).toBeNull();
  });
  it("keeps unavailable existing native membership null and nonpublishable", () => {
    const held = {
      ...base,
      status: "held",
      action: "update",
      previewToken: null,
      expiresAt: null,
      members: [],
      reasonCodes: ["native-member-limit-or-unavailable"],
      currentMemberCount: null,
      additions: null,
      removals: null,
    };
    const value = readMediaCollectionPreview(held, { ...request, ruleId: id }, now);
    expect(value?.currentMemberCount).toBeNull();
    expect(value?.additions).toBeNull();
    expect(value?.removals).toBeNull();
    expect(
      readMediaCollectionPreview({ ...held, additions: 0 }, { ...request, ruleId: id }, now)
    ).toBeNull();
    expect(
      readMediaCollectionPreview({ ...held, previewToken: token }, { ...request, ruleId: id }, now)
    ).toBeNull();
    expect(
      readMediaCollectionPreview({ ...held, status: "ready" }, { ...request, ruleId: id }, now)
    ).toBeNull();
  });
  it("accepts the bounded 101-member held sentinel without allowing oversized publication", () => {
    const held = {
      ...base,
      status: "held",
      previewToken: null,
      expiresAt: null,
      reasonCodes: ["source-member-limit"],
      memberCount: 101,
      additions: 101,
      members: [],
    };
    expect(readMediaCollectionPreview(held, request, now)?.memberCount).toBe(101);
    expect(
      readMediaCollectionPreview(
        {
          ...held,
          status: "ready",
          previewToken: token,
          expiresAt: base.expiresAt,
          reasonCodes: [],
        },
        request,
        now
      )
    ).toBeNull();
    expect(readMediaCollectionPreview({ ...held, memberCount: 102 }, request, now)).toBeNull();
  });
  it("accepts canonical conflict holds but never emits a usable token", () => {
    const value = readMediaCollectionPreview(
      {
        ...base,
        status: "held",
        previewToken: null,
        expiresAt: null,
        reasonCodes: ["source-identity-conflict"],
        members: [],
      },
      request,
      now
    );
    expect(value?.status).toBe("held");
    expect(value?.previewToken).toBeNull();
  });
  it("rejects incomplete, duplicated or contradictory member accounting", () => {
    for (const patch of [
      { members: [] },
      { memberCount: 2, members: [base.members[0], base.members[0]], additions: 2 },
      { currentMemberCount: 1 },
      { additions: 0 },
      { removals: 1 },
    ])
      expect(readMediaCollectionPreview({ ...base, ...patch }, request, now)).toBeNull();
    const update = { ...base, action: "update", currentMemberCount: 2, additions: 0, removals: 1 };
    expect(readMediaCollectionPreview(update, { ...request, ruleId: id }, now)).not.toBeNull();
    expect(readMediaCollectionPreview(update, { ...request, ruleId: member }, now)).toBeNull();
  });
  it("drops native paths from library choice state and keeps only public acknowledgement fields", () => {
    expect(
      collectionLibrariesSchema.parse({
        libraries: [{ id: "a", name: "Films", kind: "movie", paths: ["/secret/path"] }],
      })
    ).toEqual({ libraries: [{ id: "a", name: "Films", kind: "movie" }] });
    expect(
      mediaCollectionAckSchema.safeParse({ jobId: id, ruleId: member, operationId: token }).success
    ).toBe(true);
    expect(
      mediaCollectionAckSchema.safeParse({
        jobId: id,
        ruleId: member,
        operationId: token,
        nativeId: "private",
      }).success
    ).toBe(false);
  });
  it("polls only active lightweight managed status rather than native catalogue reads", () => {
    const value = mediaCollectionStatusSchema.parse({
      id,
      sourceKind: "collection",
      sourceId: member,
      domain: "movie",
      libraryId: "section1",
      title: "Managed",
      revision: id,
      policyRevision: member,
      status: "ready",
      autoEnabled: false,
      updatedAt: "2026-11-16T12:00:00Z",
      integrationId: token,
      operation: null,
    });
    expect(mediaCollectionBusy(value)).toBe(false);
    expect(mediaCollectionBusy({ ...value, status: "queued" })).toBe(true);
    expect(mediaCollectionBusy({ ...value, status: "uncertain" })).toBe(false);
  });
});
