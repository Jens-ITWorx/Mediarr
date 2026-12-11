import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { FileAssetRepository, MusicRepository, PolicyRepository } from "@mediarr/domain";
import { SoulseekService } from "./services/soulseek.js";
import type { SafeHttpClient } from "@mediarr/networking";

let ctx: TestDbContext;
let albumId: string;
let artistId: string;
let requests: string[];
let searchHook: (() => Promise<void>) | undefined;
let fallbackOnly = false;
let searchTerms: string[];
let remoteFilename: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const music = new MusicRepository(ctx.handle.db);
  artistId = await music.createArtist({ name: "Synthetic artist" });
  ({ albumId } = await music.addAlbum(artistId, {
    title: "Synthetic album",
    tracks: [{ disc: 1, track: 1, title: "Synthetic track", durationSeconds: 60 }],
  }));
  const now = nowIso();
  await ctx.handle.db
    .insertInto("integrations")
    .values({
      id: randomUUID(),
      kind: "slskd",
      name: "Synthetic slskd",
      settings: JSON.stringify({
        url: "http://fixture.invalid",
        apiKey: "fixture-only",
        pathMappings: [{ remotePrefix: "/fixture/downloads", localPrefix: "/fixture/downloads" }],
      }),
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  requests = [];
  searchHook = undefined;
  fallbackOnly = false;
  searchTerms = [];
  remoteFilename = "@@share/Synthetic album/01 Synthetic track.mp3";
});
afterEach(async () => ctx.cleanup());
const input = () => ({ albumIdentityId: albumId, resourceRef: `album:${albumId}` });

function service() {
  const http = {
    request: async (raw: string | URL, options?: { method?: string; body?: string }) => {
      const url = new URL(String(raw));
      requests.push(`${options?.method ?? "GET"} ${url.pathname}`);
      let body: unknown = {};
      if (url.pathname === "/api/v0/application") body = { version: "0.26.0" };
      else if (url.pathname === "/api/v0/searches") {
        searchTerms.push(JSON.parse(options?.body ?? "{}").searchText);
        body = { id: "fixture-search" };
      }
      else if (url.pathname.startsWith("/api/v0/searches/")) {
        await searchHook?.();
        body = {
          isComplete: true,
          responses: fallbackOnly && searchTerms.at(-1) !== "Synthetic artist Synthetic track" ? [] : [
            {
              username: "fixture-peer",
              hasFreeUploadSlot: true,
              uploadSpeed: 1_000_000,
              queueLength: 0,
              files: [
                { filename: remoteFilename, size: 1_000_000 },
              ],
            },
          ],
        };
      } else if (url.pathname === "/api/v0/transfers/downloads/batches") {
        const request = JSON.parse(options?.body ?? "{}");
        body = { batch: { id: request.id, transfers: [] }, failures: [] };
      } else if (url.pathname.startsWith("/api/v0/transfers/downloads/batches/"))
        body = { transfers: [] };
      const text = JSON.stringify(body);
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(text),
        url: String(raw),
        text: () => text,
        json: () => body,
      };
    },
  } as unknown as SafeHttpClient;
  return new SoulseekService(ctx.handle.db, http, {
    musicLibraryRoot: "/fixture/library",
    pollMs: 1,
    maxPollMs: 25,
  });
}

describe.each(["album", "artist"] as const)("Music persisted %s quality acquisition", (scope) => {
  const set = (fields: Record<string, unknown>) => new PolicyRepository(ctx.handle.db).setFields(
    scope === "artist" ? { scopeType: "source", scopeId: `artist:${artistId}` } : { scopeType: "entity", scopeId: albumId }, fields
  );
  it("reports policy drift before transfer admission as a held decision without starting a batch", async () => {
    await set({ minFormatTier: "lossy" });
    let changed = false;
    const result = await service().acquireAlbum({ ...input(), assertActive: async () => {
      if (!changed && await ctx.handle.db.selectFrom("soulseek_candidate_snapshots").select("id").executeTakeFirst()) {
        changed = true;
        await set({ minFormatTier: "lossless" });
      }
    } });
    expect(changed).toBe(true);
    expect(result.status).toBe("blocked");
    expect(requests.some((request) => request.includes("POST /api/v0/transfers"))).toBe(false);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });
  it("uses the scope's minimum format and persists its exact provenance", async () => {
    await set({ minFormatTier: "lossy" });
    const result = await service().acquireAlbum(input());
    expect(result.status).not.toBe("no-winner");
    const selected = await ctx.handle.db
      .selectFrom("soulseek_candidate_snapshots")
      .select("match_evidence")
      .where("resource_ref", "=", input().resourceRef)
      .where("decision", "=", "selected")
      .executeTakeFirstOrThrow();
    const snapshot = JSON.parse(selected.match_evidence);
    expect(snapshot.qualityPolicy.policy.minFormatTier).toBe("lossy");
    expect(snapshot.qualityPolicy.provenance.minFormatTier).toMatchObject(scope === "artist"
      ? { scopeType: "source", scopeId: `artist:${artistId}` }
      : { scopeType: "entity", scopeId: albumId });
    const transfer = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .select("candidate")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(transfer.candidate).qualityPolicy).toEqual(snapshot.qualityPolicy);
  });

  it("refuses invalid stored values before search or enqueue", async () => {
    await set({ minFormatTier: "invalid-format" });
    expect((await service().acquireAlbum(input())).status).toBe("blocked");
    expect(requests.filter((request) => request.startsWith("POST "))).toEqual([]);
  });

  it("refuses policy drift during search before selecting or enqueuing", async () => {
    await set({ minFormatTier: "lossy" });
    searchHook = async () => {
      await set({ minFormatTier: "lossless" });
    };
    expect((await service().acquireAlbum(input())).status).toBe("blocked");
    expect(requests.some((r) => r.includes("POST /api/v0/transfers"))).toBe(false);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });

  it("rechecks policy after job preflight and retains the refused transfer", async () => {
    await set({ minFormatTier: "lossy" });
    let changed = false;
    const result = await service().acquireAlbum({
      ...input(),
      assertActive: async () => {
        if (
          !changed &&
          (await ctx.handle.db.selectFrom("soulseek_transfers").select("id").executeTakeFirst())
        ) {
          changed = true;
          await set({ minFormatTier: "lossless" });
        }
      },
    });
    expect(changed).toBe(true);
    expect(result.status).toBe("blocked");
    expect(requests.some((r) => r.includes("POST /api/v0/transfers"))).toBe(false);
    expect(
      (
        await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .select("state")
          .executeTakeFirstOrThrow()
      ).state
    ).toBe("needs_review");
  });
});

