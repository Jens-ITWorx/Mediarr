import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, sql } from "@mediarr/database";
import { createPostgresTestDb, type TestDbContext } from "@mediarr/database/testing";
import { statIdentity } from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import {
  SeriesReconstructionService,
  type SeriesPackReconstructionSelection,
  type SeriesReconstructionSelection,
} from "./services/seriesReconstruction.js";

const postgresAvailable = Boolean(process.env["TEST_POSTGRES_URL"]);

describe.skipIf(!postgresAvailable)("bounded Series reconstruction PostgreSQL serialization", () => {
  let dbCtx: TestDbContext;
  let tmp: string;

  beforeEach(async () => {
    dbCtx = (await createPostgresTestDb())!;
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-reconstruction-pg-"));
  });

  afterEach(async () => {
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("serializes separate service instances before SERIALIZABLE snapshots and keeps identical apply idempotent", async () => {
    const library = path.join(tmp, "series");
    const showDir = path.join(library, "Opaque Show");
    const seasonDir = path.join(showDir, "Season 01");
    const mediaPath = path.join(seasonDir, "unhelpful-name.mkv");
    mkdirSync(seasonDir, { recursive: true });
    writeFileSync(mediaPath, Buffer.alloc(16 * 1024 * 1024, 0x53));
    writeFileSync(
      path.join(showDir, "tvshow.nfo"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<tvshow>",
        "  <title>PostgreSQL Concurrent Series</title>",
        "  <year>2025</year>",
        '  <uniqueid type="tvdb" default="true">884422</uniqueid>',
        '  <uniqueid type="tmdb">774411</uniqueid>',
        "</tvshow>",
      ].join("\n")
    );
    writeFileSync(
      path.join(seasonDir, "unhelpful-name.nfo"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<episodedetails>",
        "  <title>Pilot</title>",
        "  <showtitle>PostgreSQL Concurrent Series</showtitle>",
        "  <season>1</season>",
        "  <episode>1</episode>",
        "</episodedetails>",
      ].join("\n")
    );

    const rootFolderId = randomUUID();
    const profileId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({
        id: rootFolderId,
        domain: "series",
        path: library,
        label: "Series",
        created_at: now,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: profileId,
        name: "Series HD",
        domain: "series",
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId,
            clientTag: null,
            required: true,
          },
        ]),
        is_default: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();

    const root: RegisteredRoot = {
      id: "library:series",
      kind: "library",
      domain: "series",
      path: library,
      writable: false,
    };
    const relativePath = "Opaque Show/Season 01/unhelpful-name.mkv";
    const identity = await statIdentity(mediaPath);
    const candidateId = createHash("sha256")
      .update(
        JSON.stringify({
          version: 1,
          rootId: root.id,
          relativePath,
          deviceId: identity.deviceId,
          inode: identity.inode,
          sizeBytes: identity.sizeBytes,
          mtime: identity.mtime,
        })
      )
      .digest("base64url");
    const selection: SeriesReconstructionSelection = {
      rootId: root.id,
      relativePath,
      candidateId,
      representationProfileId: profileId,
      slotKey: "1080p",
    };

    const first = new SeriesReconstructionService(dbCtx.handle.db, () => [root], "postgres");
    const second = new SeriesReconstructionService(dbCtx.handle.db, () => [root], "postgres");
    const reviewed = await first.preview(selection);

    // Hold the real admission lock until both independent writers have reached it. Merely
    // starting two promises does not guarantee their lock lifetimes overlap during polling.
    const results = await dbCtx.handle.db.connection().execute(async (admission) => {
      await sql`select pg_advisory_lock(${0x53524543})`.execute(admission);
      const attempts = [
        first.apply({ ...selection, previewToken: reviewed.previewToken }),
        second.apply({ ...selection, previewToken: reviewed.previewToken }),
      ];
      // Observe rejections immediately, including on a failed admission assertion.
      const settled = Promise.allSettled(attempts);
      try {
        let observedWaiter = false;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const waiting = await sql<{ count: number }>`
              select count(*)::int as count
              from pg_locks
              where locktype = 'advisory'
                and database = (select oid from pg_database where datname = current_database())
                and classid = 0
                and objid = ${0x53524543}::oid
                and objsubid = 1
                and not granted
            `.execute(dbCtx.handle.db);
          if ((waiting.rows[0]?.count ?? 0) >= 2) {
            observedWaiter = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(observedWaiter).toBe(true);
      } finally {
        await sql`select pg_advisory_unlock(${0x53524543})`.execute(admission);
        await settled;
      }
      return Promise.all(attempts);
    });
    expect(results.map((result) => result.status).sort()).toEqual([
      "already-reconstructed",
      "reconstructed",
    ]);
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toHaveLength(1);
    expect(await dbCtx.handle.db.selectFrom("episodes").select("identity_id").execute()).toHaveLength(1);
    expect(
      await dbCtx.handle.db.selectFrom("external_aliases").select("id").execute()
    ).toHaveLength(2);
  }, 20_000);

  it("keeps a cross-season pack apply atomic and idempotent on PostgreSQL", async () => {
    const library = path.join(tmp, "series-pack");
    const showDir = path.join(library, "Opaque Pack Show");
    const season2Dir = path.join(showDir, "Season 02");
    const season3Dir = path.join(showDir, "Season 03");
    mkdirSync(season2Dir, { recursive: true });
    mkdirSync(season3Dir, { recursive: true });
    writeFileSync(
      path.join(showDir, "tvshow.nfo"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<tvshow>",
        "  <title>PostgreSQL Pack Series</title>",
        "  <year>2026</year>",
        '  <uniqueid type="tvdb" default="true">998877</uniqueid>',
        '  <uniqueid type="tmdb">887766</uniqueid>',
        "</tvshow>",
      ].join("\n")
    );

    const inputs = [
      { stem: "opaque-a", season: 2, episode: 1, title: "Arrival" },
      { stem: "opaque-b", season: 3, episode: 1, title: "Departure" },
    ];
    for (const input of inputs) {
      const seasonDir = input.season === 2 ? season2Dir : season3Dir;
      writeFileSync(
        path.join(seasonDir, input.stem + ".mkv"),
        Buffer.alloc(2 * 1024 * 1024, input.season)
      );
      writeFileSync(
        path.join(seasonDir, input.stem + ".nfo"),
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          "<episodedetails>",
          `  <title>${input.title}</title>`,
          "  <showtitle>PostgreSQL Pack Series</showtitle>",
          `  <season>${input.season}</season>`,
          `  <episode>${input.episode}</episode>`,
          "</episodedetails>",
        ].join("\n")
      );
    }

    const rootFolderId = randomUUID();
    const profileId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({
        id: rootFolderId,
        domain: "series",
        path: library,
        label: "Series pack",
        created_at: now,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: profileId,
        name: "Series Pack HD",
        domain: "series",
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId,
            clientTag: null,
            required: true,
          },
        ]),
        is_default: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();

    const root: RegisteredRoot = {
      id: "library:series-pack",
      kind: "library",
      domain: "series",
      path: library,
      writable: false,
    };
    const candidates = [];
    for (const input of inputs) {
      const relativePath =
        `Opaque Pack Show/Season ${String(input.season).padStart(2, "0")}/${input.stem}.mkv`;
      const identity = await statIdentity(path.join(library, relativePath));
      candidates.push({
        relativePath,
        candidateId: createHash("sha256")
          .update(
            JSON.stringify({
              version: 1,
              rootId: root.id,
              relativePath,
              deviceId: identity.deviceId,
              inode: identity.inode,
              sizeBytes: identity.sizeBytes,
              mtime: identity.mtime,
            })
          )
          .digest("base64url"),
      });
    }
    const selection: SeriesPackReconstructionSelection = {
      rootId: root.id,
      candidates,
      representationProfileId: profileId,
      slotKey: "1080p",
    };

    const first = new SeriesReconstructionService(dbCtx.handle.db, () => [root], "postgres");
    const second = new SeriesReconstructionService(dbCtx.handle.db, () => [root], "postgres");
    const reviewed = await first.previewPack(selection);
    expect(reviewed.seasonNumber).toBeNull();
    expect(reviewed.seasonNumbers).toEqual([2, 3]);
    expect(
      reviewed.items.map((item) => [item.episode.seasonNumber, item.episode.episodeNumber])
    ).toEqual([
      [2, 1],
      [3, 1],
    ]);

    const results = await Promise.all([
      first.applyPack({ ...selection, previewToken: reviewed.previewToken }),
      second.applyPack({ ...selection, previewToken: reviewed.previewToken }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "already-reconstructed",
      "reconstructed",
    ]);
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toHaveLength(1);
    const seasons = await dbCtx.handle.db
      .selectFrom("seasons")
      .select("season_number")
      .orderBy("season_number")
      .execute();
    expect(seasons).toEqual([{ season_number: 2 }, { season_number: 3 }]);
    expect(await dbCtx.handle.db.selectFrom("episodes").select("identity_id").execute()).toHaveLength(2);
    expect(
      await dbCtx.handle.db.selectFrom("episode_representations").select("id").execute()
    ).toHaveLength(2);
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toHaveLength(2);
  }, 20_000);

});
