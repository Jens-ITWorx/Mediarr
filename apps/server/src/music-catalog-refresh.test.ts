import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository, IdentityRepository } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { MusicBrainzProvider, type MusicBrainzReleaseGroupPage } from "@mediarr/metadata";
import { createMusicCatalogService } from "./services/musicCatalog.js";

const dialects = await testDialects();
function page(offset: number, total = 601): MusicBrainzReleaseGroupPage {
  const count = Math.min(100, total - offset);
  return {
    offset,
    total,
    nextOffset: offset + count < total ? offset + count : null,
    skipped: 0,
    releaseGroups: Array.from({ length: count }, (_, i) => ({
      mbid: `22222222-2222-4222-8222-${String(offset + i).padStart(12, "0")}`,
      title: `Album ${String(offset + i).padStart(3, "0")}`,
      primaryType: "Album",
      secondaryTypes: ["Unknown future type"],
      firstReleaseDate: "1990-01-01",
      year: 1990,
      albumType: "album",
    })),
  };
}
for (const dialect of dialects)
  describe(`durable music catalog [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create(),
        db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Owned catalog artist", monitored: false });
      await new IdentityRepository(db).setExternalAlias(artistId, {
        provider: "musicbrainz",
        namespace: "artist",
        value: randomUUID(),
      });
      return { ...ctx, db, music, artistId };
    }
    it("observes601groups acrossseven durable pages and service restarts without adopting", async () => {
      const f = await fixture();
      try {
        const calls: number[] = [];
        const fetch = async (_id: string, offset: number) => {
          calls.push(offset);
          return page(offset);
        };
        let service = createMusicCatalogService(f.db, fetch);
        const first = await service.start(f.artistId);
        expect((await service.start(f.artistId)).generationId).toBe(first.generationId);
        for (let offset = 0; offset <= 600; offset += 100) {
          service = createMusicCatalogService(f.db, fetch);
          await service.processPage({ generationId: first.generationId, offset });
        }
        expect(calls).toEqual([0, 100, 200, 300, 400, 500, 600]);
        expect((await service.status(f.artistId)).current).toMatchObject({
          status: "complete",
          receivedCount: 601,
        });
        expect(await service.list(f.artistId, { offset: 600, limit: 100 })).toMatchObject({
          total: 601,
          entries: [
            {
              title: "Album 600",
              secondaryTypes: ["Unknown future type"],
              firstReleaseDate: "1990-01-01",
              inLibrary: false,
            },
          ],
        });
        expect(await f.db.selectFrom("album_groups").selectAll().execute()).toHaveLength(0);
        const jobs = await f.db.selectFrom("jobs").selectAll().execute();
        expect(jobs).toHaveLength(7);
        expect(new Set(jobs.map((j) => j.type))).toEqual(new Set(["music.catalog-page"]));
      } finally {
        await f.cleanup();
      }
    });
    it("publishes exact partial-date evidence and retains the prior catalog when a date is quarantined", async () => {
      const f = await fixture();
      try {
        let date = "2001-09";
        const provider = new MusicBrainzProvider({
          request: async (url) => {
            const body = {
              "release-group-count": 1,
              "release-groups": [
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  title: "Dated album",
                  "first-release-date": date,
                },
              ],
            };
            return {
              statusCode: 200,
              headers: {},
              body: Buffer.from(JSON.stringify(body)),
              url: String(url),
              text: () => JSON.stringify(body),
              json: () => body,
            };
          },
        });
        const service = createMusicCatalogService(f.db, (id, offset, signal) =>
          provider.listReleaseGroupsPage(id, offset, signal)
        );
        const first = await service.start(f.artistId);
        await service.processPage({ generationId: first.generationId, offset: 0 });
        const before = await service.list(f.artistId, { offset: 0, limit: 100 });
        expect(before.entries[0]).toMatchObject({ firstReleaseDate: "2001-09", year: 2001 });
        date = "2001-02-29";
        const next = await service.start(f.artistId);
        await service.processPage({ generationId: next.generationId, offset: 0 });
        expect(await service.status(f.artistId)).toMatchObject({
          current: { id: first.generationId, status: "complete" },
          last: { id: next.generationId, status: "incomplete", skippedCount: 1 },
        });
        expect(await service.list(f.artistId, { offset: 0, limit: 100 })).toEqual(before);
        expect(
          await f.db
            .selectFrom("music_catalog_entries")
            .selectAll()
            .where("generation_id", "=", next.generationId)
            .execute()
        ).toEqual([]);
        expect(await f.db.selectFrom("album_groups").selectAll().execute()).toEqual([]);
      } finally {
        await f.cleanup();
      }
    });

    it("preserves completed snapshot onproviderfailure and offersretry afterterminaljob", async () => {
      const f = await fixture();
      try {
        let fail = false;
        const service = createMusicCatalogService(f.db, async (_id, offset) => {
          if (fail) throw Error("secret-provider-details");
          return page(offset, 1);
        });
        const first = await service.start(f.artistId);
        await service.processPage({ generationId: first.generationId, offset: 0 });
        fail = true;
        const second = await service.start(f.artistId);
        await service.processPage({ generationId: second.generationId, offset: 0 });
        const status = await service.status(f.artistId);
        expect(status.current?.id).toBe(first.generationId);
        expect(status.last?.status).toBe("failed");
        expect(status.last?.error).not.toContain("secret-provider");
        expect((await service.list(f.artistId, { offset: 0, limit: 100 })).total).toBe(1);
        const retry = await service.start(f.artistId);
        await f.db
          .updateTable("jobs")
          .set({ status: "failed" })
          .where("id", "=", retry.jobId)
          .execute();
        expect(await service.status(f.artistId)).toMatchObject({
          activeGenerationId: null,
          last: { status: "failed" },
        });
        expect((await service.start(f.artistId)).generationId).not.toBe(retry.generationId);
      } finally {
        await f.cleanup();
      }
    });
    it("blocks changed totals, duplicate identities and skipped rows from publication", async () => {
      const f = await fixture();
      try {
        for (const mode of ["total", "duplicate", "skipped"]) {
          const service = createMusicCatalogService(f.db, async (_id, offset) => {
            const p = page(offset, 201);
            if (offset) {
              if (mode === "total") return page(offset, 202);
              if (mode === "duplicate") p.releaseGroups[0]!.mbid = page(0).releaseGroups[0]!.mbid;
              if (mode === "skipped") {
                p.releaseGroups.pop();
                p.skipped = 1;
              }
            }
            return p;
          });
          const run = await service.start(f.artistId);
          await service.processPage({ generationId: run.generationId, offset: 0 });
          await service.processPage({ generationId: run.generationId, offset: 100 });
          expect(await service.status(f.artistId)).toMatchObject({
            current: null,
            last: { status: "incomplete" },
          });
        }
      } finally {
        await f.cleanup();
      }
    });
    it("rolls back rows andcursor when continuationenqueue fails", async () => {
      const f = await fixture();
      try {
        const service = createMusicCatalogService(f.db, async (_id, offset) => page(offset));
        const run = await service.start(f.artistId);
        const spy = vi
          .spyOn(JobEngine.prototype, "enqueue")
          .mockRejectedValueOnce(Error("Owned queue failure"));
        try {
          await service.processPage({ generationId: run.generationId, offset: 0 });
        } finally {
          spy.mockRestore();
        }
        expect(await f.db.selectFrom("music_catalog_entries").selectAll().execute()).toHaveLength(
          0
        );
        expect((await service.status(f.artistId)).last).toMatchObject({
          cursor: 0,
          status: "failed",
        });
        expect(await f.db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    });
    it("serializes duplicate starts and ignores stale page replay", async () => {
      const f = await fixture();
      try {
        const service = createMusicCatalogService(f.db, async (_id, offset) => page(offset, 101));
        const runs = await Promise.all([service.start(f.artistId), service.start(f.artistId)]);
        expect(runs[0]!.generationId).toBe(runs[1]!.generationId);
        await service.processPage({ generationId: runs[0]!.generationId, offset: 0 });
        expect(
          await service.processPage({ generationId: runs[0]!.generationId, offset: 0 })
        ).toMatchObject({ status: "superseded" });
        expect(await f.db.selectFrom("jobs").selectAll().execute()).toHaveLength(2);
      } finally {
        await f.cleanup();
      }
    });
    it("reports an incomplete scan at the explicit page ceiling", async () => {
      const f = await fixture();
      try {
        const service = createMusicCatalogService(f.db, async (_id, offset) => page(offset, 10001));
        const run = await service.start(f.artistId);
        await f.db
          .updateTable("music_catalog_generations")
          .set({ cursor: 9900, revision: 99, provider_total: 10001, received_count: 9900 })
          .where("id", "=", run.generationId)
          .execute();
        await service.processPage({ generationId: run.generationId, offset: 9900 });
        expect(await service.status(f.artistId)).toMatchObject({
          current: null,
          last: { status: "incomplete" },
        });
        expect((await service.status(f.artistId)).last?.error).toContain("limit");
        expect(await f.db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    });
    it("preserves cursor onabort and reports missingartists", async () => {
      const f = await fixture();
      try {
        const service = createMusicCatalogService(f.db, async (_id, offset) => page(offset));
        const run = await service.start(f.artistId);
        const controller = new AbortController();
        controller.abort();
        await expect(
          service.processPage({ generationId: run.generationId, offset: 0 }, controller.signal)
        ).rejects.toBeDefined();
        expect((await service.status(f.artistId)).last?.cursor).toBe(0);
        await expect(service.status(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
      } finally {
        await f.cleanup();
      }
    });
  });
