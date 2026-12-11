import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { RootFolderRepository, RepresentationProfileRepository } from "@mediarr/domain";
import { ComicRepository } from "@mediarr/comics";
import { evaluateMusicRenditionQuality } from "@mediarr/contracts";
import { domainProfileStartpointsSchema } from "@mediarr/contracts/requests/domain-profile-startpoints";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import { loadDefaultPolicy,ensureDefaultPolicies } from "./policy.js";
import {
  beginConfigRestorePoint,
  previewConfigRestorePoint,
  restoreConfigPoint,
} from "./configRestorePoints.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
it("ST023 actual native startpoints create usable audio/archive policies, preserve clones and restore, and require reviewed comic assignments", async () => {
  const ctx = await createSqliteTestDb();
  cleanups.push(() => ctx.cleanup());
  const db = ctx.handle.db,
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-domain-startpoints-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const music = path.join(dir, "music");
  await mkdir(music);
  await ensureDefaultPolicies(db);
  const root = await new RootFolderRepository(db).create({
    domain: "music",
    path: music,
    label: "Music",
  });
  const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    runtime = createRuntime(db, { dataDir: dir, appConfig: { allowPrivateHosts: [], mediaRoots: { music } } }),
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "native-profile-fixture-secret" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    const listed = await app.inject({ url: "/api/v1/profile-startpoints", headers });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.headers["cache-control"]).toBe("no-store");
    const startpoints = domainProfileStartpointsSchema.parse(listed.json());
    expect(startpoints.startpoints).toHaveLength(4);
    expect(startpoints.musicRoots).toContainEqual({ id: root, label: "Music" });
    const audio = startpoints.startpoints.find((point) => point.model === "audio-quality-profile")!;
    if (audio.model !== "audio-quality-profile") throw new Error("missing native audio startpoint");
    await runtime.mode.setObserve(true);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/policy/profiles",
          headers,
          payload: { name: "Held M4B", audioPolicy: audio.audioPolicy },
        })
      ).statusCode
    ).toBe(503);
    await runtime.mode.setObserve(false);
    const audioCreated = await app.inject({
      method: "POST",
      url: "/api/v1/policy/profiles",
      headers,
      payload: { name: "Native M4B", audioPolicy: audio.audioPolicy },
    });
    expect(audioCreated.statusCode, audioCreated.body).toBe(201);
    const clonedAudio = await app.inject({
      method: "POST",
      url: "/api/v1/policy/profiles",
      headers,
      payload: {
        name: "M4B clone",
        cloneFrom: audioCreated.json().id,
        expectedUpdatedAt: audioCreated.json().updatedAt,
      },
    });
    expect(clonedAudio.statusCode, clonedAudio.body).toBe(201);
    expect(
      JSON.parse(
        (
          await db
            .selectFrom("quality_profiles")
            .select("audio_policy")
            .where("id", "=", clonedAudio.json().id)
            .executeTakeFirstOrThrow()
        ).audio_policy!
      )
    ).toEqual(audio.audioPolicy);
    const mp3 = startpoints.startpoints.find((point) => point.id === "music-mp3-320")!;
    if (mp3.model !== "representation-profile") throw new Error("missing music startpoint");
    const profile = await app.inject({
      method: "POST",
      url: "/api/v1/representation-profiles",
      headers,
      payload: {
        name: "Native MP3 320",
        domain: "music",
        isDefault: false,
        slots: [
          {
            key: "main",
            label: "MP3 320",
            qualityProfileId: null,
            rootFolderId: root,
            clientTag: null,
            required: true,
            audioTarget: mp3.audioTarget,
            upgradeCutoff: mp3.upgradeCutoff,
          },
        ],
      },
    });
    expect(profile.statusCode, profile.body).toBe(201);
    const slot = (await new RepresentationProfileRepository(db).get(profile.json().id))!.slots[0]!;
    expect(
      evaluateMusicRenditionQuality(slot.audioTarget, slot.upgradeCutoff, {
        codec: "mp3",
        bitrate: 128000,
        sampleRate: 44100,
        bitsPerSample: null,
      }).status
    ).toBe("upgrade_wanted");
    expect(
      evaluateMusicRenditionQuality(slot.audioTarget, slot.upgradeCutoff, {
        codec: "mp3",
        bitrate: 320000,
        sampleRate: 44100,
        bitsPerSample: null,
      }).status
    ).toBe("meets");
    const comic = startpoints.startpoints.find((point) => point.model === "comic-quality-profile")!;
    if (comic.model !== "comic-quality-profile") throw new Error("missing comic startpoint");
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/policy/profiles",
      headers,
      payload: { name: "Native CBZ", comicPolicy: comic.comicPolicy },
    });
    expect(created.statusCode, created.body).toBe(201);
    const profileId = created.json().id as string;
    const clone = await app.inject({
      method: "POST",
      url: "/api/v1/policy/profiles",
      headers,
      payload: {
        name: "CBZ clone",
        cloneFrom: profileId,
        expectedUpdatedAt: created.json().updatedAt,
      },
    });
    expect(clone.statusCode, clone.body).toBe(201);
    expect(
      JSON.parse(
        (
          await db
            .selectFrom("quality_profiles")
            .select("comic_policy")
            .where("id", "=", clone.json().id)
            .executeTakeFirstOrThrow()
        ).comic_policy!
      )
    ).toEqual(comic.comicPolicy);
    const repo = new ComicRepository(db),
      seriesId = await repo.createSeries({ title: "Native comics", monitored: true }),
      issueId = await repo.upsertIssue(seriesId, { issueIdentifier: "1", monitored: true });
    const base = `/api/v1/comics/series/${seriesId}/archive-profile`,
      before = await app.inject({ url: base, headers });
    expect(before.statusCode, before.body).toBe(200);
    const assigned = await app.inject({
      method: "PUT",
      url: base,
      headers,
      payload: { profileId, expectedRevision: before.json().revision },
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: base,
          headers,
          payload: { profileId: null, expectedRevision: before.json().revision },
        })
      ).statusCode
    ).toBe(409);
    const current = await runtime.orchestrator.resolveCurrentDecisionContext(
      `comic-issue:${issueId}`,
      await loadDefaultPolicy(db)
    );
    expect(current.policy.profileId).toBe(profileId);
    expect(current.policy.comicPolicy).toEqual(comic.comicPolicy);
    const references = await app.inject({
      url: `/api/v1/policy/profiles/${profileId}/references`,
      headers,
    });
    expect(references.statusCode, references.body).toBe(200);
    expect(references.json().counts.comic_series).toBe(1);
    expect(references.json().deletionAvailable).toBe(false);
    const point = await db.transaction().execute(async (trx) => {
      const finish = await beginConfigRestorePoint(trx, {
        operation: "test.comic.native-policy",
        selection: [{ table: "quality_profiles", ids: [profileId] }],
      });
      await trx
        .updateTable("quality_profiles")
        .set({
          comic_policy: JSON.stringify({ version: 1, allowedFormats: ["cbr"] }),
          updated_at: "2090-01-01T00:00:00.000Z",
        })
        .where("id", "=", profileId)
        .execute();
      return (await finish())!;
    });
    const preview = await previewConfigRestorePoint(db, point);
    expect(preview.restorable, preview.reason ?? "").toBe(true);
    await restoreConfigPoint(db, point, preview.revision, async () => {});
    expect(
      JSON.parse(
        (
          await db
            .selectFrom("quality_profiles")
            .select("comic_policy")
            .where("id", "=", profileId)
            .executeTakeFirstOrThrow()
        ).comic_policy!
      )
    ).toEqual(comic.comicPolicy);
  } finally {
    await app.close();
    await runtime.stop();
  }
}, 60000);
