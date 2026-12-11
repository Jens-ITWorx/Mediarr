import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { archiveReceiptMatches, claimArchiveFlow, partitionArchivedProfiles, readArchiveProfiles, settleArchiveFlow, type ArchiveFlow } from "./profile-archive-flow.js";
const id = "11111111-1111-4111-8111-111111111111", operationId = "22222222-2222-4222-8222-222222222222", before = "2026-11-07T12:00:00.000Z", after = "2026-11-07T12:00:00.001Z";
const intent = { id, archived: false, expectedUpdatedAt: before };
const receipt = { id, operationId, archived: false, archivedAt: null, reviewedUpdatedAt: before, updatedAt: after };
const profile = { id, name: "Saved profile", archivedAt: before, updatedAt: before, isDefault: false };
describe("ST024 canonical archive receipt", () => {
  it("accepts exact fresh/no-op receipts and rejects foreign, incoherent, sparse or extra fields", () => {
    expect(archiveReceiptMatches(receipt, intent, operationId)).toBe(true);
    expect(archiveReceiptMatches({ ...receipt, updatedAt: before }, intent, operationId)).toBe(true);
    for (const changed of [{ ...receipt, id: operationId }, { ...receipt, operationId: id }, { ...receipt, archived: true }, { ...receipt, archivedAt: before }, { ...receipt, reviewedUpdatedAt: after }, { id, archivedAt: null, updatedAt: after }, { ...receipt, unreviewed: true }]) expect(archiveReceiptMatches(changed, intent, operationId)).toBe(false);
  });
  it("binds archive and restore independently", () => {
    const archive = { ...intent, archived: true };
    expect(archiveReceiptMatches({ ...receipt, archived: true, archivedAt: after }, archive, operationId)).toBe(true);
    expect(archiveReceiptMatches(receipt, archive, operationId)).toBe(false);
  });
});
describe("ST024 durable actor-scoped operation", () => {
  it("claims synchronously so two same-turn submissions admit only one operation", () => {
    const client = new QueryClient(), key = ["profile-archive-flow", "actor", false, "admin"];
    client.setQueryData<ArchiveFlow | null>(key, null);
    let admitted = 0;
    for (const op of [operationId, id]) client.setQueryData<ArchiveFlow | null>(key, old => { const next = claimArchiveFlow(old, op, intent); if (next) admitted++; return next ?? old; });
    expect(admitted).toBe(1); expect(client.getQueryData<ArchiveFlow>(key)?.operationId).toBe(operationId); client.clear();
  });
  it("blocks pending/uncertain/reviewed but allows another action after a known receipt", () => {
    const flow = claimArchiveFlow(null, operationId, intent)!;
    for (const stage of ["preflight", "issued", "uncertain", "reviewed"] as const) expect(claimArchiveFlow({ ...flow, stage }, id, intent)).toBeNull();
    expect(claimArchiveFlow({ ...flow, stage: "saved" }, id, intent)?.operationId).toBe(id);
  });
  it("late receipts settle only their own extant scope and never recreate purged caches", () => {
    const client = new QueryClient(), key = ["profile-archive-flow", "actor", false, "admin"], other = ["profile-archive-flow", "actor", true, "admin"];
    const flow = { ...claimArchiveFlow(null, operationId, intent)!, stage: "issued" as const };
    client.setQueryData(key, flow); client.setQueryData(other, { ...flow, operationId: id });
    client.setQueryData<ArchiveFlow | null>(key, old => settleArchiveFlow(old, operationId, "saved"));
    client.setQueryData<ArchiveFlow | null>(other, old => settleArchiveFlow(old, operationId, "saved"));
    expect(client.getQueryData<ArchiveFlow>(key)?.stage).toBe("saved"); expect(client.getQueryData<ArchiveFlow>(other)?.stage).toBe("issued");
    client.removeQueries({ queryKey: key, exact: true });
    client.setQueryData<ArchiveFlow | null>(key, old => settleArchiveFlow(old, operationId, "uncertain"));
    expect(client.getQueryState(key)).toBeUndefined(); client.clear();
  });
});
describe("ST024 explicit archive grouping", () => {
  it("preserves identity/order and separates active, archived and malformed status", () => {
    const active = { ...profile, id: "active", archivedAt: null }, unknown = { ...profile, id: "unknown", archivedAt: "not-a-date" };
    const groups = partitionArchivedProfiles([active, profile, unknown]);
    expect(groups.active).toEqual([active]); expect(groups.archived).toEqual([profile]); expect(groups.unknown).toEqual([unknown]);
    expect(groups.archived[0]).toBe(profile);
  });
  it("rejects malformed or duplicate fresh evidence instead of clearing uncertain state", () => {
    expect(readArchiveProfiles({ profiles: [profile] })).toEqual([profile]);
    for (const value of [{ profiles: [profile, profile] }, { profiles: [{ ...profile, archivedAt: false }] }, { profiles: [{ ...profile, updatedAt: "invalid" }] }, {}]) expect(readArchiveProfiles(value)).toBeNull();
  });
});
