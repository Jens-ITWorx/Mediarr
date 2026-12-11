import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { IdentityRepository, MusicRepository, PolicyRepository, withMusicFileWrite } from "@mediarr/domain";
import { NamingEngine } from "@mediarr/naming";
import { mintTestCapability } from "@mediarr/effects/testing";
import { RemotePathMapper, OwnershipGraph } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { captureMusicImportBinding } from "./binding.js";
import { SoulseekMusicImport } from "./import.js";
import { admitMusicImport, fulfillMusicImport, readMusicImportIntent } from "./fulfillment.js";

describe.each(await testDialects())("Music journal fulfillment [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let temp: string;
  let source: string;
  let albumId: string;
  let editionId: string;
  let transferId: string;
  let music: MusicRepository;
  const bytes = Buffer.from("synthetic fulfillment bytes");
  const grant = () => mintTestCapability("DB_MUTATE", "test.music-fulfillment");
  const probe = async () => JSON.stringify({ format: { format_name: "flac", duration: "60" },
    streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }] });
  beforeEach(async () => {
    ctx = await create();
    temp = mkdtempSync(path.join(tmpdir(), "mediarr-music-fulfillment-"));
    music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Synthetic artist" });
    ({ albumId, editionId } = await music.addAlbum(artist, { title: "Synthetic album",
      tracks: [{ disc: 1, track: 1, title: "First track", durationSeconds: 60 }] }));
    source = path.join(temp, "downloads", "batch", "01 First track.flac");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, bytes);
    transferId = randomUUID();
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(temp, { recursive: true, force: true });
  });
  function importer(overrides: Partial<ConstructorParameters<typeof SoulseekMusicImport>[1]> = {}, omitMetadata = false, db = ctx.handle.db) {
    const options: ConstructorParameters<typeof SoulseekMusicImport>[1] = {
      musicLibraryRoot: path.join(temp, "library"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([{ remotePrefix: path.join(temp, "downloads"), localPrefix: path.join(temp, "downloads") }]),
      ffprobeRunner: probe, authorizeWrite: testWriteAuthorizer(), authorizeMutate: grant,
      ...overrides,
    };
    if (omitMetadata) delete options.authorizeMutate;
    return new SoulseekMusicImport(db, options);
  }
  function input() {
    return { albumIdentityId: albumId, resourceRef: `album:${albumId}`, transferId,
      completedPath: "batch", policy: { requireLossless: true, preserveSource: false } };
  }
  it.each(["album", "artist"] as const)("holds an import when persisted %s quality changes during probing, before any journal or move", async (scope) => {
    const result = await importer({ ffprobeRunner: async () => {
      const album = await ctx.handle.db.selectFrom("album_groups").select("artist_identity_id").where("identity_id", "=", albumId).executeTakeFirstOrThrow();
      await new PolicyRepository(ctx.handle.db).setFields(scope === "artist"
        ? { scopeType: "source", scopeId: `artist:${album.artist_identity_id}` }
        : { scopeType: "entity", scopeId: albumId }, { requireComplete: false });
      return probe();
    } }).importAlbumTransfer(input());
    expect(result.status).toBe("needs_review");
    expect(await readFile(source)).toEqual(bytes);
    expect((await inventory()).plans).toEqual([]);
    expect((await inventory()).files).toEqual([]);
  });
  async function inventory() {
    const db = ctx.handle.db;
    return {
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      mappings: await db.selectFrom("track_file_mappings").selectAll().orderBy("track_id").execute(),
      owners: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      intents: await db.selectFrom("music_import_fulfillments").selectAll().orderBy("plan_id").execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      steps: await db.selectFrom("file_operations").selectAll().orderBy("step_index").execute(),
    };
  }
  async function pending() {
    const result = await importer({ authorizeMutate: async (trx?: Db) => {
      if (trx?.isTransaction && await trx.selectFrom("import_plans").select("id")
        .where("status", "=", "completed").executeTakeFirst()) return null;
      return grant();
    } }).importAlbumTransfer(input());
    expect(result.status).toBe("needs_review");
    const current = await inventory();
    expect(current.intents).toHaveLength(1);
    expect(current.intents[0]!.status).toBe("pending");
    expect(current.plans[0]!.status).toBe("completed");
    expect(current.files).toEqual([]);
    expect(current.mappings).toEqual([]);
    expect(current.owners).toEqual([]);
    expect(existsSync(source)).toBe(false);
    return { current, intent: current.intents[0]!, payload: JSON.parse(current.intents[0]!.payload) };
  }

  it("recovers a completed move before source discovery and completes its exact intent once", async () => {
    const { intent } = await pending();
    let probes = 0;
    const service = importer({ ffprobeRunner: async () => { probes++; throw new Error("moved source must not be probed"); } });
    expect((await service.importAlbumTransfer(input())).status).toBe("imported");
    expect(probes).toBe(0);
    const after = await inventory();
    expect(after.files).toHaveLength(1);
    expect(after.mappings).toHaveLength(1);
    expect(after.intents[0]).toMatchObject({ plan_id: intent.plan_id, status: "completed", file_asset_id: after.files[0]!.id });
    expect(await readFile(after.files[0]!.path)).toEqual(bytes);
    expect((await service.importAlbumTransfer(input())).status).toBe("imported");
    expect(await inventory()).toEqual(after);
  });

  it("holds a physically completed but pending intent after an artist display change", async () => {
    const { current, intent, payload } = await pending();
    const db = ctx.handle.db;
    const album = await db.selectFrom("album_groups").select("artist_identity_id")
      .where("identity_id", "=", albumId).executeTakeFirstOrThrow();
    await db.updateTable("artists").set({ name: "Reviewed artist display" })
      .where("identity_id", "=", album.artist_identity_id).execute();
    await expect(fulfillMusicImport(db, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant }, payload.binding))
      .rejects.toThrow(/target changed/);
    expect(await inventory()).toEqual(current);
    expect(await readFile(payload.fulfillment.file)).toEqual(bytes);
    expect(existsSync(source)).toBe(false);
  });

  it.each(["pending", "completed"] as const)("retains genuine %s import receipts across schema extensions without acquiring slot authority", async (status) => {
    const db = ctx.handle.db;
    await new IdentityRepository(db).setExternalAlias(albumId, {
      provider: "musicbrainz", namespace: "album", value: randomUUID(),
    });
    if (status === "pending") await pending();
    else expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const before = await inventory();
    const intent = before.intents[0]!;
    const historical = JSON.parse(intent.payload);
    await db.schema.alterTable("album_editions").addColumn("future_evidence", "text").execute();
    await db.schema.alterTable("external_aliases").addColumn("future_evidence", "text").execute();
    await sql`update album_editions set future_evidence = 'not-v1-authority'`.execute(db);
    await sql`update external_aliases set future_evidence = 'not-v1-authority'`.execute(db);
    let probes = 0, writes = 0;
    if (status === "pending") {
      const result = await importer({
        ffprobeRunner: async () => { probes++; throw new Error("No fresh probe on receipt recovery"); },
        authorizeWrite: async () => { writes++; return null; },
      }).importAlbumTransfer(input());
      expect(result.status).toBe("imported");
    } else {
      await db.updateTable("album_groups").set({ title: "Reviewed title" })
        .where("identity_id", "=", albumId).execute();
      await expect(fulfillMusicImport(db, intent.plan_id, transferId, albumId,
        path.join(temp, "library"), { authorizeMutate: grant }, historical.binding))
        .resolves.toEqual(historical.fulfillment);
    }
    const after = await inventory();
    expect([probes, writes]).toEqual([0, 0]);
    expect(after.plans).toEqual(before.plans);
    expect(after.steps).toEqual(before.steps);
    expect(after.intents[0]!.payload).toBe(intent.payload);
    expect(after.intents[0]!.status).toBe("completed");
    expect(after.files).toHaveLength(1);
    expect(after.mappings).toHaveLength(1);
    expect(await readFile(after.files[0]!.path)).toEqual(bytes);
    expect(existsSync(source)).toBe(false);
    if (status === "completed") expect(after).toEqual(before);

    await expect(fulfillMusicImport(db, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant },
      { ...historical.binding, representationId: randomUUID() }))
      .rejects.toThrow("Music transfer binding changed");
    expect(await inventory()).toEqual(after);
    expect(await readFile(after.files[0]!.path)).toEqual(bytes);
  });

  it("never restores a reviewed detach when replaying a completed import", async () => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const imported = await inventory();
    const file = imported.files[0]!;
    await withMusicFileWrite(db, file.id, async (trx) => {
      await trx.deleteFrom("track_file_mappings").where("file_asset_id", "=", file.id).execute();
      await trx.insertInto("music_file_assignments").values({ file_asset_id: file.id,
        album_identity_id: albumId, edition_id: editionId, revision: randomUUID(),
        updated_at: "2026-10-10T10:00:00.000Z" }).execute();
    });
    const detached = await inventory();
    let probes = 0;
    let writes = 0;
    const replay = importer({
      ffprobeRunner: async () => { probes++; throw new Error("No fresh probe on replay"); },
      authorizeWrite: async () => { writes++; return null; },
    });
    expect((await replay.importAlbumTransfer(input())).status).toBe("needs_review");
    expect(probes).toBe(0);
    expect(writes).toBe(0);
    expect(await inventory()).toEqual(detached);
    expect(await readFile(file.path)).toEqual(bytes);
    await expect(music.mapFileToTracks(file.id, imported.mappings.map((mapping) => mapping.track_id)))
      .rejects.toThrow("explicit review");
    expect(await inventory()).toEqual(detached);
  });

  it.each(["title", "year", "both", "artist"])("confirms a completed receipt after %s changes without rewriting evidence or bytes", async (field) => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const before = await inventory();
    const intent = before.intents[0]!;
    const historical = JSON.parse(intent.payload);
    if (field === "artist") {
      const album = await db.selectFrom("album_groups").select("artist_identity_id")
        .where("identity_id", "=", albumId).executeTakeFirstOrThrow();
      await db.updateTable("artists").set({ name: "Reviewed artist display" })
        .where("identity_id", "=", album.artist_identity_id).execute();
    } else await db.updateTable("album_groups").set({
      ...(field !== "year" ? { title: "Reviewed album title" } : {}),
      ...(field !== "title" ? { release_year: 2002 } : {}),
    }).where("identity_id", "=", albumId).execute();
    await expect(fulfillMusicImport(db, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant }, historical.binding))
      .resolves.toEqual(historical.fulfillment);
    expect(await inventory()).toEqual(before);
    expect(await readFile(before.files[0]!.path)).toEqual(bytes);
  });

  it("does not infer a fresh binding for an existing completed transfer without caller evidence", async () => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const before = await inventory();
    await ctx.handle.db.updateTable("album_groups").set({ title: "Reviewed title" }).where("identity_id", "=", albumId).execute();
    let mapped = 0, probed = 0, writes = 0;
    const result = await importer({
      pathMapper: { toContainedRelative: async () => { mapped++; return null; } },
      ffprobeRunner: async () => { probed++; return probe(); },
      authorizeWrite: async () => { writes++; return null; },
    }).importAlbumTransfer(input());
    expect(result.status).toBe("needs_review");
    expect(result.fulfilled).toHaveLength(1);
    expect([mapped, probed, writes]).toEqual([0, 0, 0]);
    expect(await inventory()).toEqual(before);
  });

  it.each(["title", "artist"])("does not hydrate the discarded current %s during completed receipt confirmation", async (field) => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const before = await inventory();
    const intent = before.intents[0]!;
    const huge = "unused-current-display-".repeat(100000);
    if (field === "title")
      await db.updateTable("album_groups").set({ title: huge }).where("identity_id", "=", albumId).execute();
    else {
      const album = await db.selectFrom("album_groups").select("artist_identity_id")
        .where("identity_id", "=", albumId).executeTakeFirstOrThrow();
      await db.updateTable("artists").set({ name: huge }).where("identity_id", "=", album.artist_identity_id).execute();
    }
    const rows: unknown[] = [];
    const bounded = db.withPlugin({ transformQuery: ({ node }) => node, async transformResult({ result }) { rows.push(...result.rows); return result; } });
    await expect(fulfillMusicImport(bounded, intent.plan_id, transferId, albumId, path.join(temp, "library"), { authorizeMutate: grant })).resolves.toMatchObject({ file: before.files[0]!.path });
    expect(JSON.stringify(rows).includes(huge)).toBe(false);
    expect(await inventory()).toEqual(before);
  });

  it.each(["status", "created_at", "transfer_id"] as const)(
    "never hydrates oversized original intent %s before chain verification",
    async (field) => {
      expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
      const db = ctx.handle.db;
      const intent = (await inventory()).intents[0]!;
      // Indexed fields need a PostgreSQL-storable value beyond the read budget.
      const huge = field === "status" || field === "transfer_id"
        ? "x".repeat(100000)
        : "corrupt-import-intent-".repeat(100000);
      await sql`update music_import_fulfillments set ${sql.ref(field)} = ${huge}
      where plan_id = ${intent.plan_id}`.execute(db);
      const rows: unknown[] = [];
      const bounded = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          rows.push(...result.rows);
          return result;
        },
      });
      await readMusicImportIntent(bounded, intent.plan_id).catch(() => undefined);
      expect(JSON.stringify(rows).includes(huge)).toBe(false);
      await expect(readMusicImportIntent(bounded, intent.plan_id)).rejects.toThrow();
    }
  );

  it.each(["journal-status", "step-kind", "step-start"] as const)("never hydrates oversized original %s before chain verification", async (field) => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const before = await inventory();
    const intent = before.intents[0]!;
    const huge = field === "journal-status"
      ? "x".repeat(100000)
      : "corrupt-import-journal-".repeat(100000);
    if (field === "journal-status") await sql`update import_plans set status = ${huge}
      where id = ${intent.plan_id}`.execute(db);
    else await sql`update file_operations set ${sql.ref(field === "step-kind" ? "kind" : "started_at")} = ${huge}
      where id = ${before.steps[0]!.id}`.execute(db);
    const rows: unknown[] = [];
    const bounded = db.withPlugin({ transformQuery: ({ node }) => node,
      async transformResult({ result }) { rows.push(...result.rows); return result; } });
    await fulfillMusicImport(bounded, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant }).catch(() => undefined);
    expect(JSON.stringify(rows).includes(huge)).toBe(false);
    await expect(fulfillMusicImport(bounded, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant })).rejects.toThrow();
  });

  it.skipIf(name !== "sqlite")("never hydrates corrupt text in a nominal numeric journal count", async () => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const intent = (await inventory()).intents[0]!;
    const huge = "invalid-journal-count-".repeat(100000);
    await sql`update import_plans set op_count = ${huge} where id = ${intent.plan_id}`.execute(db);
    const rows: unknown[] = [];
    const bounded = db.withPlugin({ transformQuery: ({ node }) => node,
      async transformResult({ result }) { rows.push(...result.rows); return result; } });
    await expect(fulfillMusicImport(bounded, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant })).rejects.toThrow();
    expect(JSON.stringify(rows).includes(huge)).toBe(false);
  });

  it.each(["artist-sort-name", "parent", "album-type", "edition", "track", "alias", "claim", "foreign-anchor", "mapping", "receipt", "bytes"])("refuses completed replay with %s drift even after a title edit", async (kind) => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const before = await inventory();
    const intent = before.intents[0]!;
    await db.updateTable("album_groups").set({ title: "New title" }).where("identity_id", "=", albumId).execute();
    if (kind === "artist-sort-name") {
      const album = await db.selectFrom("album_groups").select("artist_identity_id").where("identity_id", "=", albumId).executeTakeFirstOrThrow();
      await db.updateTable("artists").set({ sort_name: "Changed ordering witness" }).where("identity_id", "=", album.artist_identity_id).execute();
    } else if (kind === "album-type") await db.updateTable("album_groups").set({ album_type: "live" }).where("identity_id", "=", albumId).execute();
    else if (kind === "parent") await db.updateTable("album_groups").set({ artist_identity_id: await music.createArtist({ name: "New owner" }) }).where("identity_id", "=", albumId).execute();
    else if (kind === "edition") await db.updateTable("album_editions").set({ name: "Changed edition" }).where("id", "=", editionId).execute();
    else if (kind === "track") await db.updateTable("tracks").set({ title: "Changed track" }).where("id", "=", intent.track_id).execute();
    else if (kind === "alias") await db.insertInto("external_aliases").values({ id: randomUUID(), identity_id: albumId, provider: "musicbrainz", namespace: "album", value: randomUUID(), confidence: 1, verified_at: null, created_at: new Date().toISOString() }).execute();
    else if (kind === "claim") await db.updateTable("music_import_fulfillments").set({ execution_token: randomUUID(), execution_owner: "fixture", execution_phase: "physical" }).where("plan_id", "=", intent.plan_id).execute();
    else if (kind === "mapping") await db.deleteFrom("track_file_mappings").where("file_asset_id", "=", before.files[0]!.id).execute();
    else if (kind === "bytes") await writeFile(before.files[0]!.path, Buffer.from("Changed placed bytes"));
    else if (kind === "receipt") {
      const step = before.steps.find((row) => row.kind === "place")!;
      const expected = JSON.parse(step.expected);
      delete expected.targetReceipt;
      await db.updateTable("file_operations").set({ expected: JSON.stringify(expected) }).where("id", "=", step.id).execute();
    }
    else {
      const otherArtist = await music.createArtist({ name: "Other artist" });
      const other = await music.addAlbum(otherArtist, { title: "Other album", tracks: [] });
      await db.insertInto("music_file_assignments").values({ file_asset_id: before.files[0]!.id, album_identity_id: other.albumId, edition_id: other.editionId, revision: randomUUID(), updated_at: new Date().toISOString() }).execute();
    }
    const reviewed = await inventory();
    await expect(fulfillMusicImport(db, intent.plan_id, transferId, albumId,
      path.join(temp, "library"), { authorizeMutate: grant })).rejects.toThrow();
    expect(await inventory()).toEqual(reviewed);
    expect(await readFile(before.files[0]!.path)).toEqual(kind === "bytes" ? Buffer.from("Changed placed bytes") : bytes);
  });

  it.each(["status", "claim"])("refuses completed replay when %s changes after receipt verification", async (kind) => {
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    const db = ctx.handle.db;
    const before = await inventory();
    const intent = before.intents[0]!;
    await db.updateTable("album_groups").set({ title: "Reviewed title" }).where("identity_id", "=", albumId).execute();
    let grants = 0;
    let changed: Awaited<ReturnType<typeof inventory>> | undefined;
    await expect(fulfillMusicImport(db, intent.plan_id, transferId, albumId, path.join(temp, "library"), {
      authorizeMutate: async () => {
        if (++grants === 2) {
          await db.updateTable("music_import_fulfillments").set(kind === "status"
            ? { status: "pending" } : { execution_token: randomUUID(), execution_owner: "fixture", execution_phase: "metadata" })
            .where("plan_id", "=", intent.plan_id).execute();
          changed = await inventory();
        }
        return grant();
      },
    })).rejects.toThrow();
    expect(changed).toBeDefined();
    expect(await inventory()).toEqual(changed);
    expect(await readFile(before.files[0]!.path)).toEqual(bytes);
  });

  it("owns normal physical execution before the filesystem grant and retires it with metadata", async () => {
    let token: string | null = null;
    const result = await importer({ authorizeWrite: async () => {
      const intent = await ctx.handle.db.selectFrom("music_import_fulfillments")
        .select(["execution_token", "execution_owner", "execution_phase"]).executeTakeFirstOrThrow();
      expect(intent.execution_phase).toBe("physical");
      expect(intent.execution_owner).toBeTruthy();
      token = intent.execution_token;
      expect(token).toBeTruthy();
      return testWriteAuthorizer()();
    } }).importAlbumTransfer(input());
    expect(result.status).toBe("imported");
    expect(token).toBeTruthy();
    expect((await inventory()).intents[0]).toMatchObject({ status: "completed", execution_token: null, execution_owner: null, execution_phase: null });
  });

  it("releases only its fully unwound untouched execution after a denied filesystem grant", async () => {
    let token: string | null = null;
    const result = await importer({ authorizeWrite: async () => {
      token = (await ctx.handle.db.selectFrom("music_import_fulfillments").select("execution_token").executeTakeFirstOrThrow()).execution_token;
      return null;
    } }).importAlbumTransfer(input());
    expect(token).toBeTruthy();
    expect(result.status).toBe("needs_review");
    expect(existsSync(source)).toBe(true);
    const after = await inventory();
    expect(after.intents[0]).toMatchObject({ status: "pending", execution_token: null, execution_owner: null, execution_phase: null });
    expect(after.steps.every((step) => step.attempt === 0 && step.state === "pending")).toBe(true);
  });

  it("rejects ownership drift after target hashing before metadata admission", async () => {
    const { intent } = await pending();
    const before = await inventory();
    let checks = 0;
    await expect(fulfillMusicImport(ctx.handle.db, intent.plan_id, transferId, albumId, path.join(temp, "library"), {
      authorizeMutate: async (trx?: Db) => {
        if (!trx && ++checks === 2) await ctx.handle.db.updateTable("music_import_fulfillments")
          .set({ execution_token: randomUUID(), execution_owner: "other-owner", execution_phase: "physical" })
          .where("plan_id", "=", intent.plan_id).execute();
        return grant();
      },
    })).rejects.toThrow();
    const after = await inventory();
    expect(after.files).toEqual(before.files);
    expect(after.mappings).toEqual(before.mappings);
    expect(after.owners).toEqual(before.owners);
  });

  it("keeps metadata atomic when final completion fails after the asset and mapping inserts", async () => {
    const db = ctx.handle.db;
    if (name === "sqlite") await sql`create trigger fail_music_complete before update on music_import_fulfillments
      when new.status = 'completed' begin select raise(abort, 'fixture completion failure'); end`.execute(db);
    else {
      await sql`create function fail_music_complete() returns trigger language plpgsql as $$
        begin raise exception 'fixture completion failure'; end $$`.execute(db);
      await sql`create trigger fail_music_complete before update on music_import_fulfillments
        for each row when (new.status = 'completed') execute function fail_music_complete()`.execute(db);
    }
    expect((await importer().importAlbumTransfer(input())).status).toBe("needs_review");
    const current = await inventory();
    expect(current.files).toEqual([]);
    expect(current.mappings).toEqual([]);
    expect(current.owners).toEqual([]);
    expect(current.intents[0]!.status).toBe("pending");
    if (name === "sqlite") await sql`drop trigger fail_music_complete`.execute(db);
    else await sql`drop trigger fail_music_complete on music_import_fulfillments`.execute(db);
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    expect((await inventory()).plans).toHaveLength(1);
  });

  it("rolls asset, ownership and mapping back when authority is revoked after mapping", async () => {
    const service = importer({ authorizeMutate: async (trx?: Db) => {
      if (trx?.isTransaction && await trx.selectFrom("track_file_mappings").select("track_id").executeTakeFirst()) return null;
      return grant();
    } });
    expect((await service.importAlbumTransfer(input())).status).toBe("needs_review");
    const state = await inventory();
    expect(state.files).toEqual([]);
    expect(state.mappings).toEqual([]);
    expect(state.owners).toEqual([]);
    expect(state.intents[0]!.status).toBe("pending");
  });

  it("denies a missing DB authorizer before materialization or source consumption", async () => {
    const result = await importer({}, true).importAlbumTransfer(input());
    expect(result.status).toBe("failed");
    expect(existsSync(source)).toBe(true);
    expect((await inventory()).plans).toEqual([]);
  });

  it("does not finalize a stored intent for a different caller-supplied binding", async () => {
    const { payload } = await pending();
    const before = await inventory();
    const result = await importer().importAlbumTransfer({ ...input(), binding: { ...payload.binding, title: "Other binding" } });
    expect(result.status).toBe("needs_review");
    expect(await inventory()).toEqual(before);
  });

  it("rejects oversized UTF-8 intent evidence before admission can insert it", async () => {
    const { intent, payload } = await pending();
    const db = ctx.handle.db;
    await db.deleteFrom("music_import_fulfillments").where("plan_id", "=", intent.plan_id).execute();
    const oversized = { ...payload, source: "\u00e9".repeat(4_000_000) };
    expect(JSON.stringify(oversized).length).toBeLessThan(8_000_000);
    expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBeGreaterThan(8_000_000);
    await expect(admitMusicImport(db, intent.plan_id, transferId, oversized, { authorizeMutate: grant }))
      .rejects.toThrow("exceeds its recovery limit");
    expect(await db.selectFrom("music_import_fulfillments").select("plan_id").execute()).toEqual([]);
  });

  it("enumerates only recovery IDs and filters oversized payloads in SQL before driver hydration", async () => {
    const { intent } = await pending();
    const db = ctx.handle.db;
    await db.updateTable("music_import_fulfillments").set({ payload: "\u00e9".repeat(4_000_001) })
      .where("plan_id", "=", intent.plan_id).execute();
    let hydratedPayloadBytes = 0;
    const observed = db.withPlugin({
      transformQuery({ node }) { return node; },
      async transformResult({ result }) {
        for (const row of result.rows) {
          const payload = (row as { payload?: unknown }).payload;
          if (typeof payload === "string") hydratedPayloadBytes += Buffer.byteLength(payload, "utf8");
        }
        return result;
      },
    });
    expect((await importer({}, false, observed).importAlbumTransfer(input())).status).toBe("needs_review");
    expect(hydratedPayloadBytes).toBe(0);
    expect(await db.selectFrom("music_import_fulfillments").select("status").where("plan_id", "=", intent.plan_id)
      .executeTakeFirst()).toEqual({ status: "pending" });
    expect(await db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  for (const owner of ["asset", "claim"] as const) {
    for (const timing of ["admission", "execution"] as const) {
      it(`refuses a missing physical target with retained ${owner} at ${timing}, keeping the source`, async () => {
        const db = ctx.handle.db;
        const target = new NamingEngine().track({ artist: "Synthetic artist", album: "Synthetic album",
          disc: 1, track: 1, title: "First track", extension: ".flac" }).fullPath(path.join(temp, "library"));
        let recorded = false;
        const record = async () => {
          const now = new Date().toISOString();
          const id = randomUUID();
          if (owner === "asset") {
            await db.insertInto("file_assets").values({ id, path: target, size_bytes: 1, mtime: null,
              media_info: null, discovered_at: now, verified_at: null, missing_since: now,
              created_at: now, updated_at: now, device_id: null, inode: null, link_count: null,
              quick_hash: null, import_quality: null, post_processing_until: null }).execute();
          } else {
            await new OwnershipGraph(db, async () => ({ deviceId: "fixture-device", inode: "fixture-inode",
              sizeBytes: 1, linkCount: 1, mtime: now })).ingestLibraryFile(id, target);
          }
          recorded = true;
        };
        if (timing === "admission") await record();
        const result = await importer({ authorizeWrite: async () => {
          // execute() first requests this capability after admission has committed.
          if (!recorded) await record();
          return testWriteAuthorizer()();
        } }).importAlbumTransfer(input());
        expect(result.status).toBe(timing === "admission" ? "failed" : "needs_review");
        expect(existsSync(source)).toBe(true);
        expect(existsSync(target)).toBe(false);
        const current = await inventory();
        expect(current.mappings).toEqual([]);
        expect(current.files).toHaveLength(owner === "asset" ? 1 : 0);
        expect(current.steps.filter((step) => step.state === "done")).toEqual([]);
        if (timing === "admission") expect(current.plans).toEqual([]);
      });
    }
  }

  it("runs execution checks outside transactions, allowing the job checker to use the base connection", async () => {
    let checks = 0;
    const result = await importer({ assertActive: async () => {
      await ctx.handle.db.selectFrom("album_editions").select("id").execute();
      checks++;
    } }).importAlbumTransfer(input());
    expect(result.status).toBe("imported");
    expect(checks).toBeGreaterThan(2);
  });

  it("does not restart an incomplete pending journal or admit a competing transfer", async () => {
    const service = importer({ authorizeWrite: async () => null });
    expect((await service.importAlbumTransfer(input())).status).toBe("needs_review");
    const before = await inventory();
    expect(existsSync(source)).toBe(true);
    expect((await importer().importAlbumTransfer(input())).status).toBe("needs_review");
    expect((await importer().importAlbumTransfer({ ...input(), transferId: randomUUID() })).status).toBe("needs_review");
    expect(await inventory()).toEqual(before);
    await expect(music.replaceEditionTracks(editionId, [])).rejects.toMatchObject({ statusCode: 409 });
  });

  for (const corruption of ["bytes", "object", "binding", "title", "year", "receipt", "occupancy"] as const) {
    it(`retains a pending intent when ${corruption} changed before recovery`, async () => {
      const { intent, payload } = await pending();
      const db = ctx.handle.db;
      if (corruption === "bytes") await writeFile(payload.fulfillment.file, Buffer.from("different bytes"));
      if (corruption === "object") {
        await rename(payload.fulfillment.file, `${payload.fulfillment.file}.old`);
        await writeFile(payload.fulfillment.file, bytes);
      }
      if (corruption === "binding") await db.updateTable("tracks").set({ title: "Changed while pending" })
        .where("id", "=", intent.track_id).execute();
      if (corruption === "title" || corruption === "year") await db.updateTable("album_groups")
        .set(corruption === "title" ? { title: "Changed while pending" } : { release_year: 2002 })
        .where("identity_id", "=", albumId).execute();
      if (corruption === "receipt") {
        const step = await db.selectFrom("file_operations").selectAll().where("plan_id", "=", intent.plan_id)
          .where("kind", "=", "place").executeTakeFirstOrThrow();
        const expected = JSON.parse(step.expected);
        delete expected.targetReceipt;
        await db.updateTable("file_operations").set({ expected: JSON.stringify(expected) }).where("id", "=", step.id).execute();
      }
      if (corruption === "occupancy") {
        const now = new Date().toISOString();
        const id = randomUUID();
        await db.insertInto("file_assets").values({ id, path: path.join(temp, "another.flac"), size_bytes: 1,
          mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null,
          created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null,
          import_quality: null, post_processing_until: null }).execute();
        await music.mapFileToTracks(id, [intent.track_id]);
      }
      const before = await inventory();
      expect((await importer().importAlbumTransfer(input())).status).toBe("needs_review");
      expect(await inventory()).toEqual(before);
    });
  }

  it("refuses tied matches without silently choosing a track or creating a journal", async () => {
    await music.replaceEditionTracks(editionId, [
      { disc: 1, track: 1, title: "First track", durationSeconds: 60 },
      { disc: 2, track: 1, title: "First track", durationSeconds: 60 },
    ]);
    expect((await importer().importAlbumTransfer(input())).status).toBe("failed");
    expect((await inventory()).plans).toEqual([]);
    expect(existsSync(source)).toBe(true);
  });

  it("rejects changed caller bindings before any effects and keeps upgrades disabled", async () => {
    const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
    expect((await importer().importAlbumTransfer({ ...input(), binding: { ...binding, title: "Tampered" } })).status).toBe("failed");
    expect((await inventory()).plans).toEqual([]);
    expect((await importer().importAlbumTransfer(input())).status).toBe("imported");
    await writeFile(source, bytes);
    const before = await inventory();
    const result = await importer().importAlbumTransfer({ ...input(), transferId: randomUUID(),
      policy: { requireLossless: true, preserveSource: false, allowUpgrade: true } });
    expect(result.status).toBe("failed");
    expect(await inventory()).toEqual(before);
    expect(existsSync(source)).toBe(true);
  });
});
