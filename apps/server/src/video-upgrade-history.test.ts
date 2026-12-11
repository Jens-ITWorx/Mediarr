import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import * as historyService from "./services/videoUpgradeHistory.js";
import { readVideoUpgradeHistory, readRecentVideoUpgrades, assertVideoUpgradeEntriesVisible, readVideoReplacementHistory } from "./services/videoUpgradeHistory.js";
import { VideoUpgradeHistoryCursor } from "./services/videoUpgradeHistoryCursor.js";

const secret = { reveal: () => "synthetic-video-history-cursor-key-not-a-real-secret" }, codec = new VideoUpgradeHistoryCursor(secret), scope = { key: "scope-one", adult: false };
const facts = (quality: string | null) => ({ quality, qualitySource: quality === null ? "unknown" : "recorded-import", formatScore: null, formatScoreSource: "unknown" });
async function recorded(db: Db, input: { kind?: "movie" | "series"; parent?: string; item?: string; outcome?: "upgraded" | "replacement_unconfirmed" | "old_retained"; at?: string; sequence?: number; title?: string; private?: boolean } = {}) {
  const kind = input.kind ?? "movie", movie = new MovieRepository(db), series = new SeriesRepository(db);
  const parent = input.parent ?? (kind === "movie" ? await movie.create({ title: input.title ?? "Recorded Movie" }) : await series.create({ title: input.title ?? "Recorded Series" }));
  if (kind === "series") await series.addSeason(parent, 1);
  const item = input.item ?? (kind === "movie" ? parent : await series.addEpisode(parent, { seasonNumber: 1, episodeNumber: 1, title: "Exact recorded episode" }));
  const edition = kind === "movie" ? (await movie.get(parent))!.editions[0]!.id : null, id = randomUUID(), grabId = randomUUID(), correlation = randomUUID(), at = input.at ?? new Date(Date.now() - 60000).toISOString(), outcome = input.outcome ?? "upgraded", sequence = input.sequence ?? 1;
  await db.insertInto("video_upgrade_admissions").values({ grab_id: grabId, record_kind: "admission", sequence_value: null, resource_ref: `${kind === "movie" ? "movie" : "episode"}:${item}`, correlation_id: correlation, slot_key: "default", captured_at: at, witness: null }).execute();
  await db.insertInto("video_upgrade_history").values({ id, grab_id: grabId, plan_id: randomUUID(), target_key: id.replaceAll("-", "").repeat(2), entry_kind: "replacement", kind, parent_id: parent, item_id: item, edition_id: edition, representation_id: null, slot_key: "default", prepared_at: at, completed_at: at, commit_sequence: sequence, state: "completed", verdict: outcome, reason: outcome === "upgraded" ? "quality_upgrade" : outcome === "old_retained" ? "old_retained" : "admission_unknown", private_scope: input.private ? "adult" : null, preimage: JSON.stringify({ version: 1, old: [] }), observations: "{}", completion: JSON.stringify({ outcome, reason: outcome === "upgraded" ? "quality_upgrade" : outcome === "old_retained" ? "old_retained" : "admission_unknown", verification: "journal-recorded", policyDigest: outcome === "upgraded" ? "a".repeat(64) : null, newAssetId: null, before: facts("WEBDL-720p"), after: facts("Bluray-1080p") }) }).execute();
  const current = await db.selectFrom("video_upgrade_admissions").select("sequence_value").where("record_kind", "=", "sequence").executeTakeFirstOrThrow();
  await db.updateTable("video_upgrade_admissions").set({ sequence_value: String(Math.max(Number(current.sequence_value), sequence)) }).where("record_kind", "=", "sequence").execute();
  return { id, parent, item, correlation, grabId, at };
}

