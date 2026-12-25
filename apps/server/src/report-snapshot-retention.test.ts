import { describe, expect, it } from "vitest";
import type { MigrationReportsTable } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MIGRATION_REPORTS_KEPT, pruneMigrationReports } from "./services/migrationReportRetention.js";
import { pruneRetention } from "./services/retention.js";

/**
 * Audit 2026-12-24: every kept-source sync stored a preview and an apply report with the full plan
 * (131 MB of a 766 MB live database), and every Soulseek search five candidate snapshots; neither
 * was ever pruned.
 */
const dialects = await testDialects();
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe.each(dialects)("migration report retention [$name]", ({ create }) => {
  it("keeps the newest reports per source and mode, the latest apply, and other modes", async () => {
    const ctx = await create();
    const db = ctx.handle.db;
    try {
      const report = (id: string, app: string, location: string, mode: MigrationReportsTable["mode"], minutesAgo: number) =>
        db.insertInto("migration_reports").values({
          id, source_app: app, source_version: "4.0", source_location: location, mode,
          plan: JSON.stringify({ items: [] }), result: mode.endsWith("apply") ? "{}" : null,
          created_at: iso(minutesAgo), plan_hash: null,
        }).execute();
      for (let i = 0; i < 15; i++) {
        await report(`sonarr-preview-${i}`, "sonarr", "http://sonarr:8989", "preview", i * 360 + 1);
        await report(`sonarr-apply-${i}`, "sonarr", "http://sonarr:8989", "apply", i * 360);
        await report(`sonarr-files-${i}`, "sonarr", "http://sonarr:8989", "files-apply", i * 360);
        await db.insertInto("sonarr_report_holds").values({
          report_id: `sonarr-files-${i}`, position: 1, reason: "sonarr-link-requires-review", finding: "{}",
        }).execute();
      }
      // another donor with few reports, and reviewed one-off reports that are never pruned
      for (let i = 0; i < 3; i++) await report(`radarr-apply-${i}`, "radarr", "http://radarr:7878", "apply", 10_000 + i);
      for (let i = 0; i < 12; i++) await report(`takeover-${i}`, "sonarr", "http://sonarr:8989", "takeover-preview", 20_000 + i);

      const removed = await pruneMigrationReports(db, { batchSize: 4 });
      expect(removed).toBe(3 * (15 - MIGRATION_REPORTS_KEPT));
      const ids = new Set((await db.selectFrom("migration_reports").select("id").execute()).map((row) => row.id));
      for (let i = 0; i < 15; i++) {
        const kept = i < MIGRATION_REPORTS_KEPT;
        expect(ids.has(`sonarr-apply-${i}`)).toBe(kept);
        expect(ids.has(`sonarr-preview-${i}`)).toBe(kept);
        expect(ids.has(`sonarr-files-${i}`)).toBe(kept);
      }
      for (let i = 0; i < 3; i++) expect(ids.has(`radarr-apply-${i}`)).toBe(true);
      for (let i = 0; i < 12; i++) expect(ids.has(`takeover-${i}`)).toBe(true);
      // the hold rows of a removed file report go with it
      const holds = await db.selectFrom("sonarr_report_holds").select("report_id").execute();
      expect(holds).toHaveLength(MIGRATION_REPORTS_KEPT);
      expect(holds.every((row) => ids.has(row.report_id))).toBe(true);

      // the latest apply, read by the sync to repeat reviewed options, is still the newest one
      const latest = await db.selectFrom("migration_reports").select("id").where("source_app", "=", "sonarr")
        .where("mode", "=", "apply").orderBy("created_at", "desc").limit(1).executeTakeFirstOrThrow();
      expect(latest.id).toBe("sonarr-apply-0");

      // runs with the retention job too; a second pass finds nothing
      const retention = await pruneRetention(db);
      expect(retention.failedSteps).toEqual([]);
      expect(retention.migrationReports).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe.each(dialects)("Soulseek candidate snapshot retention [$name]", ({ create }) => {
  it("removes old superseded searches, keeping the newest search per resource and transfer evidence", async () => {
    const ctx = await create();
    const db = ctx.handle.db;
    try {
      const snapshot = (id: string, resource: string, search: string, capturedAt: string) =>
        db.insertInto("soulseek_candidate_snapshots").values({
          id, search_id: search, resource_ref: resource, candidate: "{}", completeness: null,
          match_evidence: "{}", peer_score: 1, decision: "rejected", reason: null, captured_at: capturedAt,
        }).execute();
      await snapshot("old-a1", "album:a", "search-1", daysAgo(60));
      await snapshot("old-a2", "album:a", "search-1", daysAgo(60));
      await snapshot("old-transfer", "album:a", "search-1", daysAgo(60));
      await snapshot("newest-search-a", "album:a", "search-2", daysAgo(45)); // newest search, but old
      await snapshot("recent-b1", "album:b", "search-3", daysAgo(3));
      await snapshot("recent-b2", "album:b", "search-4", daysAgo(1));
      await db.insertInto("soulseek_transfers").values({
        id: "transfer-1", resource_ref: "album:a", album_identity_id: "a", snapshot_id: "old-transfer",
        username: "peer", candidate: "{}", state: "imported", completed_path: null, error: null,
        correlation_id: null, created_at: daysAgo(60), updated_at: daysAgo(60),
      }).execute();

      const report = await pruneRetention(db);
      expect(report.failedSteps).toEqual([]);
      expect(report.soulseekCandidateSnapshots).toBe(2);
      const left = (await db.selectFrom("soulseek_candidate_snapshots").select("id").orderBy("id").execute()).map((row) => row.id);
      expect(left).toEqual(["newest-search-a", "old-transfer", "recent-b1", "recent-b2"]);
    } finally {
      await ctx.cleanup();
    }
  });
});