it("searches missing tracks after album misses without requiring already occupied tracks again", async () => {
  const db = ctx.handle.db;
  const edition = await db.selectFrom("album_editions").select("id").where("album_group_identity_id", "=", albumId).executeTakeFirstOrThrow();
  await new MusicRepository(db).replaceEditionTracks(edition.id, [
    { disc: 1, track: 1, title: "Synthetic track", durationSeconds: 60 },
    { disc: 1, track: 2, title: "Present track" },
  ]);
  const present = await db.selectFrom("tracks").select("id").where("album_edition_id", "=", edition.id).where("track_number", "=", 2).executeTakeFirstOrThrow();
  const file = await new FileAssetRepository(db).upsertByPath({ path: "/fixture/library/present.flac", sizeBytes: 123, mtime: nowIso() });
  await new MusicRepository(db).mapFileToTracks(file.id, [present.id]);
  await new PolicyRepository(db).setFields({ scopeType: "entity", scopeId: albumId }, { minFormatTier: "lossy", requireComplete: true });
  fallbackOnly = true;
  expect((await service().acquireAlbum(input())).status).not.toBe("no-winner");
  expect(searchTerms).toEqual(["Synthetic artist Synthetic album", "Synthetic album", "Synthetic artist Synthetic track"]);
  const snapshot = await db.selectFrom("soulseek_candidate_snapshots").selectAll().where("decision", "=", "selected").executeTakeFirstOrThrow();
  expect(snapshot.search_id).toMatch(/missing track/);
  expect(JSON.parse(snapshot.completeness!)).toMatchObject({ expectedTracks: 1, matchedTracks: 1, complete: true });
  const missing = await db.selectFrom("tracks").select("id").where("album_edition_id", "=", edition.id).where("track_number", "=", 1).executeTakeFirstOrThrow();
  expect(JSON.parse(snapshot.match_evidence).wantedTrackIds).toEqual([missing.id]);
  const envelope = JSON.parse((await db.selectFrom("soulseek_transfers").select("candidate").executeTakeFirstOrThrow()).candidate);
  expect(envelope.binding.tracks).toHaveLength(2);
  expect(envelope.policy.allowUpgrade).toBe(false);
  expect(await db.selectFrom("track_file_mappings").selectAll().where("track_id", "=", present.id).execute()).toHaveLength(1);
});

it("does not weaken complete-album policy for a partial missing-track offer", async () => {
  const db = ctx.handle.db;
  const edition = await db.selectFrom("album_editions").select("id").where("album_group_identity_id", "=", albumId).executeTakeFirstOrThrow();
  await new MusicRepository(db).replaceEditionTracks(edition.id, [
    { disc: 1, track: 1, title: "Synthetic track", durationSeconds: 60 },
    { disc: 1, track: 2, title: "Other missing track" },
  ]);
  await new PolicyRepository(db).setFields({ scopeType: "entity", scopeId: albumId }, { minFormatTier: "lossy", requireComplete: true });
  fallbackOnly = true;
  expect((await service().acquireAlbum(input())).status).toBe("no-winner");
  expect(searchTerms).toContain("Synthetic artist Synthetic track");
  expect(searchTerms).toContain("Synthetic artist Other missing track");
  expect(requests.some((r) => r.includes("POST /api/v0/transfers"))).toBe(false);
});