describe.each(await testDialects())("FS068/072 recorded history API [$name]", ({ create }) => {
  it("projects immutable old/new bindings and never fills legacy, mismatched or private evidence from today's files", async () => {
    const context = await create(); try {
      const db = context.handle.db, record = await recorded(db), oldId = randomUUID(), newId = randomUUID();
      expect((await readVideoUpgradeHistory(db, { kind: "movie", id: record.parent }, scope, codec)).entries[0]!.replacement).toEqual({ status: "unknown" });
      const binding = { status: "recorded", oldFiles: [{ assetId: oldId, fileName: "Old.Title.720p.mkv", quality: "WEBDL-720p", disposition: "recycled" }],
        newFile: { assetId: newId, fileName: "New.Title.1080p.mkv", quality: "Bluray-1080p" } };
      const row = await db.selectFrom("video_upgrade_history").select("completion").where("id", "=", record.id).executeTakeFirstOrThrow();
      const completion = { ...JSON.parse(row.completion!), version: 1, newAssetId: newId, replacement: binding };
      await db.updateTable("video_upgrade_history").set({ preimage: JSON.stringify({ version: 1, oldSetComplete: true,
        targetFileName: binding.newFile.fileName, old: [{ id: oldId, fileName: binding.oldFiles[0]!.fileName, quality: "WEBDL-720p" }] }),
        completion: JSON.stringify(completion) }).where("id", "=", record.id).execute();
      // Neither file exists in the mutable current inventory: capture-time facts remain sufficient.
      expect((await readVideoUpgradeHistory(db, { kind: "movie", id: record.parent }, scope, codec)).entries[0]!.replacement).toEqual(binding);
      expect((await readVideoReplacementHistory(db, [record.grabId], false)).get(record.grabId)).toEqual({ status: "recorded", entries: [{ historyId: record.id, binding }] });
      await db.updateTable("video_upgrade_history").set({ completion: JSON.stringify({ ...completion, newAssetId: randomUUID() }) }).where("id", "=", record.id).execute();
      expect((await readVideoReplacementHistory(db, [record.grabId], false)).get(record.grabId)).toEqual({ status: "unknown" });
      await db.updateTable("video_upgrade_history").set({ completion: JSON.stringify(completion), private_scope: "adult" }).where("id", "=", record.id).execute();
      expect((await readVideoReplacementHistory(db, [record.grabId], false)).get(record.grabId)).toEqual({ status: "unknown" });
      expect((await readVideoReplacementHistory(db, [record.grabId], true)).get(record.grabId)?.status).toBe("recorded");
    } finally { await context.cleanup(); }
  });
  it("paginates recorded detail and recent parents without a fabricated global count", async () => {
    const context = await create(); try {
      const db = context.handle.db, now = new Date(), title = await recorded(db), old = await recorded(db, { parent: title.parent, sequence: 2, at: new Date(now.getTime() - 120000).toISOString() });
      const first = await readVideoUpgradeHistory(db, { kind: "movie", id: title.parent, limit: 1 }, scope, codec, undefined, now);
      expect(first.entries.map(entry => entry.id)).toEqual([title.id]); expect(first.complete).toBe(false);
      const second = await readVideoUpgradeHistory(db, { kind: "movie", id: title.parent, limit: 1, cursor: first.nextCursor! }, scope, codec, undefined, now);
      expect(second.entries.map(entry => entry.id)).toEqual([old.id]); expect(second.complete).toBe(true);
      const recent = await readRecentVideoUpgrades(db, { kind: "movie", days: 7 }, scope, codec, undefined, now);
      expect(recent.items).toHaveLength(1); expect(recent.items[0]!.latestUpgrade.id).toBe(title.id); expect(recent).not.toHaveProperty("total"); expect(recent).not.toHaveProperty("filteredTotal");
      expect(Date.parse(recent.window.asOf) - Date.parse(recent.window.since)).toBe(7 * 86400000);
    } finally { await context.cleanup(); }
  });
  it("late finalization cannot change a pinned parent window or duplicate its cards", async () => {
    const context = await create(); try {
      const db = context.handle.db, now = new Date(), firstTitle = await recorded(db, { title: "Newest", sequence: 1, at: new Date(now.getTime() - 60000).toISOString() }), secondTitle = await recorded(db, { title: "Older", sequence: 2, at: new Date(now.getTime() - 120000).toISOString() });
      const first = await readRecentVideoUpgrades(db, { kind: "movie", limit: 1 }, scope, codec, undefined, now);
      expect(first.items[0]!.card.id).toBe(firstTitle.parent);
      await recorded(db, { parent: secondTitle.parent, sequence: 3, at: new Date(now.getTime() - 30000).toISOString() });
      const second = await readRecentVideoUpgrades(db, { kind: "movie", limit: 1, cursor: first.nextCursor! }, scope, codec, undefined, now);
      expect(second.items.map(item => item.card.id)).toEqual([secondTitle.parent]); expect(second.items[0]!.latestUpgrade.id).toBe(secondTitle.id); expect(second.window).toEqual(first.window);
      const fresh = await readRecentVideoUpgrades(db, { kind: "movie", limit: 1 }, scope, codec, undefined, now); expect(fresh.items[0]!.card.id).toBe(secondTitle.parent);
    } finally { await context.cleanup(); }
  });
  it("binds cursor to actor/role/Adult, query/days, surface and exact title", async () => {
    const context = await create(); try {
      const db = context.handle.db, one = await recorded(db); await recorded(db, { parent: one.parent, sequence: 2 }); await recorded(db, { sequence: 3 });
      const recent = await readRecentVideoUpgrades(db, { kind: "movie", limit: 1 }, scope, codec);
      for (const changed of [{ kind: "movie" as const, q: "Changed", limit: 1 }, { kind: "movie" as const, days: 30, limit: 1 }]) await expect(readRecentVideoUpgrades(db, { ...changed, cursor: recent.nextCursor! }, scope, codec)).rejects.toMatchObject({ statusCode: 400 });
      await expect(readRecentVideoUpgrades(db, { kind: "movie", limit: 1, cursor: recent.nextCursor! }, { key: "other-session-role-or-adult", adult: true }, codec)).rejects.toMatchObject({ statusCode: 400 });
      await expect(readVideoUpgradeHistory(db, { kind: "movie", id: one.parent, limit: 1, cursor: recent.nextCursor! }, scope, codec)).rejects.toMatchObject({ statusCode: 400 });
    } finally { await context.cleanup(); }
  });
  it("unknown/retained histories are visible facts but are never recent upgrades", async () => {
    const context = await create(); try { const db = context.handle.db, unknown = await recorded(db, { outcome: "replacement_unconfirmed" }); await recorded(db, { parent: unknown.parent, outcome: "old_retained", sequence: 2 }); const detail = await readVideoUpgradeHistory(db, { kind: "movie", id: unknown.parent }, scope, codec); expect(new Set(detail.entries.map(entry => entry.outcome))).toEqual(new Set(["replacement_unconfirmed", "old_retained"])); expect((await readRecentVideoUpgrades(db, { kind: "movie" }, scope, codec)).items).toEqual([]); } finally { await context.cleanup(); }
  });
  it("series parent ownership is exact; a moved episode cannot leak into its former title", async () => {
    const context = await create(); try {
      const db = context.handle.db, first = await recorded(db, { kind: "series" }), second = await new SeriesRepository(db).create({ title: "Other series" });
      expect((await readRecentVideoUpgrades(db, { kind: "series" }, scope, codec)).items[0]!.latestUpgrade.episode?.id).toBe(first.item);
      await db.updateTable("episodes").set({ series_identity_id: second }).where("identity_id", "=", first.item).execute();
      expect((await readVideoUpgradeHistory(db, { kind: "series", id: first.parent }, scope, codec)).entries).toEqual([]);
    } finally { await context.cleanup(); }
  });
  it("private capture/correlation filters precede paging and revocation is checked before exposure", async () => {
    const context = await create(); try {
      const db = context.handle.db, hidden = await recorded(db, { private: true }), visible = await recorded(db, { sequence: 2 });
      expect((await readRecentVideoUpgrades(db, { kind: "movie" }, scope, codec)).items.map(item => item.card.id)).toEqual([visible.parent]);
      expect((await readRecentVideoUpgrades(db, { kind: "movie" }, { ...scope, adult: true }, codec)).items).toHaveLength(2);
      await db.insertInto("privacy_correlations").values({ correlation_id: visible.correlation, scope: "adult", created_at: nowIso() }).execute();
      await expect(assertVideoUpgradeEntriesVisible(db, [visible.id], scope)).rejects.toMatchObject({ statusCode: 403 });
      expect((await readRecentVideoUpgrades(db, { kind: "movie" }, scope, codec)).items).toEqual([]); expect(hidden.parent).not.toBe(visible.parent);
    } finally { await context.cleanup(); }
  });
  it("encrypted authenticated cursor does not reveal the bookkeeping value and rotates existing keys", () => {
    const value = { privateBookkeeping: 12345 }, encoded = codec.seal(value); expect(encoded).not.toContain("12345"); expect(() => JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))).toThrow(); expect(new VideoUpgradeHistoryCursor({ reveal: () => "replacement synthetic key" }, secret).open(encoded)).toEqual(value);
    const tampered = Buffer.from(encoded, "base64url"); tampered[28] = tampered[28]! ^ 1; expect(() => codec.open(tampered.toString("base64url"))).toThrow();
  });
  it("aborted reads do no query/projection work", async () => {
    const context = await create(); try { const controller = new AbortController(); controller.abort(new Error("Closed timeline")); await expect(readRecentVideoUpgrades(context.handle.db, { kind: "movie" }, scope, codec, controller.signal)).rejects.toThrow("Closed timeline"); } finally { await context.cleanup(); }
  });
  it("signed viewer read under Observe performs no provider/job/filesystem mutations", async () => {
    const context = await create(), directory = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-video-history-read-"));
    const runtime = createRuntime(context.handle.db, { dataDir: directory, pollMs: 10000 });
    const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "absent-web") });
    try {
      const title = await recorded(context.handle.db), setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } }), cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
      await context.handle.db.updateTable("users").set({ role: "user" }).execute();
      await context.handle.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() }).onConflict(conflict => conflict.column("key").doUpdateSet({ value: "1" })).execute();
      const jobs = await context.handle.db.selectFrom("jobs").select("id").execute(), before = await context.handle.db.selectFrom("video_upgrade_admissions").selectAll().execute();
      const response = await app.inject({ method: "GET", url: `/api/v1/library/movie/${title.parent}/upgrade-history`, headers: { cookie } });
      expect(response.statusCode, response.body).toBe(200); expect(response.json().entries[0].id).toBe(title.id); expect(response.body).not.toContain("/synthetic");
      expect(await context.handle.db.selectFrom("jobs").select("id").execute()).toEqual(jobs); expect(await context.handle.db.selectFrom("video_upgrade_admissions").selectAll().execute()).toEqual(before);
    } finally { await app.close(); await runtime.stop(); const resolved = realpathSync(directory); if (path.dirname(resolved) !== realpathSync(tmpdir()) || !path.basename(resolved).startsWith("mediarr-video-history-read-")) throw new Error("Unsafe fixture cleanup"); rmSync(resolved, { recursive: true, force: true }); await context.cleanup(); }
  });
  it("current role replacement during a held read hides all earlier evidence", async () => {
    const context = await create(), directory = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-video-history-role-"));
    const runtime = createRuntime(context.handle.db, { dataDir: directory, pollMs: 10000 });
    const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "absent-web") });
    let release!: () => void, entered!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    try {
      const title = await recorded(context.handle.db), setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } }), cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
      const original = historyService.readVideoUpgradeHistory;
      vi.spyOn(historyService, "readVideoUpgradeHistory").mockImplementationOnce(async (...args) => { const result = await original(...args); entered(); await gate; return result; });
      const pending = app.inject({ method: "GET", url: `/api/v1/library/movie/${title.parent}/upgrade-history`, headers: { cookie } }); await ready;
      await context.handle.db.updateTable("users").set({ role: "operator" }).execute(); release();
      const response = await pending; expect([401, 403]).toContain(response.statusCode); expect(response.body).not.toContain("WEBDL-720p");
    } finally { release(); vi.restoreAllMocks(); await app.close(); await runtime.stop(); const resolved = realpathSync(directory); if (path.dirname(resolved) !== realpathSync(tmpdir()) || !path.basename(resolved).startsWith("mediarr-video-history-role-")) throw new Error("Unsafe fixture cleanup"); rmSync(resolved, { recursive: true, force: true }); await context.cleanup(); }
  });
});
