import { describe, expect, it } from "vitest";
import { videoUpgradeProtectionSnapshotSchema, videoUpgradeProtectionWriteSchema, videoUpgradeProtectionReceiptSchema } from "./video-upgrade-protection.js";
const id = "11111111-1111-4111-8111-111111111111", operationId = "22222222-2222-4222-8222-222222222222", revision = "a".repeat(64);
const snapshot = { kind: "movie", id, protected: false, revision, updatedAt: null, activationState: "available" };
describe("title upgrade protection contract", () => {
  it("allows initial pure-read evidence without manufacturing an update time", () => { expect(videoUpgradeProtectionSnapshotSchema.parse(snapshot)).toEqual(snapshot); });
  it("requires explicit reviewed revision and operation identity", () => { expect(videoUpgradeProtectionWriteSchema.safeParse({ protected: true }).success).toBe(false); expect(videoUpgradeProtectionWriteSchema.safeParse({ protected: true, expectedRevision: revision, operationId }).success).toBe(true); });
  it("does not admit profile/monitor/acquisition overrides", () => { expect(videoUpgradeProtectionWriteSchema.safeParse({ protected: true, expectedRevision: revision, operationId, acquire: true }).success).toBe(false); });
  it("receipts require the reviewed revision and exact snapshot shape", () => { expect(videoUpgradeProtectionReceiptSchema.safeParse({ operationId, reviewedRevision: revision, snapshot }).success).toBe(true); expect(videoUpgradeProtectionReceiptSchema.safeParse({ operationId, snapshot }).success).toBe(false); expect(videoUpgradeProtectionSnapshotSchema.safeParse({ ...snapshot, activationState: "done" }).success).toBe(false); });
});
