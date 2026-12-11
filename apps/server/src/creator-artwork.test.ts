import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository, pickSourceArtwork } from "@mediarr/creator";
import { NamingEngine } from "@mediarr/naming";
import { SafeHttpClient } from "@mediarr/networking";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { creatorFolder, placeCreatorArtwork } from "./services/creatorArtwork.js";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fixture")]);

/** Master TODO 316 — channel artwork lands as poster/fanart in the creator folder. */
describe("pickSourceArtwork", () => {
  it("prefers named avatar/banner thumbnails, else shape, https only", () => {
    expect(
      pickSourceArtwork([
        { id: "banner_uncropped", url: "https://img/banner.jpg", width: 2560, height: 424 },
        { id: "avatar_uncropped", url: "https://img/avatar.jpg", width: 900, height: 900 },
        { id: "7", url: "http://img/insecure.jpg", width: 900, height: 900 },
      ])
    ).toEqual({ avatarUrl: "https://img/avatar.jpg", bannerUrl: "https://img/banner.jpg" });
    expect(
      pickSourceArtwork([
        { url: "https://img/square.png", width: 300, height: 300 },
        { url: "https://img/wide.png", width: 1500, height: 300 },
      ])
    ).toEqual({ avatarUrl: "https://img/square.png", bannerUrl: "https://img/wide.png" });
    expect(pickSourceArtwork([])).toEqual({ avatarUrl: null, bannerUrl: null });
  });
});

describe("creatorFolder", () => {
  it("is the per-creator folder, or null when the template depends on the item", () => {
    expect(creatorFolder(new NamingEngine(), "Maker", "/media/web")).toBe("/media/web/Maker");
    expect(
      creatorFolder(
        new NamingEngine({ templates: { creatorFolder: "{Creator}/{Date}" } }),
        "Maker",
        "/r"
      )
    ).toBeNull();
  });
});

describe("placeCreatorArtwork", () => {
  let ctx: TestDbContext;
  let server: http.Server;
  let base: string;
  let tmp: string;
  const client = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });

  beforeAll(async () => {
    ctx = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-creator-art-"));
    server = http.createServer((req, res) => {
      if (req.url === "/avatar") {
        res.writeHead(200, { "content-type": "image/jpeg" });
        res.end(JPEG);
      } else if (req.url === "/banner") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>not an image</html>");
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("places the poster, refuses a non-image banner and never overwrites", async () => {
    const creatorId = await new CreatorRepository(ctx.handle.db).findOrCreateCreator({
      provider: "vimeo",
      providerChannelId: "maker",
      name: "Maker",
    });
    const root = path.join(tmp, "web");
    mkdirSync(path.join(root, "Maker"), { recursive: true });
    const deps = {
      db: ctx.handle.db,
      extractor: {
        sourceArtwork: async () => ({ avatarUrl: `${base}/avatar`, bannerUrl: `${base}/banner` }),
      },
      http: client,
      creatorId,
      sourceUrl: "https://vimeo.com/maker",
      libraryRoot: root,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      authorizeWrite: testWriteAuthorizer(),
    };
    const first = await placeCreatorArtwork(deps);
    expect(first.placed).toEqual(["poster.jpg"]);
    expect(first.skipped.join(" ")).toMatch(/fanart: not a JPEG/);
    expect(readFileSync(path.join(root, "Maker", "poster.jpg")).equals(JPEG)).toBe(true);
    expect(existsSync(path.join(root, "Maker", "fanart.jpg"))).toBe(false);
    const creator = await ctx.handle.db
      .selectFrom("creators")
      .select("image_url")
      .where("identity_id", "=", creatorId)
      .executeTakeFirstOrThrow();
    expect(creator.image_url).toBe(`${base}/avatar`);

    // operator artwork is never replaced
    writeFileSync(path.join(root, "Maker", "poster.jpg"), "operator-choice");
    const again = await placeCreatorArtwork(deps);
    expect(again.placed).toEqual([]);
    expect(again.skipped.join(" ")).toMatch(/poster: already present/);
    expect(readFileSync(path.join(root, "Maker", "poster.jpg"), "utf8")).toBe("operator-choice");
  });
});
