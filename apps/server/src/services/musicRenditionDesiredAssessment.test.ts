import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { testDialects } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { PolicyRepository, withMusicRepresentationWrite } from "@mediarr/domain";
import type { RegisteredRoot } from "@mediarr/storage";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import type { Runtime } from "./runtime.js";
import { assessMusicRenditionDesired } from "./musicRenditionDesiredAssessment.js";

describe.each(await testDialects())("Music desired assessment [$name]", ({ create, name }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  let roots: RegisteredRoot[];
  const runtime = (rootsReader: () => RegisteredRoot[] = () => roots) =>
    ({ workbench: { roots: rootsReader } }) as unknown as Pick<Runtime, "workbench">;
  const read = (selection: unknown = {}, db: Db = f.db, input: unknown = f.target) =>
    assessMusicRenditionDesired(db, runtime(), input, selection);

  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
    await mkdir(f.library, { recursive: true });
    roots = [
      {
        id: "library:music",
        kind: "library",
        domain: "music",
        path: f.library,
        writable: true,
      },
    ];
  });
  afterEach(async () => f?.cleanup());

  it("composes one private assessment and remains read-only", async () => {
    // Explicitly exercise missing authority after the normal migration has seeded its default.
    await f.db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
    const original = await read();
    expect(original).toMatchObject({
      version: 1,
      target: f.target,
      observeAllowed: false,
      denyAllSetting: null,
      readOnly: true,
      settled: false,
      configCompatible: true,
      material: { counts: { tracks: 1, mappings: 0, unmapped: 1 }, settled: true },
      history: { settled: true },
    });
    expect(original.blockers).toContain("observe-denied");
    expect(original.blockers).toContain("material-not-populated");
    expect(original.blockers).toContain("material-incomplete");
    expect(original).not.toHaveProperty("canSave");
    expect(original).not.toHaveProperty("canAcquire");

    const before = await Promise.all(
      ["music_representations", "music_representation_files", "file_assets", "jobs", "events"].map(
        (table) => sql`select * from ${sql.table(table)} order by 1`.execute(f.db)
      )
    );
    const filesBefore = await readdir(f.directory, { recursive: true });
    const source = await readFile(path.join(f.directory, "downloads", "source", "01 One.flac"));
    const next = await read();
    expect(next.revision).toBe(original.revision);
    expect(
      await Promise.all(
        [
          "music_representations",
          "music_representation_files",
          "file_assets",
          "jobs",
          "events",
        ].map((table) => sql`select * from ${sql.table(table)} order by 1`.execute(f.db))
      )
    ).toEqual(before);
    expect(await readdir(f.directory, { recursive: true })).toEqual(filesBefore);
    expect(await readFile(path.join(f.directory, "downloads", "source", "01 One.flac"))).toEqual(
      source
    );
    expect(await f.db.selectFrom("app_settings").select("value")
      .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst()).toBeUndefined();
  });

  it("snapshots caller target and nested selection before runtime callbacks run", async () => {
    const input: { albumIdentityId: string; editionId: string; representationId: string } = {
      ...f.target,
    };
    const selection = {
      audioTarget: { version: 1 as const, tier: "lossless" as const, codec: "flac" },
    };
    const result = await assessMusicRenditionDesired(
      f.db,
      runtime(() => {
        input.representationId = "not-a-uuid";
        selection.audioTarget.codec = "mp3";
        return roots;
      }),
      input,
      selection
    );
    expect(result.target).toEqual(f.target);
    expect(result.candidate.assignment.audioTarget).toEqual({
      version: 1,
      tier: "lossless",
      codec: "flac",
    });
  });

  it("settles only after populated complete material and changes revision with material drift", async () => {
    const empty = await read();
    expect(empty.settled).toBe(false);
    await f.importFile();
    await f.db
      .insertInto("app_settings")
      .values({
        key: "runtime.denyAllSideEffects",
        value: "0",
        updated_at: new Date().toISOString(),
      })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "0" }))
      .execute();
    const populated = await read();
    expect(populated.material.counts).toMatchObject({ tracks: 1, mappings: 1, unmapped: 0 });
    expect(populated.blockers).not.toContain("material-not-populated");
    expect(populated.blockers).not.toContain("material-incomplete");
    expect(populated.settled).toBe(true);
    expect(populated.revision).not.toBe(empty.revision);
  });

  it("holds a populated but incomplete rendition when an album track is unmapped", async () => {
    await f.importFile();
    const now = new Date().toISOString();
    await f.db
      .insertInto("tracks")
      .values({
        id: randomUUID(),
        album_edition_id: f.target.editionId,
        disc_number: 1,
        track_number: 2,
        title: "Unmapped track",
        recording_external_id: null,
        duration_seconds: 61,
        monitored: 1,
      })
      .execute();
    await f.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: now })
      .onConflict((oc) => oc.column("key").doUpdateSet({
        value: (eb) => eb.ref("excluded.value"),
        updated_at: (eb) => eb.ref("excluded.updated_at"),
      }))
      .execute();
    const assessment = await read();
    expect(assessment.material).toMatchObject({
      counts: { tracks: 2, mappings: 1, unmapped: 1 },
      settled: true,
    });
    expect(assessment.blockers).toContain("material-incomplete");
    expect(assessment.settled).toBe(false);
  });

  it("revisions and holds policy, runtime-root, and deny-all drift", async () => {
    await f.importFile();
    await f.db
      .insertInto("app_settings")
      .values({
        key: "runtime.denyAllSideEffects",
        value: "0",
        updated_at: new Date().toISOString(),
      })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "0" }))
      .execute();
    const baseline = await read();
    expect(baseline.denyAllSetting).toBe("0");

    await new PolicyRepository(f.db).setFields(
      { scopeType: "library", scopeId: f.rootId },
      { minFormatTier: "lossless" }
    );
    const lossySelection = {
      audioTarget: { version: 1 as const, tier: "lossy" as const, codec: "mp3" },
    };
    const policy = await read(lossySelection);
    expect(policy.configCompatible).toBe(false);
    expect(policy.settled).toBe(false);
    expect(policy.revision).not.toBe(baseline.revision);

    roots[0]!.writable = false;
    const root = await read(lossySelection);
    expect(root.candidate.writable).toBe(false);
    expect(root.configCompatible).toBe(false);
    expect(root.revision).not.toBe(policy.revision);

    await f.db
      .insertInto("app_settings")
      .values({
        key: "runtime.denyAllSideEffects",
        value: "1",
        updated_at: new Date().toISOString(),
      })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "1" }))
      .execute();
    const observe = await read(lossySelection);
    expect(observe.denyAllSetting).toBe("1");
    expect(observe.observeAllowed).toBe(false);
    expect(observe.blockers).toContain("observe-denied");
    expect(observe.revision).not.toBe(root.revision);

    await f.db
      .updateTable("app_settings")
      .set({ value: "0" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    const allowed = await read(lossySelection);
    expect(allowed.denyAllSetting).toBe("0");
    expect(allowed.observeAllowed).toBe(true);
    expect(allowed.revision).not.toBe(observe.revision);
  });

  it("rejects an oversized deny-all setting without returning its value", async () => {
    const oversized = "1".repeat(65);
    await f.db
      .insertInto("app_settings")
      .values({
        key: "runtime.denyAllSideEffects",
        value: oversized,
        updated_at: new Date().toISOString(),
      })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: oversized }))
      .execute();

    await expect(read()).rejects.toMatchObject({
      statusCode: 409,
      message: "Music desired assessment requires review.",
    });
  });

  it.each(["", "garbage", "00", "false"])(
    "holds a noncanonical deny-all setting (%s)",
    async (value) => {
      await f.db
        .insertInto("app_settings")
        .values({
          key: "runtime.denyAllSideEffects",
          value,
          updated_at: new Date().toISOString(),
        })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value }))
        .execute();

      const assessment = await read();
      expect(assessment.denyAllSetting).toBe(value);
      expect(assessment.observeAllowed).toBe(false);
      expect(assessment.blockers).toContain("observe-denied");
      expect(assessment.settled).toBe(false);
    }
  );

  it("revisions and holds pending history changes", async () => {
    const before = await read();
    await f.db
      .insertInto("soulseek_transfers")
      .values({
        id: randomUUID(),
        resource_ref: `music-rendition:${f.target.representationId}`,
        album_identity_id: f.target.albumIdentityId,
        snapshot_id: null,
        username: "synthetic-peer",
        candidate: "{}",
        state: "downloading",
        completed_path: null,
        error: null,
        correlation_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .execute();
    const after = await read();
    expect(after.history.settled).toBe(false);
    expect(after.settled).toBe(false);
    expect(after.revision).not.toBe(before.revision);
  });

  it("requires consistent isolation for borrowed transactions, including admitted writers", async () => {
    const expected = await read();
    const scope = {
      albumId: f.target.albumIdentityId,
      editionId: f.target.editionId,
      representationId: f.target.representationId,
    };
    if (name === "postgres") {
      await withMusicRepresentationWrite(f.db, scope, async (trx) => {
        await expect(read({}, trx)).rejects.toMatchObject({ statusCode: 409 });
      });
      await f.db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => expect(await read({}, trx)).toEqual(expected));
      await f.db
        .transaction()
        .setIsolationLevel("read committed")
        .execute(async (trx) => {
          await expect(read({}, trx)).rejects.toMatchObject({ statusCode: 409 });
        });
    } else {
      await withMusicRepresentationWrite(f.db, scope, async (trx) => {
        expect(await read({}, trx)).toEqual(expected);
      });
    }
  });

  if (name === "postgres")
    it("keeps profile, root, policy, history, and setting evidence on one RR snapshot", async () => {
      await f.db
        .insertInto("app_settings")
        .values({
          key: "runtime.denyAllSideEffects",
          value: "0",
          updated_at: new Date().toISOString(),
        })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "0" }))
        .execute();
      let first: Awaited<ReturnType<typeof read>> | undefined;
      await f.db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          first = await read({}, trx);
          await f.db
            .updateTable("representation_profiles")
            .set({ name: "Changed profile" })
            .where("id", "=", f.profileId)
            .execute();
          await f.db
            .updateTable("root_folders")
            .set({ label: "Changed root" })
            .where("id", "=", f.rootId)
            .execute();
          await f.db
            .updateTable("app_settings")
            .set({ value: "1" })
            .where("key", "=", "runtime.denyAllSideEffects")
            .execute();
          expect(await read({}, trx)).toEqual(first);
        });
      const latest = await read();
      expect(latest.candidate.profile.name).toBe("Changed profile");
      expect(latest.candidate.root.label).toBe("Changed root");
      expect(latest.denyAllSetting).toBe("1");
      expect(latest.revision).not.toBe(first!.revision);
    });

  it("rejects malformed caller inputs using the existing validation category", async () => {
    await expect(read({ unknown: true })).rejects.toMatchObject({ statusCode: 400 });
    await expect(read({}, f.db, { ...f.target, extra: true })).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
