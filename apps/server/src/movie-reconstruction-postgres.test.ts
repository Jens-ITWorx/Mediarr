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
  MovieReconstructionService,
  type MovieReconstructionSelection,
} from "./services/movieReconstruction.js";

const postgresAvailable = Boolean(process.env["TEST_POSTGRES_URL"]);

describe.skipIf(!postgresAvailable)("bounded Movie reconstruction PostgreSQL serialization", () => {
  let dbCtx: TestDbContext;
  let tmp: string;

  beforeEach(async () => {
    dbCtx = (await createPostgresTestDb())!;
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-movie-reconstruction-pg-"));
  });

  afterEach(async () => {
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("serializes separate service instances before their SERIALIZABLE snapshots so an identical apply is idempotent", async () => {
    const library = path.join(tmp, "movies");
    const directory = path.join(library, "Opaque Folder");
    const mediaPath = path.join(directory, "unhelpful-name.mkv");
    mkdirSync(directory, { recursive: true });
    writeFileSync(mediaPath, Buffer.alloc(16 * 1024 * 1024, 0x5a));
    writeFileSync(
      path.join(directory, "movie.nfo"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<movie>",
        "  <title>PostgreSQL Concurrent Movie</title>",
        "  <year>2025</year>",
        '  <uniqueid type="tmdb" default="true">884422</uniqueid>',
        '  <uniqueid type="imdb">tt8844220</uniqueid>',
        "</movie>",
      ].join("\n")
    );

    const rootFolderId = randomUUID();
    const profileId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({
        id: rootFolderId,
        domain: "movie",
        path: library,
        label: "Movies",
        created_at: now,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: profileId,
        name: "Movie HD",
        domain: "movie",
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
      id: "library:movie",
      kind: "library",
      domain: "movie",
      path: library,
      writable: false,
    };
    const relativePath = "Opaque Folder/unhelpful-name.mkv";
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
    const selection: MovieReconstructionSelection = {
      rootId: root.id,
      relativePath,
      candidateId,
      representationProfileId: profileId,
      slotKey: "1080p",
    };
    const first = new MovieReconstructionService(dbCtx.handle.db, () => [root], "postgres");
    const second = new MovieReconstructionService(dbCtx.handle.db, () => [root], "postgres");
    const reviewed = await first.preview(selection);

    const attempts = [
      first.apply({ ...selection, previewToken: reviewed.previewToken }),
      second.apply({ ...selection, previewToken: reviewed.previewToken }),
    ];
    let observedWaiter = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await sql<{ count: number }>`
          select count(*)::int as count
          from pg_locks
          where locktype = 'advisory'
            and database = (select oid from pg_database where datname = current_database())
            and classid = 0
            and objid = ${0x4d524543}::oid
            and objsubid = 1
            and not granted
        `.execute(dbCtx.handle.db);
      if ((waiting.rows[0]?.count ?? 0) > 0) {
        observedWaiter = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(observedWaiter).toBe(true);

    const results = await Promise.all(attempts);
    expect(results.map((result) => result.status).sort()).toEqual([
      "already-reconstructed",
      "reconstructed",
    ]);
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").execute()).toHaveLength(
      1
    );
    expect(
      await dbCtx.handle.db.selectFrom("external_aliases").select("id").execute()
    ).toHaveLength(2);
  }, 20_000);
});
