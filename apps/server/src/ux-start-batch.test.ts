import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { pushActionsFor, pushImagePath } from "./services/webPush.js";
import { releaseQualityLabel } from "./routes/resourceNotices.js";
import { inspectManualFile } from "./routes/manualReleaseFile.js";

/** UX start batch: SN004 layout per account (and the routes added next to it). */
describe("UX start batch routes", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;

  const setDenyAll = async (on: boolean) => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: new Date().toISOString() })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: on ? "1" : "0" }))
      .execute();
  };

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ux-start-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
    app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  });

  afterAll(async () => {
    await app.close();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("SN004 Start layout per account", () => {
    it("reads nothing before a save, saves per account and reads it back", async () => {
      await setDenyAll(false);
      const empty = await app.inject({ url: "/api/v1/account/home-layout", headers: { cookie } });
      expect(empty.statusCode, empty.body).toBe(200);
      expect(empty.json()).toEqual({ layout: null, updatedAt: null });
      const saved = await app.inject({
        method: "PUT",
        url: "/api/v1/account/home-layout",
        headers: { cookie },
        payload: { order: ["activity", "ledger", "activity"], hidden: ["digest"] },
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().layout).toEqual({ order: ["activity", "ledger"], hidden: ["digest"] });
      const read = await app.inject({ url: "/api/v1/account/home-layout", headers: { cookie } });
      expect(read.json().layout).toEqual({ order: ["activity", "ledger"], hidden: ["digest"] });
      // the session read carries it, so Start needs no extra request
      const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
      expect(session.json().preferences).toEqual({ homeLayout: { order: ["activity", "ledger"], hidden: ["digest"] }, mediaTypes: null, display: null, shell: null, newAccount: true, quiet: { rules: 0, windows: [] } });
    });

    it("rejects a malformed layout", async () => {
      const bad = await app.inject({
        method: "PUT",
        url: "/api/v1/account/home-layout",
        headers: { cookie },
        payload: { order: ["<script>"], hidden: [] },
      });
      expect(bad.statusCode).toBe(400);
    });

    it("stays guarded under Observe (no deny-all exemption) and keeps the stored layout", async () => {
      await setDenyAll(true);
      const refused = await app.inject({
        method: "PUT",
        url: "/api/v1/account/home-layout",
        headers: { cookie },
        payload: { order: ["ledger"], hidden: [] },
      });
      expect(refused.statusCode).toBe(503);
      expect(refused.json().code).toBe("EFFECT_DENIED");
      const read = await app.inject({ url: "/api/v1/account/home-layout", headers: { cookie } });
      expect(read.json().layout.order).toEqual(["activity", "ledger"]);
      await setDenyAll(false);
    });

    it("requires a session", async () => {
      expect((await app.inject({ url: "/api/v1/account/home-layout" })).statusCode).toBe(401);
    });
  });

  describe("ST103 display preferences per account", () => {
    const put = (payload: unknown, jar = cookie) =>
      app.inject({ method: "PUT", url: "/api/v1/account/display-preferences", headers: jar ? { cookie: jar } : {}, payload: payload as object });
    it("merges language and density, and the session read carries them", async () => {
      await setDenyAll(false);
      expect((await put({ locale: "nl" })).json()).toEqual({ display: { locale: "nl" } });
      expect((await put({ density: "compact" })).json()).toEqual({ display: { locale: "nl", density: "compact" } });
      const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
      expect(session.json().preferences.display).toEqual({ locale: "nl", density: "compact" });
    });
    it("rejects unknown values and keys, requires a session and stays guarded under Observe", async () => {
      expect((await put({ locale: "fr" })).statusCode).toBe(400);
      expect((await put({ theme: "dark" })).statusCode).toBe(400);
      expect((await put({ locale: "en" }, "")).statusCode).toBe(401);
      await setDenyAll(true);
      const refused = await put({ locale: "en" });
      expect(refused.statusCode).toBe(503);
      await setDenyAll(false);
      const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
      expect(session.json().preferences.display.locale).toBe("nl");
    });
  });

  describe("SN030 dropped .torrent/.nzb file", () => {
    const torrent = () => {
      const bstr = (s: string) => `${s.length}:${s}`;
      const info = Buffer.concat([Buffer.from(`d${bstr("length")}i16384e${bstr("name")}${bstr("Dune.2021.2160p.WEB-DL")}${bstr("piece length")}i16384e${bstr("pieces")}20:`), Buffer.alloc(20), Buffer.from("e")]);
      return Buffer.concat([Buffer.from(`d${bstr("announce")}${bstr("http://tracker.invalid/announce")}${bstr("info")}`), info, Buffer.from("e")]);
    };
    it("recognises a torrent (title + infohash) and an NZB; anything else is refused", () => {
      const t = inspectManualFile("dune.torrent", torrent());
      expect(t).toMatchObject({ kind: "torrent", title: "Dune.2021.2160p.WEB-DL" });
      expect(t?.infohash).toMatch(/^[0-9a-f]{40}$/);
      const nzb = Buffer.from('<?xml version="1.0"?><nzb xmlns="x"><head><meta type="title">Arrival.2016.1080p</meta></head></nzb>');
      expect(inspectManualFile("x.nzb", nzb)).toMatchObject({ kind: "nzb", title: "Arrival.2016.1080p" });
      expect(inspectManualFile("x.torrent", Buffer.from("not bencode"))).toBeNull();
      expect(inspectManualFile("x.exe", torrent())).toBeNull();
      expect(inspectManualFile("x.nzb", Buffer.from("<html></html>"))).toBeNull();
    });
    it("is refused under Observe (no exemption) and validates the file before any client is touched", async () => {
      const payload = { fileName: "dune.torrent", contentBase64: torrent().toString("base64") };
      await setDenyAll(true);
      const refused = await app.inject({ method: "POST", url: "/api/v1/download-clients/nope/add-file", headers: { cookie }, payload });
      expect(refused.statusCode).toBe(503);
      expect(refused.json().code).toBe("EFFECT_DENIED");
      await setDenyAll(false);
      const invalid = await app.inject({ method: "POST", url: "/api/v1/download-clients/nope/add-file", headers: { cookie }, payload: { fileName: "x.torrent", contentBase64: Buffer.from("junk").toString("base64") } });
      expect(invalid.statusCode).toBe(400);
      const missing = await app.inject({ method: "POST", url: "/api/v1/download-clients/nope/add-file", headers: { cookie }, payload });
      expect(missing.statusCode).toBe(404);
    });
  });

  describe("FE124 privacy overview", () => {
    it("lists configured services by name and kind only, never hosts or keys", async () => {
      await dbCtx.handle.db
        .insertInto("notification_targets")
        .values({
          id: "11111111-2222-4333-8444-555555555555",
          kind: "discord",
          name: "Family channel",
          settings: JSON.stringify({ webhookUrl: "https://discord.example/api/webhooks/SECRET-TOKEN" }),
          events: "[\"*\"]",
          enabled: 1,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as never)
        .execute();
      const response = await app.inject({ url: "/api/v1/privacy/data-flows", headers: { cookie } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain("SECRET-TOKEN");
      expect(response.body).not.toContain("discord.example");
      const flows = response.json<{ flows: { category: string; name: string; kind: string; active: boolean }[] }>().flows;
      expect(flows).toContainEqual({ category: "notification", name: "Family channel", kind: "discord", active: true });
      expect(flows.some((flow) => flow.category === "metadata")).toBe(true);
      expect((await app.inject({ url: "/api/v1/privacy/data-flows" })).statusCode).toBe(401);
    });
  });

  describe("SN086 / VI085 push buttons, poster and notices", () => {
    const ref = "movie:11111111-2222-4333-8444-555555555555";
    it("a failed acquisition offers Open and a confirm-in-app search; other events only Open", () => {
      expect(pushActionsFor("ACQUISITION_FAILED", ref, "/movie/x")).toEqual([
        { id: "open", url: "/movie/x" },
        { id: "search", url: `/?pushAction=search&ref=${encodeURIComponent(ref)}` },
      ]);
      expect(pushActionsFor("IMPORT_COMPLETED", ref, "/movie/x")).toEqual([{ id: "open", url: "/movie/x" }]);
      // a ref the search route cannot take (or a private one) never gets a search button
      expect(pushActionsFor("ACQUISITION_FAILED", "adult-scene:abc", "/activity")).toHaveLength(1);
      expect(pushActionsFor("ACQUISITION_FAILED", null, "/activity")).toHaveLength(1);
    });
    it("a push image is only Mediarr's own poster route", () => {
      expect(pushImagePath("/api/v1/artwork/poster/11111111-2222-4333-8444-555555555555")).toBeDefined();
      expect(pushImagePath("https://image.tmdb.org/t/p/w500/x.jpg")).toBeUndefined();
      expect(pushImagePath(null)).toBeUndefined();
    });
    it("names the release quality from the release title", () => {
      expect(releaseQualityLabel("Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.H.265-GROUP")).toBe("2160p WEB-DL");
      expect(releaseQualityLabel("Some Title")).toBeNull();
    });
    it("answers only for refs it can name and drops private refs", async () => {
      const response = await app.inject({
        url: `/api/v1/resource-notices?refs=${encodeURIComponent(`${ref},adult-scene:11111111-2222-4333-8444-555555555555,bogus`)}`,
        headers: { cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ items: [] });
      expect((await app.inject({ url: `/api/v1/resource-notices?refs=${ref}` })).statusCode).toBe(401);
    });
  });
});
