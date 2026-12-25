import { describe, expect, it } from "vitest";
import { MutationGuard, type RuntimeModeService } from "../services/operations.js";
import { DENY_ALL_CONFIG_IMPORT_INVENTORY, isReviewedConfigImportOp } from "./observeConfigImport.js";

const modes = {
  get: async () => "normal",
  semantics: async () => ({ allowsNewAcquisition: true, allowsBackground: true, allowsDestructive: true, allowsNewWork: true, impact: [] }),
} as unknown as RuntimeModeService;
const guard = (denyAll: boolean) => new MutationGuard(modes, async () => denyAll);

describe("configuration import under Observe (owner decision 2026-11-11)", () => {
  it("lists only the exact reviewed configuration operations", () => {
    expect(DENY_ALL_CONFIG_IMPORT_INVENTORY.map((entry) => entry.op).sort()).toEqual([
      "download-client.prepare-deluge-replacement",
      "download-client.prepare-deluge-video-labels",
      "download-client.prepare-identity-paths",
      "library.prepare-empty-movie-root",
      "migration.arr.apply",
      "migration.arr.backup",
      "migration.arr.profile-roots.apply",
      "migration.arr.quality-bases.apply",
      "migration.arr.subtitle-default",
      "migration.daily-services.apply",
      "migration.prowlarr.credentials.apply",
      "migration.prowlarr.takeover",
      "migration.registration-root.apply",
      "operations.attention.resolve-deluge-rejection",
    ]);
    for (const entry of DENY_ALL_CONFIG_IMPORT_INVENTORY) expect(entry.rationale.length, entry.op).toBeGreaterThan(20);
  });

  it("grants the reviewed ops as mutations under deny-all", async () => {
    for (const { op } of DENY_ALL_CONFIG_IMPORT_INVENTORY)
      expect((await guard(true).authorize(op, "mutate")).allowed, op).toBe(true);
  });

  it("keeps every other import path and every other risk class closed under deny-all", async () => {
    for (const op of ["operations.attention.action", "operations.attention.resolve", "migration.apply", "migration.backup", "migration.subtitle-default", "migration.history-import", "import.execute"]) {
      expect(isReviewedConfigImportOp(op), op).toBe(false);
      expect((await guard(true).authorize(op, "mutate")).allowed, op).toBe(false);
    }
    for (const risk of ["acquire", "destructive", "schedule", "maintenance"] as const)
      expect((await guard(true).authorize("migration.arr.apply", risk)).allowed, risk).toBe(false);
  });

  it("changes nothing outside deny-all", async () => {
    expect((await guard(false).authorize("migration.arr.apply", "mutate")).allowed).toBe(true);
    expect((await guard(false).authorize("migration.apply", "mutate")).allowed).toBe(true);
  });
});
