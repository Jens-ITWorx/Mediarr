import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("rechecks current Adult permission after the fourth broker await before consuming the duplicate name", async () => {
  const ctx = await createSqliteTestDb(),
    db = ctx.handle.db;
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-music-worker-private-"));
  const root = path.join(dir, "media", "music");
  await fsp.mkdir(root, { recursive: true });
  const runtime = createRuntime(db, { dataDir: dir, pollMs: 20 });
  try {
    const actor = await createUser(db, {
      username: "admin",
      password: randomUUID() + randomUUID(),
      role: "admin",
    });
    await db
      .insertInto("app_settings")
      .values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
      .onConflict((c) => c.column("key").doUpdateSet({ value: "1" }))
      .execute();
    await db
      .insertInto("user_permissions")
      .values({
        user_id: actor.id,
        permission: "adult",
        granted_by: actor.id,
        granted_at: new Date().toISOString(),
      })
      .execute();
    await runtime.mode.setObserve(false);
    const music = new MusicRepository(db),
      artist = await music.createArtist({ name: "Owned fixture" });
    const members = [];
    for (const title of ["A", "B"]) {
      const file = path.join(root, `${title}.flac`);
      await fsp.writeFile(file, "own identical synthetic bytes");
      const { trackIds } = await music.addAlbum(artist, {
        title,
        tracks: [{ disc: 1, track: 1, title: "Owned track" }],
      });
      const asset = await new FileAssetRepository(db).upsertByPath({ path: file, sizeBytes: 29 });
      await music.mapFileToTracks(asset.id, trackIds);
      members.push({ assetId: asset.id, path: file });
    }
    const plan = await runtime.musicDeduplication.createPlan({
      root,
      canonical: members[0]!,
      duplicate: members[1]!,
      correlationId: "owned-native-plan",
    });
    await registerPrivacyCorrelation(db, plan.id, "adult"); // Retained classification; no current Adult association is required.
    const before = await fsp.stat(members[1]!.path, { bigint: true });
    const authorize = runtime.effectBroker.authorize.bind(runtime.effectBroker);
    let checks = 0;
    vi.spyOn(runtime.effectBroker, "authorize").mockImplementation(async (effect, op) => {
      const grant = await authorize(effect, op);
      if (op === "music.deduplication" && ++checks === 4)
        await db.deleteFrom("user_permissions").where("user_id", "=", actor.id).execute();
      return grant;
    });
    const jobId = await runtime.engine.enqueue(
      "music.dedup-execute",
      { planId: plan.id, revision: plan.revision, finalize: false, requestedBy: actor.id },
      { correlationId: "owned-private-worker", resourceRef: "library:music" }
    );
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const job = await runtime.engine.get(jobId);
        expect(job?.status, job?.error ?? undefined).toBe("succeeded");
      },
      { timeout: 10000, interval: 50 }
    );
    await runtime.engine.stop();
    const job = (await runtime.engine.get(jobId))!;
    expect(JSON.parse(job.result!).status).toBe("needs_review");
    expect(checks).toBe(4);
    expect((await fsp.stat(members[1]!.path, { bigint: true })).ino).toBe(before.ino);
    expect(await fsp.readFile(members[1]!.path, "utf8")).toBe("own identical synthetic bytes");
    expect(
      await db
        .selectFrom("privacy_correlations")
        .select("scope")
        .where("correlation_id", "=", job.correlation_id)
        .executeTakeFirst()
    ).toEqual({ scope: "adult" });
  } finally {
    vi.restoreAllMocks();
    await runtime.stop();
    await ctx.cleanup();
    expect(path.basename(dir)).toMatch(/^mediarr-music-worker-private-/);
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
