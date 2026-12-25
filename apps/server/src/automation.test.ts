import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { REDOWNLOAD_FAILED_SETTING, replaceStalledDownload, STALL_AUTO_REPLACE_SETTING } from "./services/stalledDownloadReplace.js";
import { applyNewItemRules, ruleMatches } from "./services/newItemRules.js";
import { createTag } from "./services/compat.js";

describe.each(await testDialects())("automation (FE069 stalled replace, FE009 new-item rules) [$name]", ({ create }) => {
  let context: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let directory: string;
  let cookie: string;
  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-automation-"));
    context = await create();
    runtime = createRuntime(context.handle.db, { pollMs: 10_000, dataDir: directory });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-dist") });
    const response = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    expect(response.statusCode, response.body).toBe(200);
    cookie = `mediarr_session=${response.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
  });
  afterEach(async () => {
    await app?.close(); await runtime?.stop(); await context?.cleanup();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  const grab = (id: string, status: string, failure: string | null) =>
    context.handle.db.insertInto("grabs").values({ id, release_title: `Release ${id}`, resource_ref: "movie:m1", indexer_id: "idx",
      download_client_id: null, external_client_job_id: null, status: status as never, grabbed_at: new Date().toISOString(), completed_at: null,
      import_plan_id: null, correlation_id: `c-${id}`, stall_strikes: 3, last_progress: 0.1, last_progress_at: null, failure_reason: failure,
      output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();

  describe("FE069", () => {
    const deps = () => ({
      recovery: runtime.recovery,
      pause: vi.fn(async () => "paused" as const),
      enqueueSearch: vi.fn(async () => "job-1"),
      log: vi.fn(async () => undefined),
    });

    it("is off by default and does nothing", async () => {
      await grab("g1", "failed", "stalled");
      const d = deps();
      expect(await replaceStalledDownload(context.handle.db, "g1", d)).toEqual({ status: "skipped", reason: "disabled" });
      expect(d.pause).not.toHaveBeenCalled();
      expect(d.enqueueSearch).not.toHaveBeenCalled();
      expect((await app.inject({ method: "GET", url: "/api/v1/automation/settings", headers: { cookie } })).json()).toMatchObject({ stalledAutoReplace: false });
    });

    it("the setting is refused under Observe and saved otherwise", async () => {
      await runtime.mode.setObserve(true);
      const put = () => app.inject({ method: "PUT", url: "/api/v1/automation/settings", headers: { cookie }, payload: { stalledAutoReplace: true } });
      expect((await put()).statusCode).toBe(503);
      await runtime.mode.setObserve(false);
      expect((await put()).statusCode).toBe(200);
      const row = await context.handle.db.selectFrom("app_settings").select("value").where("key", "=", STALL_AUTO_REPLACE_SETTING).executeTakeFirstOrThrow();
      expect(row.value).toBe("1");
    });

    it("when on: pauses, strikes the exact release, counts a re-Hunt and queues one search", async () => {
      await context.handle.db.insertInto("app_settings").values({ key: STALL_AUTO_REPLACE_SETTING, value: "1", updated_at: new Date().toISOString() }).execute();
      await grab("g2", "failed", "stalled");
      await grab("g3", "failed", "client_reported_failure");
      const d = deps();
      // a client-reported failure follows its own "Redownload failed" setting, which is off here
      expect(await replaceStalledDownload(context.handle.db, "g3", d)).toEqual({ status: "skipped", reason: "disabled" });
      const result = await replaceStalledDownload(context.handle.db, "g2", d);
      expect(result).toEqual({ status: "replaced", pause: "paused", attempts: 1, jobId: "job-1" });
      expect(d.enqueueSearch).toHaveBeenCalledWith(
        { resourceRef: "movie:m1", representationSlot: null, grabId: "g2" },
        expect.objectContaining({ isTransaction: true })
      );
      expect(d.log).toHaveBeenCalledTimes(1);
      expect((await runtime.recovery.list(10)).some((s) => s.releaseTitle === "Release g2")).toBe(true);
      expect(await runtime.recovery.rehuntState("movie:m1")).toMatchObject({ attempts: 1, nextAttemptAt: null });
    });

    it("redownloads a client-reported failure only for the library that has it on", async () => {
      const db = context.handle.db;
      const put = await app.inject({ method: "PUT", url: "/api/v1/automation/settings", headers: { cookie },
        payload: { redownloadFailed: { movie: true, series: false } } });
      expect(put.statusCode, put.body).toBe(200);
      expect(put.json()).toEqual({ stalledAutoReplace: false, redownloadFailed: { movie: true, series: false } });
      expect((await db.selectFrom("app_settings").select("value").where("key", "=", REDOWNLOAD_FAILED_SETTING)
        .executeTakeFirstOrThrow()).value).toBe(JSON.stringify({ movie: true, series: false }));
      await grab("g5", "failed", "client_reported_failure: par repair failed");
      await grab("g6", "failed", "stalled");
      await grab("g7", "failed", "client_job_missing");
      const d = deps();
      expect(await replaceStalledDownload(db, "g5", d)).toEqual({ status: "replaced", pause: "unavailable", attempts: 1, jobId: "job-1" });
      expect(await runtime.recovery.dueRehunts(new Date(Date.now() + 3_600_000))).toEqual([]);
      expect(d.pause).not.toHaveBeenCalled();
      expect(d.log).toHaveBeenCalledWith(expect.objectContaining({ trigger: "client_reported_failure" }), "movie:m1");
      // stalled replacement stays its own (off) setting; a missing client job is never retried
      expect(await replaceStalledDownload(db, "g6", d)).toEqual({ status: "skipped", reason: "disabled" });
      expect(await replaceStalledDownload(db, "g7", d)).toEqual({ status: "skipped", reason: "not_stalled" });
      await db.updateTable("grabs").set({ resource_ref: "episode:e1" }).where("id", "=", "g5").execute();
      expect(await replaceStalledDownload(db, "g5", d)).toEqual({ status: "skipped", reason: "disabled" });
      const settings = (await app.inject({ method: "GET", url: "/api/v1/automation/settings", headers: { cookie } })).json();
      expect(settings.redownloadFailed).toEqual({ movie: true, series: false, donors: [] });
      expect((await app.inject({ method: "PUT", url: "/api/v1/automation/settings", headers: { cookie }, payload: {} })).statusCode).toBe(400);
    });

    it("retains the episode fallback if search admission fails, then consumes it with the immediate job", async () => {
      const db = context.handle.db;
      await db.insertInto("app_settings").values({
        key: REDOWNLOAD_FAILED_SETTING, value: JSON.stringify({ series: true }), updated_at: new Date().toISOString(),
      }).execute();
      await grab("g8", "failed", "client_reported_failure");
      await db.updateTable("grabs").set({ resource_ref: "episode:e1", representation_slot_key: "hd" }).where("id", "=", "g8").execute();
      const d = deps();
      d.enqueueSearch.mockRejectedValueOnce(new Error("admission denied"));
      await expect(replaceStalledDownload(db, "g8", d)).rejects.toThrow("admission denied");
      const later = new Date(Date.now() + 3_600_000);
      expect(await runtime.recovery.dueRehunts(later)).toMatchObject([
        { resourceRef: "episode:e1", representation: "hd", attempts: 1 },
      ]);
      expect(await replaceStalledDownload(db, "g8", d)).toMatchObject({ status: "replaced", jobId: "job-1" });
      expect(await runtime.recovery.dueRehunts(later)).toEqual([]);
    });

    it("does not consume a newer import failure or enqueue an obsolete replacement", async () => {
      const db = context.handle.db;
      await db.insertInto("app_settings").values({ key: STALL_AUTO_REPLACE_SETTING, value: "1", updated_at: new Date().toISOString() }).execute();
      await grab("g9", "failed", "stalled");
      const d = deps();
      const schedule = runtime.recovery.scheduleRehunt.bind(runtime.recovery);
      vi.spyOn(runtime.recovery, "scheduleRehunt").mockImplementationOnce(async (input) => {
        const earlier = await schedule(input);
        await schedule({ ...input, reason: "import failed", category: "import-failed" });
        return earlier;
      });
      expect(await replaceStalledDownload(db, "g9", d)).toEqual({ status: "skipped", reason: "superseded" });
      expect(d.enqueueSearch).not.toHaveBeenCalled();
      expect(await runtime.recovery.dueRehunts(new Date(Date.now() + 3_600_000))).toMatchObject([
        { resourceRef: "movie:m1", attempts: 2, category: "import-failed" },
      ]);
    });

    it("stops replacing once the item's re-Hunt limit is exhausted", async () => {
      await context.handle.db.insertInto("app_settings").values({ key: STALL_AUTO_REPLACE_SETTING, value: "1", updated_at: new Date().toISOString() }).execute();
      for (let i = 0; i < 10; i++) await runtime.recovery.scheduleRehunt({ resourceRef: "movie:m1", reason: "x", category: "stalled" });
      await grab("g4", "failed", "stalled");
      const d = deps();
      const result = await replaceStalledDownload(context.handle.db, "g4", d);
      expect(result).toMatchObject({ status: "exhausted", jobId: null });
      expect(d.enqueueSearch).not.toHaveBeenCalled();
    });
  });

  describe("FE009", () => {
    const definition = (tagId: number) => ({
      domain: "movie", match: "all",
      conditions: [{ field: "genre", op: "is", value: "Animation" }, { field: "year", op: "gte", value: 2000 }],
      action: { type: "add-tag", tagId },
    });
    const addMovie = async (title: string, year: number, genres: string[]) => {
      const added = await app.inject({ method: "POST", url: "/api/v1/movies", headers: { cookie }, payload: { title, year, monitored: true } });
      expect(added.statusCode, added.body).toBe(201);
      const id = added.json().id as string;
      await context.handle.db.insertInto("metadata_fields").values({ identity_id: id, field: "genres", value: JSON.stringify(genres),
        source_provider: "tmdb", source_id: null, fetched_at: new Date().toISOString(), confidence: 1, locked: 0, locked_at: null, stale: 0 }).execute();
      return `movie:${id}`;
    };

    it("evaluates conditions on known facts only", () => {
      const rule = definition(1) as never;
      const base = { resourceRef: "movie:x", domain: "movie" as const, title: "Up", addedAt: new Date().toISOString() };
      expect(ruleMatches(rule, { ...base, year: 2009, genres: ["animation"] })).toBe(true);
      expect(ruleMatches(rule, { ...base, year: null, genres: ["Animation"] })).toBe(false);
      expect(ruleMatches(rule, { ...base, year: 2009, genres: [] })).toBe(false);
      expect(ruleMatches(rule, { ...base, domain: "series", year: 2009, genres: ["Animation"] })).toBe(false);
    });

    it("has no rules by default, refuses writes under Observe and validates the rule", async () => {
      expect((await app.inject({ method: "GET", url: "/api/v1/automation/new-item-rules", headers: { cookie } })).json().rules).toEqual([]);
      const tag = await createTag(context.handle.db, "Kids");
      await runtime.mode.setObserve(true);
      const post = (body: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/v1/automation/new-item-rules", headers: { cookie }, payload: body });
      expect((await post({ name: "Kids", enabled: true, definition: definition(tag.id) })).statusCode).toBe(503);
      await runtime.mode.setObserve(false);
      expect((await post({ name: "Bad", enabled: true, definition: { ...definition(tag.id), action: { type: "set-profile", tagId: tag.id } } })).statusCode).toBe(400);
      expect((await post({ name: "Missing tag", enabled: true, definition: definition(99999) })).statusCode).toBe(409);
      expect((await post({ name: "Kids", enabled: true, definition: definition(tag.id) })).statusCode).toBe(201);
      expect(await context.handle.db.selectFrom("new_item_rules").selectAll().execute()).toHaveLength(1);
    });

    it("previews recent matches read-only, then tags a new item exactly once", async () => {
      await runtime.mode.setObserve(false);
      const tag = await createTag(context.handle.db, "Kids");
      const old = await addMovie("Old Cartoon", 2005, ["Animation"]);
      const preview = await app.inject({ method: "GET", url: `/api/v1/automation/new-item-rules/preview?rule=${encodeURIComponent(JSON.stringify(definition(tag.id)))}`, headers: { cookie } });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json()).toMatchObject({ matched: 1, matches: [{ resourceRef: old, title: "Old Cartoon" }] });
      expect(await context.handle.db.selectFrom("resource_tags").selectAll().execute()).toHaveLength(0);

      const created = await app.inject({ method: "POST", url: "/api/v1/automation/new-item-rules", headers: { cookie }, payload: { name: "Kids", enabled: true, definition: definition(tag.id) } });
      expect(created.statusCode).toBe(201);
      // an item that existed before the rule is never touched
      expect(await applyNewItemRules(context.handle.db, old)).toEqual({ evaluated: 0, applied: 0 });

      await new Promise((resolve) => setTimeout(resolve, 5));
      const fresh = await addMovie("New Cartoon", 2021, ["Animation", "Family"]);
      const drama = await addMovie("New Drama", 2021, ["Drama"]);
      expect(await applyNewItemRules(context.handle.db, fresh)).toEqual({ evaluated: 1, applied: 1 });
      expect(await applyNewItemRules(context.handle.db, drama)).toEqual({ evaluated: 1, applied: 0 });
      const tags = await context.handle.db.selectFrom("resource_tags").selectAll().execute();
      expect(tags.map((row) => row.resource_ref)).toEqual([fresh]);

      // the operator removes the tag; the rule never puts it back
      await context.handle.db.deleteFrom("resource_tags").execute();
      expect(await applyNewItemRules(context.handle.db, fresh)).toEqual({ evaluated: 0, applied: 0 });
      expect(await context.handle.db.selectFrom("resource_tags").selectAll().execute()).toHaveLength(0);

      const listed = (await app.inject({ method: "GET", url: "/api/v1/automation/new-item-rules", headers: { cookie } })).json();
      expect(listed.applications).toEqual([expect.objectContaining({ resourceRef: fresh, outcome: "applied", detail: "Kids" })]);
    });
  });
});
