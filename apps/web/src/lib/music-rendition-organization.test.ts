import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  organizationReadPath,
  parseOrganizationReview,
  parseOrganizationAck,
  parseOrganizationCancelAck,
  organizationConfirmBody,
} from "./music-rendition-organization.js";

const target = {
  albumIdentityId: randomUUID(),
  editionId: randomUUID(),
  representationId: randomUUID(),
  trackId: randomUUID(),
  fileAssetId: randomUUID(),
};
const actorId = randomUUID();
const view = () => ({
  version: 1,
  actorUserId: actorId,
  target,
  slotKey: "flac",
  root: { id: randomUUID(), label: "Archive" },
  status: "ready",
  currentRelativePath: "old.flac",
  proposedRelativePath: "Artist/Album/Track.flac",
  reviewToken: "a".repeat(64),
  access: { canOrganize: true, reason: null },
});
describe("exact rendition organization intent", () => {
  it("binds the read to edition and file as well as its route scope", () => {
    const url = new URL(organizationReadPath(target, "review"), "http://fixture");
    expect(url.searchParams.get("editionId")).toBe(target.editionId);
    expect(url.searchParams.get("fileAssetId")).toBe(target.fileAssetId);
    expect(url.pathname).toContain(
      `/representations/${target.representationId}/tracks/${target.trackId}/`
    );
  });
  it.each(["albumIdentityId", "editionId", "representationId", "trackId", "fileAssetId"] as const)(
    "refuses a different %s",
    (field) => {
      expect(() =>
        parseOrganizationReview(
          { ...view(), target: { ...target, [field]: randomUUID() } },
          target,
          actorId
        )
      ).toThrow();
    }
  );
  it("refuses actor adoption and caller-invented path fields", () => {
    expect(() =>
      parseOrganizationReview({ ...view(), actorUserId: randomUUID() }, target, actorId)
    ).toThrow();
    expect(() =>
      parseOrganizationReview({ ...view(), absolutePath: "/private" }, target, actorId)
    ).toThrow();
  });
  it("posts only an eligible exact reviewed token", () => {
    const review = parseOrganizationReview(view(), target, actorId);
    expect(organizationConfirmBody(review)).toEqual({
      version: 1,
      editionId: target.editionId,
      fileAssetId: target.fileAssetId,
      reviewToken: "a".repeat(64),
    });
    expect(() =>
      organizationConfirmBody({ ...review, access: { canOrganize: false, reason: "Observe" } })
    ).toThrow();
  });
  it("scopes recovery acknowledgements to their exact plan", () => {
    const ack = { version: 1, target, planId: `rename-${"b".repeat(64)}`, jobId: randomUUID() };
    expect(parseOrganizationAck(ack, target, ack.planId)).toEqual(ack);
    expect(() => parseOrganizationAck(ack, target, `rename-${"c".repeat(64)}`)).toThrow();
    expect(() =>
      parseOrganizationAck({ ...ack, target: { ...target, fileAssetId: randomUUID() } }, target)
    ).toThrow();
  });
  it("accepts only an exact cancellation receipt, never a job acknowledgement or another target", () => {
    const ack = { version: 1, target, planId: `rename-${"d".repeat(64)}`, status: "cancelled" };
    expect(parseOrganizationCancelAck(ack, target, ack.planId)).toEqual(ack);
    expect(() => parseOrganizationCancelAck(ack, target, `rename-${"e".repeat(64)}`)).toThrow();
    expect(() =>
      parseOrganizationCancelAck(
        { ...ack, target: { ...target, fileAssetId: randomUUID() } },
        target,
        ack.planId
      )
    ).toThrow();
    expect(() =>
      parseOrganizationCancelAck({ ...ack, jobId: randomUUID() }, target, ack.planId)
    ).toThrow();
    expect(() =>
      parseOrganizationCancelAck({ ...ack, status: "completed" }, target, ack.planId)
    ).toThrow();
  });
});
