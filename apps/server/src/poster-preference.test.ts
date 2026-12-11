import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { POSTER_PREFERENCE_KEY, preferredPosterSelections, readPosterPreference } from "./services/posterPreference.js";
import { projectVideoLibraryCards } from "./services/videoLibraryCards.js";

const ctx = await createSqliteTestDb(), db = ctx.handle.db;
afterAll(async () => ctx.cleanup());
const identities = new IdentityRepository(db);
async function target(kind: "movie" | "series", providerId: string) {
  const id = await identities.create(kind), at = nowIso();
  await identities.setExternalAlias(id, { provider: "tmdb", namespace: kind, value: providerId });
  await db.insertInto("metadata_fields").values({ identity_id: id, field: "posterLanguageAlternatives", value: JSON.stringify({ version: 1, namespace: kind, providerId,
    posters: [{ id: "/nl-name-only.jpg", url: "https://image.tmdb.org/t/p/original/nl-name-only.jpg", kind: "poster", language: "en" },
      { id: "/regional.jpg", url: "https://image.tmdb.org/t/p/original/regional.jpg", kind: "poster", language: "nl-BE" },
      { id: "/dutch.jpg", url: "https://image.tmdb.org/t/p/original/dutch.jpg", kind: "poster", language: "nl" }] }),
    source_provider: "tmdb", source_id: null, fetched_at: at, confidence: 0.95, locked: 0, locked_at: null, stale: 0 }).execute();
  await new MetadataRepository(db).setField(id, "poster", "https://image.tmdb.org/t/p/original/fallback.jpg", { provider: "tmdb" });
  return id;
}
it("FS033 selects proven Dutch film and series posters only when enabled, preserving manual locks and refusing stale/identity/source drift", async () => {
  const movie = await target("movie", "603"), series = await target("series", "604");
  expect((await preferredPosterSelections(db, [movie, series])).size).toBe(0);
  await db.insertInto("app_settings").values({ key: POSTER_PREFERENCE_KEY, value: '{"preferDutch":true}', updated_at: nowIso() }).execute();
  const selected = await preferredPosterSelections(db, [movie, series]);
  expect(selected.size).toBe(2); expect(selected.get(movie)).toMatchObject({ language: "nl", provider: "tmdb", url: "https://image.tmdb.org/t/p/original/dutch.jpg" });
  expect(selected.get(series)?.displayUrl).toMatch(new RegExp(`^/api/v1/artwork/poster/${series}\\?v=[a-f0-9]{64}$`));
  expect((await preferredPosterSelections(db, [movie])).get(movie)?.displayUrl).toBe(selected.get(movie)?.displayUrl);
  await new MetadataRepository(db).setField(movie, "poster", "https://image.tmdb.org/t/p/original/manual.jpg", { provider: "manual" });
  expect((await preferredPosterSelections(db, [movie])).size).toBe(0);
  const update = (values: { stale?: number; source_provider?: string }) => db.updateTable("metadata_fields").set(values).where("identity_id", "=", series).where("field", "=", "posterLanguageAlternatives").execute();
  await update({ stale: 1 }); expect((await preferredPosterSelections(db, [series])).size).toBe(0); await update({ stale: 0 });
  await db.updateTable("external_aliases").set({ value: "605" }).where("identity_id", "=", series).execute(); expect((await preferredPosterSelections(db, [series])).size).toBe(0);
  await db.updateTable("external_aliases").set({ value: "604" }).where("identity_id", "=", series).execute();
  await update({ source_provider: "manual" }); expect((await preferredPosterSelections(db, [series])).size).toBe(0); await update({ source_provider: "tmdb" });
  await db.insertInto("identity_conflicts").values({ id: randomUUID(), provider: "tmdb", namespace: "series", value: "604", identity_a: series, identity_b: movie,
    status: "open", resolution: null, detected_at: nowIso(), resolved_at: null }).execute(); expect((await preferredPosterSelections(db, [series])).size).toBe(0);
});

it("FS033 settings use authenticated current-admin reads, Observe and compare-and-swap saves", async () => {
  const [{ createRuntime }, { buildApp }, { loadConfig }] = await Promise.all([import("./services/runtime.js"), import("./app.js"), import("@mediarr/config")]);
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-poster-preference-")), runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  try {
    expect((await app.inject({ url: "/api/v1/poster-preference" })).statusCode).toBe(401);
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "poster-admin", password: "correct-horse-battery" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}` };
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    const current = await app.inject({ url: "/api/v1/poster-preference", headers }); expect(current.statusCode, current.body).toBe(200);
    const movie = await target("movie", "605"), series = await target("series", "606");
    await db.deleteFrom("metadata_fields").where("identity_id", "=", series).where("field", "=", "poster").execute();
    const cards = await projectVideoLibraryCards(db, [movie, series].map(identity_id => ({ identity_id, title: "Fixture", year: 2026, monitored: 1 })));
    const selected = await preferredPosterSelections(db, [movie, series]);
    for (const card of cards) expect(card.posterUrl).toBe(selected.get(card.id)?.displayUrl);
    const requests: string[] = [], body = Buffer.from("fixture-image-bytes");
    const remote = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async url => {
      requests.push(String(url));
      return { statusCode: 200, headers: { "content-type": "image/jpeg" }, body, url: String(url), text: () => "", json: () => ({}) };
    });
    try {
      for (const card of cards) {
        const source = await app.inject({ url: `/api/v1/artwork/poster/${card.id}/source`, headers });
        expect(source.statusCode, source.body).toBe(200); expect(source.json()).toMatchObject({ source: "provider", provider: "tmdb", language: "nl", host: "image.tmdb.org" });
        const proxy = await app.inject({ url: card.posterUrl!, headers }); expect(proxy.statusCode, proxy.body).toBe(200); expect(proxy.rawPayload.equals(body)).toBe(true);
      }
      expect(requests.length).toBeGreaterThan(0); expect(requests.every(url => url.endsWith("/dutch.jpg"))).toBe(true);
      await new MetadataRepository(db).setField(movie, "poster", "https://image.tmdb.org/t/p/original/manual-priority.jpg", { provider: "manual" });
      const manualSource = await app.inject({ url: `/api/v1/artwork/poster/${movie}/source`, headers }); expect(manualSource.json()).toMatchObject({ provider: "manual" });
      await app.inject({ url: `/api/v1/artwork/poster/${movie}`, headers }); expect(requests.at(-1)).toContain("/manual-priority.jpg");
    } finally { remote.mockRestore(); }
    const payload = { preferDutch: false, expectedRevision: current.json().revision };
    expect((await app.inject({ method: "PUT", url: "/api/v1/poster-preference", headers, payload })).statusCode).toBe(503);
    await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
    const saved = await app.inject({ method: "PUT", url: "/api/v1/poster-preference", headers, payload }); expect(saved.statusCode, saved.body).toBe(200);
    expect(await readPosterPreference(db)).toMatchObject({ preferDutch: false, language: "nl", fallback: "existing-artwork", manualSelectionFirst: true });
    expect((await app.inject({ method: "PUT", url: "/api/v1/poster-preference", headers, payload })).statusCode).toBe(409);
    await db.updateTable("users").set({ role: "user" }).where("username", "=", "poster-admin").execute();
    expect((await app.inject({ url: "/api/v1/poster-preference", headers })).statusCode).toBe(403);
  } finally { await app.close(); await runtime.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