it.each([
  { missingDisc: 1, presentTitle: "Present track", offer: "01.mp3" },
  { missingDisc: 1, presentTitle: "Synthetic track", offer: "Synthetic track.mp3" },
  { missingDisc: 2, presentTitle: "Present track", offer: "CD1/01 Synthetic track.mp3" },
])("refuses ambiguous or wrong-disc evidence before transfer for missing disc $missingDisc", async ({ missingDisc, presentTitle, offer }) => {
  const db = ctx.handle.db;
  const music = new MusicRepository(db);
  const edition = await db.selectFrom("album_editions").select("id")
    .where("album_group_identity_id", "=", albumId).executeTakeFirstOrThrow();
  await music.replaceEditionTracks(edition.id, [
    { disc: missingDisc, track: 1, title: "Synthetic track", durationSeconds: 60 },
    { disc: missingDisc === 1 ? 2 : 1, track: 1, title: presentTitle, durationSeconds: 60 },
  ]);
  const present = await db.selectFrom("tracks").select("id").where("album_edition_id", "=", edition.id)
    .where("disc_number", "=", missingDisc === 1 ? 2 : 1).executeTakeFirstOrThrow();
  const asset = await new FileAssetRepository(db).upsertByPath({ path: "/fixture/library/present.flac", sizeBytes: 123 });
  await music.mapFileToTracks(asset.id, [present.id]);
  const original = await db.selectFrom("track_file_mappings").selectAll().execute();
  await new PolicyRepository(db).setFields({ scopeType: "entity", scopeId: albumId }, { minFormatTier: "lossy" });
  remoteFilename = `@@share/Synthetic album/${offer}`;
  expect((await service().acquireAlbum(input())).status).toBe("no-winner");
  expect(requests.some((request) => request.includes("POST /api/v0/transfers"))).toBe(false);
  expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(original);
  const snapshots = await db.selectFrom("soulseek_candidate_snapshots").selectAll().execute();
  expect(snapshots.length).toBeGreaterThan(0);
  expect(snapshots.every((snapshot) => snapshot.decision === "rejected")).toBe(true);
  expect(JSON.parse(snapshots[0]!.match_evidence).editionTrackPositions).toHaveLength(2);
});

it("holds a fully occupied album rather than initiating an implicit upgrade", async () => {
  const db = ctx.handle.db;
  const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
  const file = await new FileAssetRepository(db).upsertByPath({ path: "/fixture/library/existing.mp3", sizeBytes: 123, mtime: nowIso() });
  await new MusicRepository(db).mapFileToTracks(file.id, [track.id]);
  await new PolicyRepository(db).setFields({ scopeType: "entity", scopeId: albumId }, { minFormatTier: "lossy" });
  expect((await service().acquireAlbum(input())).status).toBe("blocked");
  expect(searchTerms).toEqual([]);
  expect(requests.some((r) => r.includes("POST /api/v0/transfers"))).toBe(false);
});

it("keeps mapped assets marked missing occupied rather than authorizing implicit replacement", async () => {
  const db = ctx.handle.db;
  const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
  const file = await new FileAssetRepository(db).upsertByPath({ path: "/fixture/library/absent.flac", sizeBytes: 123 });
  await new MusicRepository(db).mapFileToTracks(file.id, [track.id]);
  await db.updateTable("file_assets").set({ missing_since: nowIso() }).where("id", "=", file.id).execute();
  expect((await service().acquireAlbum(input())).status).toBe("blocked");
  expect(searchTerms).toEqual([]);
});

it("preserves the lossless threshold during track-title fallback", async () => {
  fallbackOnly = true;
  expect((await service().acquireAlbum(input())).status).toBe("no-winner");
  expect(searchTerms).toContain("Synthetic artist Synthetic track");
  expect(requests.some((request) => request.includes("POST /api/v0/transfers"))).toBe(false);
});

it("resumes an active transfer before applying the fully-occupied new-search rule", async () => {
  const db = ctx.handle.db;
  await new PolicyRepository(db).setFields({ scopeType: "entity", scopeId: albumId }, { minFormatTier: "lossy" });
  await service().acquireAlbum(input());
  const transfer = await db.selectFrom("soulseek_transfers").selectAll().executeTakeFirstOrThrow();
  // A held legacy transfer must still reach its existing review path, not disappear behind inventory.
  await db.updateTable("soulseek_transfers").set({ state: "needs_review", completed_path: null, candidate: "{}" }).where("id", "=", transfer.id).execute();
  const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
  const file = await new FileAssetRepository(db).upsertByPath({ path: "/fixture/library/present.flac", sizeBytes: 123 });
  await new MusicRepository(db).mapFileToTracks(file.id, [track.id]);
  searchTerms = [];
  requests = [];
  const result = await service().acquireAlbum(input());
  expect(result.status).toBe("blocked");
  expect(result.reason).toContain("Saved Music transfer requires review");
  expect(searchTerms).toEqual([]);
  expect(requests).toEqual([]);
  expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toHaveLength(1);
});
