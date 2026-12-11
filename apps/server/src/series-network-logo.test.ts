import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createCanvas } from "@napi-rs/canvas";
import { SafeHttpClient } from "@mediarr/networking";
import { SeriesRepository } from "@mediarr/domain";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { readSeriesNetworkLogo, isSeriesNetworkLogoPng } from "./services/seriesNetworkLogo.js";

it("bounds native PNG dimensions and refuses active, truncated or animated logo data", () => {
  const png = createCanvas(3, 2).toBuffer("image/png");
  expect(isSeriesNetworkLogoPng(png)).toBe(true);
  expect(isSeriesNetworkLogoPng(Buffer.from("<svg/>"))).toBe(false);
  expect(isSeriesNetworkLogoPng(png.subarray(0, png.length - 1))).toBe(false);
  const huge = Buffer.from(png);
  huge.writeUInt32BE(2048, 16);
  expect(isSeriesNetworkLogoPng(huge)).toBe(false);
  const animated = Buffer.from(png);
  animated.write("acTL", 37, "ascii");
  expect(isSeriesNetworkLogoPng(animated)).toBe(false);
});

it("projects an exact recorded network logo and re-proves current source and actor around the bounded cached proxy", async () => {
  const context = await createSqliteTestDb(),
    db = context.handle.db,
    directory = await mkdtemp(path.join(tmpdir(), "mediarr-network-logo-"));
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DATA_DIR: directory,
  });
  const runtime = createRuntime(db, { dataDir: directory, appConfig: config }),
    app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "disposable-network-logo-password" },
    });
    const headers = {
      cookie: `mediarr_session=${setup.cookies.find((row) => row.name === "mediarr_session")!.value}`,
    };
    const id = await new SeriesRepository(db).create({ title: "Disposable series" }),
      at = nowIso();
    await db
      .insertInto("external_aliases")
      .values({
        id: randomUUID(),
        identity_id: id,
        provider: "tmdb",
        namespace: "series",
        value: "42",
        confidence: 0.95,
        verified_at: at,
        created_at: at,
      })
      .execute();
    for (const [field, value] of Object.entries({
      network: "Native Network",
      networkLogo: { networkId: "17", name: "Native Network", path: "/network_17.png" },
    }))
      await db
        .insertInto("metadata_fields")
        .values({
          identity_id: id,
          field,
          value: JSON.stringify(value),
          source_provider: "tmdb",
          source_id: "42",
          fetched_at: at,
          confidence: 0.95,
          stale: 0,
          locked: 0,
          locked_at: null,
        })
        .execute();
    const proof = await readSeriesNetworkLogo(db, id);
    expect(proof).not.toBeNull();
    const png = createCanvas(3, 2).toBuffer("image/png"),
      response = (url: string) => ({
        statusCode: 200,
        headers: { "content-type": "image/png" },
        body: png,
        url,
        text: () => "",
        json: () => ({}),
      });
    const native = vi
      .spyOn(SafeHttpClient.prototype, "request")
      .mockImplementation(async (url) => response(String(url)));
    try {
      const detail = await app.inject({ url: `/api/v1/series/${id}`, headers });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().facts.networkLogoUrl).toBe(proof!.url);
      expect(native).not.toHaveBeenCalled();
      const image = await app.inject({ url: proof!.url, headers });
      expect(image.statusCode, image.body).toBe(200);
      expect(image.headers["content-type"]).toBe("image/png");
      expect(image.headers.vary).toContain("Cookie");
      expect(image.rawPayload).toEqual(png);
      expect(String(native.mock.calls[0]![0])).toBe(
        "https://image.tmdb.org/t/p/w185/network_17.png"
      );
      expect((await app.inject({ url: proof!.url, headers })).statusCode).toBe(200);
      expect(native).toHaveBeenCalledTimes(1);
      expect(
        (
          await app.inject({
            url: `/api/v1/artwork/network/${id}?url=https://private.invalid/icon.png`,
            headers,
          })
        ).statusCode
      ).toBe(400);
      await db
        .updateTable("metadata_fields")
        .set({ source_id: "43" })
        .where("identity_id", "=", id)
        .where("field", "=", "networkLogo")
        .execute();
      expect(await readSeriesNetworkLogo(db, id)).toBeNull();
      expect((await app.inject({ url: proof!.url, headers })).statusCode).toBe(404);
      expect(native).toHaveBeenCalledTimes(1);
      await db
        .updateTable("metadata_fields")
        .set({
          source_id: "42",
          value: JSON.stringify({
            networkId: "17",
            name: "Native Network",
            path: "/next_network.png",
          }),
        })
        .where("identity_id", "=", id)
        .where("field", "=", "networkLogo")
        .execute();
      const current = (await readSeriesNetworkLogo(db, id))!;
      native.mockImplementationOnce(async (url) => {
        await db
          .updateTable("users")
          .set({ disabled_at: nowIso() })
          .where("id", "=", setup.json().user.id)
          .execute();
        return response(String(url));
      });
      expect((await app.inject({ url: current.url, headers })).statusCode).toBe(403);
      expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    } finally {
      native.mockRestore();
    }
  } finally {
    await app.close();
    await context.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
