import { mkdtemp, mkdir, rm, symlink, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { arrNotificationSubject } from "./services/arrNotificationSubject.js";
import { resolveNotificationScript, runNotificationScript } from "./services/notificationTargetDelivery.js";

const now = "2026-12-22T10:00:00.000Z";

for (const dialect of await testDialects()) {
  describe(`Sonarr/Radarr notification subject [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    async function identity(id: string, kind: "movie" | "series" | "episode") {
      await ctx.handle.db.insertInto("media_identities").values({ id, kind, created_at: now, updated_at: now }).execute();
    }
    async function alias(identityId: string, provider: string, namespace: string, value: string) {
      await ctx.handle.db.insertInto("external_aliases").values({
        id: `${identityId}-${provider}-${namespace}`, identity_id: identityId, provider, namespace, value,
        confidence: 1, verified_at: now, created_at: now,
      }).execute();
    }
    async function grab(id: string, ref: string, at: string) {
      await ctx.handle.db.insertInto("grabs").values({
        id, release_title: `Release.${id}`, resource_ref: ref, indexer_id: null, download_client_id: null,
        external_client_job_id: `job-${id}`, status: "imported", grabbed_at: at, completed_at: null, import_plan_id: null,
        correlation_id: `c-${id}`, stall_strikes: 0, last_progress: null, last_progress_at: null, failure_reason: null,
        output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: null, idempotency_key: id,
      }).execute();
    }

    it("resolves a movie with its compat id, provider ids and the grab before the event", async () => {
      await identity("m1", "movie");
      await ctx.handle.db.insertInto("movies").values({
        identity_id: "m1", title: "Arrival", sort_title: "arrival", year: 2016, status: "released", monitored: 1,
        monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now,
      }).execute();
      await alias("m1", "tmdb", "movie", "329865");
      await alias("m1", "imdb", "movie", "tt2543164");
      await grab("early", "movie:m1", "2026-12-01T00:00:00.000Z");
      await grab("used", "movie:m1", "2026-12-02T00:00:00.000Z");
      await grab("later", "movie:m1", "2026-12-30T00:00:00.000Z");

      const subject = await arrNotificationSubject(ctx.handle.db, { resourceRef: "movie:m1", occurredAt: now }, "https://m.example");
      expect(subject.movie).toMatchObject({ title: "Arrival", year: 2016, tmdbId: 329865, imdbId: "tt2543164" });
      expect(subject.movie!.id).toBeGreaterThan(0);
      expect(subject.release?.releaseTitle).toBe("Release.used");
      expect(subject.downloadId).toBe("job-used");
      expect(subject.applicationUrl).toBe("https://m.example");
      // the compat id is stable, so the receiver sees the same movie every time
      const again = await arrNotificationSubject(ctx.handle.db, { resourceRef: "movie:m1", occurredAt: now }, null);
      expect(again.movie!.id).toBe(subject.movie!.id);
    });

    it("resolves an episode with its series and tvdb id", async () => {
      await identity("s1", "series");
      await identity("e1", "episode");
      await ctx.handle.db.insertInto("series").values({
        identity_id: "s1", title: "Severance", sort_title: "severance", year: 2022, status: "continuing", monitored: 1,
        monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now,
      }).execute();
      await ctx.handle.db.insertInto("episodes").values({
        identity_id: "e1", series_identity_id: "s1", season_number: 2, episode_number: 4, absolute_number: null,
        title: "Woe's Hollow", air_date: "2025-02-07", monitored: 1, updated_at: now,
      }).execute();
      await alias("s1", "tvdb", "series", "371980");

      const subject = await arrNotificationSubject(ctx.handle.db, { resourceRef: "episode:e1", occurredAt: now }, null);
      expect(subject.series).toMatchObject({ title: "Severance", tvdbId: 371980, year: 2022 });
      expect(subject.episodes).toEqual([expect.objectContaining({ seasonNumber: 2, episodeNumber: 4, title: "Woe's Hollow" })]);
      expect(subject.movie).toBeUndefined();
    });

    it("gives only the instance facts for refs that are not movies or episodes", async () => {
      expect(await arrNotificationSubject(ctx.handle.db, { resourceRef: "album:a1", occurredAt: now }, null))
        .toEqual({ instanceName: "Mediarr", applicationUrl: null });
      expect(await arrNotificationSubject(ctx.handle.db, { resourceRef: "movie:missing", occurredAt: now }, null))
        .toEqual({ instanceName: "Mediarr", applicationUrl: null });
    });
  });
}

describe("custom notification scripts", () => {
  let root: string;
  let scripts: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mediarr-scripts-"));
    scripts = path.join(root, "scripts");
    await mkdir(scripts);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("runs only scripts inside the scripts folder", async () => {
    await writeFile(path.join(scripts, "ok.sh"), "#!/bin/sh\nexit 0\n");
    await writeFile(path.join(root, "outside.sh"), "#!/bin/sh\nexit 0\n");
    await expect(resolveNotificationScript(scripts, "ok.sh")).resolves.toMatch(/ok\.sh$/);
    await expect(resolveNotificationScript(scripts, "../outside.sh")).rejects.toThrow(/inside/);
    await expect(resolveNotificationScript(scripts, path.join(root, "outside.sh"))).rejects.toThrow(/inside/);
    await expect(resolveNotificationScript(scripts, "missing.sh")).rejects.toThrow(/does not exist/);
    await expect(resolveNotificationScript(scripts, "")).rejects.toThrow(/missing "path"/);
    await expect(resolveNotificationScript(path.join(root, "nope"), "ok.sh")).rejects.toThrow(/does not exist yet/);
  });

  it.skipIf(process.platform === "win32")("refuses a link that points out of the folder", async () => {
    await writeFile(path.join(root, "outside.sh"), "#!/bin/sh\nexit 0\n");
    await symlink(path.join(root, "outside.sh"), path.join(scripts, "link.sh"));
    await expect(resolveNotificationScript(scripts, "link.sh")).rejects.toThrow(/inside/);
  });

  it.skipIf(process.platform === "win32")("passes the *arr variables and nothing of Mediarr's own environment", async () => {
    const out = path.join(root, "env.txt");
    await writeFile(path.join(scripts, "dump.sh"), `#!/bin/sh\nenv > "${out}"\n`);
    await chmod(path.join(scripts, "dump.sh"), 0o755);
    process.env.MEDIARR_SECRET_FIXTURE = "do-not-leak";
    try {
      await runNotificationScript(scripts, { path: "dump.sh", app: "sonarr" }, {
        event: "STORAGE_WARNING", title: "Disk", body: "almost full", occurredAt: now, severity: "warning",
      });
    } finally {
      delete process.env.MEDIARR_SECRET_FIXTURE;
    }
    const env = (await import("node:fs")).readFileSync(out, "utf8");
    expect(env).toContain("sonarr_eventtype=Health");
    expect(env).toContain("sonarr_health_issue_message=Disk: almost full");
    expect(env).toContain("mediarr_event=STORAGE_WARNING");
    expect(env).not.toContain("do-not-leak");
  });

  it.skipIf(process.platform === "win32")("reports a failing script with its exit code and first error line", async () => {
    await writeFile(path.join(scripts, "fail.sh"), "#!/bin/sh\necho 'receiver offline' >&2\nexit 3\n");
    await chmod(path.join(scripts, "fail.sh"), 0o755);
    await expect(runNotificationScript(scripts, { path: "fail.sh" }, { event: "test", title: "t", body: "b", occurredAt: now }))
      .rejects.toThrow("The script fail.sh failed (exit code 3): receiver offline");
  });
});
