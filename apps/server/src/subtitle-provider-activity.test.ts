import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { SubtitleArtifactsTable } from "@mediarr/database";
import { subtitleProviderActivity } from "./services/subtitleProviderActivity.js";

/** ST073 — what each subtitle provider actually delivered, from recorded artifacts only. */
let ctx: TestDbContext;
let fileId: string;
const now = new Date("2026-11-09T12:00:00.000Z");

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  fileId = randomUUID();
  const at = now.toISOString();
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id: fileId,
      path: "/synthetic/movie.mkv",
      size_bytes: 1,
      mtime: at,
      device_id: null,
      inode: null,
      link_count: null,
      media_info: null,
      discovered_at: at,
      verified_at: at,
      missing_since: null,
      created_at: at,
      updated_at: at,
      quick_hash: null,
      import_quality: null,
      import_revision: null,
      post_processing_until: null,
    } as never)
    .execute();
}, 120_000);
afterAll(async () => ctx.cleanup());

const artifact = (provider: string | null, origin: SubtitleArtifactsTable["origin"], createdAt: string) =>
  ctx.handle.db
    .insertInto("subtitle_artifacts")
    .values({
      id: randomUUID(),
      media_file_asset_id: fileId,
      path: null,
      language: "nl",
      forced: 0,
      hearing_impaired: 0,
      kind: "external",
      origin,
      parent_artifact_id: null,
      stream_index: null,
      provider,
      score: null,
      format: "srt",
      superseded_at: null,
      created_at: createdAt,
    })
    .execute();

it("reports the last delivery and the deliveries of the last 24 hours per provider", async () => {
  await artifact("opensubtitles", "downloaded", "2026-11-09T11:00:00.000Z");
  await artifact("opensubtitles", "downloaded", "2026-11-08T13:00:00.000Z");
  await artifact("opensubtitles", "downloaded", "2026-11-07T09:00:00.000Z");
  await artifact("podnapisi", "downloaded", "2026-10-01T08:00:00.000Z");
  // neither an embedded/extracted track nor an unattributed file counts as a provider success
  await artifact("opensubtitles", "extracted", "2026-11-09T11:30:00.000Z");
  await artifact(null, "downloaded", "2026-11-09T11:45:00.000Z");

  const activity = await subtitleProviderActivity(ctx.handle.db, now);
  expect(activity.get("opensubtitles")).toEqual({
    lastSuccessAt: "2026-11-09T11:00:00.000Z",
    downloadsLast24h: 2,
  });
  expect(activity.get("podnapisi")).toEqual({
    lastSuccessAt: "2026-10-01T08:00:00.000Z",
    downloadsLast24h: 0,
  });
  // a provider without any recorded delivery is absent, never shown as a success
  expect(activity.has("addic7ed")).toBe(false);
  expect(activity.size).toBe(2);
});
