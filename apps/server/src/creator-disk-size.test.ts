import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository } from "@mediarr/creator";
import { FileAssetRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Creator current disk sizes [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let dir: string;
    let cookie: string;
    beforeAll(async () => {
      ctx = await dialect.create();
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-creator-disk-"));
      runtime = createRuntime(ctx.handle.db, { dataDir: dir });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-web"),
      });
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    });
    afterAll(async () => {
      await runtime?.stop();
      await app?.close();
      await ctx?.cleanup();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    async function get(url: string) {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1${url}`,
        headers: { cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    }
    async function fixture(sizes: (number | null)[]) {
      const db = ctx.handle.db;
      const repo = new CreatorRepository(db);
      const creatorId = await repo.findOrCreateCreator({
        providerChannelId: randomUUID(),
        name: "Disk fixture",
      });
      const sourceId = await runtime.monitor.createSource({
        kind: "youtube-channel",
        provider: "creator-extractor",
        locator: "https://youtube.com/channel/UCfixture",
        label: "Disk fixture",
        mode: "paused",
      });
      const rows = [];
      for (const [index, size] of sizes.entries()) {
        const externalId = randomUUID();
        const { id: mediaId } = await repo.upsertMedia({
          providerMediaId: externalId,
          creatorIdentityId: creatorId,
          title: `Fixture ${index}`,
          url: `https://youtube.com/watch?v=${externalId}`,
          contentKind: "video",
          publishedAt: new Date(2024, 0, index + 1).toISOString(),
        });
        if (size !== null) {
          const file = await new FileAssetRepository(db).upsertByPath({
            path: `/fixture/${randomUUID()}`,
            sizeBytes: size,
          });
          await repo.linkMediaFile(mediaId, file.id);
        }
        const itemId = randomUUID();
        const state = index % 2 === 0 ? "review" : "skipped";
        await db
          .insertInto("discovered_items")
          .values({
            id: itemId,
            source_id: sourceId,
            external_id: externalId,
            title: `Fixture ${index}`,
            published_at: null,
            metadata: "{}",
            state,
            reason: null,
            discovered_at: new Date(2024, 0, index + 1).toISOString(),
            updated_at: new Date().toISOString(),
          })
          .execute();
        rows.push({
          id: itemId,
          mediaId,
          sizeBytes: size === null ? 0 : Number.isSafeInteger(size) && size >= 0 ? size : null,
          state,
        });
      }
      return { creatorId, sourceId, rows };
    }

    it("sorts the full discovery ledger before 100-row pagination, preserving filters and identity ties", async () => {
      const sizes = Array.from({ length: 107 }, (_, n) =>
        n < 100
          ? (n % 23) * 10
          : [
              -1,
              Number.MAX_SAFE_INTEGER + 1,
              dialect.name === "sqlite" ? 0.5 : -2,
              null,
              0,
              40,
              40,
            ][n - 100]!
      );
      const { sourceId, rows } = await fixture(sizes);
      for (const order of ["asc", "desc"] as const) {
        for (const state of [undefined, "review"] as const) {
          const expected = rows
            .filter((row) => !state || row.state === state)
            .sort(
              (a, b) =>
                Number(a.sizeBytes === null) - Number(b.sizeBytes === null) ||
                (a.sizeBytes === null || b.sizeBytes === null
                  ? 0
                  : order === "asc"
                    ? a.sizeBytes - b.sizeBytes
                    : b.sizeBytes - a.sizeBytes) ||
                a.id.localeCompare(b.id)
            );
          const actual = [];
          for (const offset of [0, 100]) {
            const page = await get(
              `/creators/sources/${sourceId}/items?sort=size-${order}&offset=${offset}${state ? `&state=${state}` : ""}`
            );
            expect(page.total).toBe(expected.length);
            expect(page.offset).toBe(offset);
            actual.push(
              ...page.items.map(
                (row: {
                  id: string;
                  mediaId: string;
                  sizeBytes: number | null;
                  state: string;
                }) => ({
                  id: row.id,
                  mediaId: row.mediaId,
                  sizeBytes: row.sizeBytes,
                  state: row.state,
                })
              )
            );
          }
          expect(actual).toEqual(expected);
        }
      }
      const original = await get(`/creators/sources/${sourceId}/items`);
      expect(original.items[0].id).toBe(rows.at(-1)!.id);
      const invalid = await app.inject({
        method: "GET",
        url: `/api/v1/creators/sources/${sourceId}/items?sort=bad`,
        headers: { cookie },
      });
      expect(invalid.statusCode).toBe(400);
    });

    it("uses current assets, deduplicates creator totals, and agrees across list, detail and ledger", async () => {
      const { creatorId, sourceId, rows } = await fixture([40, 30, 999, null]);
      const db = ctx.handle.db;
      const repo = new CreatorRepository(db);
      const first = await repo.getMedia(rows[0]!.mediaId);
      await repo.linkMediaFile(rows[1]!.mediaId, first!.file_asset_id!);
      const missing = await repo.getMedia(rows[2]!.mediaId);
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", missing!.file_asset_id!)
        .execute();
      const detail = await get(`/creators/${creatorId}`);
      expect(detail.creator.sizeBytes).toBe(40);
      expect(detail.media.map((row: { sizeBytes: number }) => row.sizeBytes)).toEqual([
        0, 0, 40, 40,
      ]);
      expect(
        (await get("/creators")).creators.find(
          (row: { identity_id: string }) => row.identity_id === creatorId
        ).sizeBytes
      ).toBe(40);
      expect((await get(`/creator-media/${rows[2]!.mediaId}`)).media).toMatchObject({
        file_asset_id: missing!.file_asset_id,
        sizeBytes: 0,
      });
      expect(
        (await get(`/creators/sources/${sourceId}/items?sort=size-desc`)).items.map(
          (row: { sizeBytes: number }) => row.sizeBytes
        )
      ).toEqual([40, 40, 0, 0]);
      await db
        .updateTable("file_assets")
        .set({ size_bytes: -1 })
        .where("id", "=", first!.file_asset_id!)
        .execute();
      expect((await get(`/creators/${creatorId}`)).creator.sizeBytes).toBeNull();
      expect((await get(`/creator-media/${rows[0]!.mediaId}`)).media.sizeBytes).toBeNull();
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", first!.file_asset_id!)
        .execute();
      expect((await get(`/creators/${creatorId}`)).creator.sizeBytes).toBe(0);
    });

    it.each([
      [Number.MAX_SAFE_INTEGER + 1],
      ...(dialect.name === "sqlite" ? [[0.5]] : []),
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ])("keeps corrupt or overflowing totals unknown: %j", async (...sizes) => {
      const { creatorId } = await fixture(sizes);
      expect((await get(`/creators/${creatorId}`)).creator.sizeBytes).toBeNull();
      expect(
        (await get("/creators")).creators.find(
          (row: { identity_id: string }) => row.identity_id === creatorId
        ).sizeBytes
      ).toBeNull();
    });

    it("accepts the safe integer boundary and makes a one-byte aggregate overflow unknown", async () => {
      const { creatorId, rows } = await fixture([Number.MAX_SAFE_INTEGER, 1]);
      expect((await get(`/creators/${creatorId}`)).creator.sizeBytes).toBeNull();
      expect((await get(`/creator-media/${rows[0]!.mediaId}`)).media.sizeBytes).toBe(
        Number.MAX_SAFE_INTEGER
      );
      const missing = await new CreatorRepository(ctx.handle.db).getMedia(rows[1]!.mediaId);
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", missing!.file_asset_id!)
        .execute();
      expect((await get(`/creators/${creatorId}`)).creator.sizeBytes).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("preserves unmatched discoveries, empty creators and not-found responses", async () => {
      const { creatorId, sourceId } = await fixture([]);
      const itemId = randomUUID();
      await ctx.handle.db
        .insertInto("discovered_items")
        .values({
          id: itemId,
          source_id: sourceId,
          external_id: randomUUID(),
          title: "No canonical media",
          state: "review",
          reason: null,
          metadata: "{}",
          published_at: null,
          discovered_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
      expect(await get(`/creators/${creatorId}`)).toMatchObject({
        creator: { sizeBytes: 0 },
        media: [],
      });
      for (const sort of ["newest", "size-asc", "size-desc"]) {
        expect(await get(`/creators/sources/${sourceId}/items?sort=${sort}&state=review`)).toEqual({
          items: [
            {
              id: itemId,
              title: "No canonical media",
              state: "review",
              reason: null,
              mediaId: null,
              sizeBytes: 0,
            },
          ],
          total: 1,
          offset: 0,
        });
      }
      for (const url of [
        `/creators/${randomUUID()}`,
        `/creator-media/${randomUUID()}`,
        `/creators/sources/${randomUUID()}/items?sort=size-asc`,
      ]) {
        expect(
          (await app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie } }))
            .statusCode
        ).toBe(404);
      }
    });
  });
}
