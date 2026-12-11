import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MovieRepository, FileAssetRepository } from "@mediarr/domain";
import { ImportExecutor, planImport, statIdentity } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { videoReleaseLanguageClaim } from "@mediarr/acquisition";
import { recordGrabImportCompletion } from "../../../packages/acquisition/src/import-completion.js";
import { analyzeCurrentMediaAsset } from "./services/mediaAnalysisEvidence.js";
import { audioLanguageClaimForAsset } from "./services/videoAudioLanguageClaim.js";

async function fixture(capture = true) {
  const context = await createSqliteTestDb(), db = context.handle.db;
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-audio-claim-")), source = path.join(dir, "original-payload.mkv"), target = path.join(dir, "Renamed-English-title.mkv");
  await writeFile(source, "disposable original media fixture");
  const grabId = randomUUID(), correlationId = randomUUID(), plan = await planImport({ correlationId,
    files: [{ sourcePath: source, targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true, probeCapabilities: false });
  const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer(), capturePlacementIdentity: capture });
  await executor.createPlan(plan); expect((await executor.execute(plan.id)).status).toBe("completed");
  const stat = await statIdentity(target), asset = await new FileAssetRepository(db).upsertByPath({ path: target, ...stat, importQuality: "WEBDL-1080p" });
  const movies = new MovieRepository(db), movie = await movies.create({ title: "Canonical movie", status: "released" }), edition = (await movies.get(movie))!.editions[0]!.id;
  await movies.attachFile(edition, asset.id);
  const at = nowIso(), releaseTitle = "Original.Movie.2026.1080p.WEB-DL.DUTCH-GRP";
  await db.insertInto("grabs").values({ id: grabId, resource_ref: `movie:${movie}`, release_title: releaseTitle, indexer_id: null, download_client_id: null,
    external_client_job_id: null, status: "completed", grabbed_at: at, completed_at: at, import_plan_id: plan.id, correlation_id: correlationId,
    stall_strikes: null, last_progress: 1, last_progress_at: at, failure_reason: null, output_path: null, representation_slot: null,
    representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
  const fence = vi.fn(async (trx?: Db) => { expect(trx?.isTransaction).toBe(true); });
  await recordGrabImportCompletion(db, grabId, plan.id, [target], fence);
  const ctx = { signal: new AbortController().signal, assertActive: fence };
  const analyze = async (languages: (string | null)[]) => analyzeCurrentMediaAsset(db, { id: asset.id, path: target }, ctx, async () => JSON.stringify({
    format: { format_name: "matroska", duration: "60" }, streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
      ...languages.map(language => ({ codec_type: "audio", codec_name: "aac", ...(language === null ? {} : { tags: { language } }) }))] }));
  const row = () => db.selectFrom("file_assets").selectAll().where("id", "=", asset.id).executeTakeFirstOrThrow();
  return { db, dir, target, asset, grabId, movie, plan, releaseTitle, analyze, row,
    cleanup: async () => { await context.cleanup(); await rm(dir, { recursive: true, force: true }); } };
}

it("FE063 carries the original completed import label into current analysis, normalizes ISO tags, and leaves file presence/quality intact", async () => {
  const f = await fixture();
  try {
    expect(await f.db.selectFrom("video_file_release_claims").select("claimed_language").execute()).toEqual([{ claimed_language: "nl" }]);
    await f.analyze(["eng"]);
    const current = await f.row(), view = audioLanguageClaimForAsset(current);
    expect(view).toMatchObject({ state: "mismatch", claimedLanguage: "nl", measuredLanguages: ["en"], source: "import-release-claim", reason: "different-language" });
    expect(current).toMatchObject({ import_quality: "WEBDL-1080p", missing_since: null });
    for (const privateValue of [f.target, f.releaseTitle, f.grabId, f.plan.id]) expect(JSON.stringify(view)).not.toContain(privateValue);
    await f.analyze(["dut", "nld"]); expect(audioLanguageClaimForAsset(await f.row()).state).toBe("match");
    await f.analyze(["eng", null]); expect(audioLanguageClaimForAsset(await f.row())).toMatchObject({ state: "unknown", reason: "untagged-audio" });
    await f.analyze(["eng", "nld"]); expect(audioLanguageClaimForAsset(await f.row())).toMatchObject({ state: "unknown", reason: "multiple-languages" });
    const receipt = await f.db.selectFrom("video_file_release_claims").selectAll().executeTakeFirstOrThrow();
    await f.db.insertInto("video_file_release_claims").values({ ...receipt, grab_id: randomUUID(), import_plan_id: randomUUID(), claimed_language: "en", release_digest: "a".repeat(64) }).execute();
    await f.analyze(["eng"]); expect(audioLanguageClaimForAsset(await f.row())).toMatchObject({ state: "unknown", reason: "ambiguous-claim", claimedLanguage: null });
  } finally { await f.cleanup(); }
});

it("FE063 never rebinds a recovery receipt to a later same-path object and never guesses a legacy label from its filename", async () => {
  const f = await fixture();
  try {
    await f.analyze(["eng"]); expect(audioLanguageClaimForAsset(await f.row()).state).toBe("mismatch");
    await rename(f.target, path.join(f.dir, "retained-original.mkv")); await writeFile(f.target, "disposable replacement object");
    const stat = await statIdentity(f.target); await new FileAssetRepository(f.db).upsertByPath({ path: f.target, ...stat });
    expect(audioLanguageClaimForAsset(await f.row())).toMatchObject({ state: "unknown", reason: "source-changed" });
    await recordGrabImportCompletion(f.db, f.grabId, f.plan.id, [f.target]);
    expect(await f.db.selectFrom("video_file_release_claims").select("file_asset_id").execute()).toHaveLength(1);
    await f.analyze(["eng"]); expect(audioLanguageClaimForAsset(await f.row())).toMatchObject({ state: "unknown", reason: "source-changed" });
  } finally { await f.cleanup(); }
  const legacy = await fixture(false);
  try {
    expect(await legacy.db.selectFrom("video_file_release_claims").selectAll().execute()).toEqual([]);
    await legacy.analyze(["eng"]); expect(audioLanguageClaimForAsset(await legacy.row())).toMatchObject({ state: "unknown", reason: "legacy-unbound", claimedLanguage: null });
  } finally { await legacy.cleanup(); }
});

it("FE063 treats multi/dual/subtitle-only claims as unknown and preserves release-tag grammar", () => {
  expect(videoReleaseLanguageClaim("The.French.Dispatch.2021.1080p.WEB-DL").claimedLanguage).toBeNull();
  expect(videoReleaseLanguageClaim("Movie.2026.1080p.FLEMISH")).toEqual({ claimedLanguage: "nl", reason: "single-language" });
  for (const tag of ["MULTI.DUTCH", "DUAL.AUDIO", "VOSTFR"]) expect(videoReleaseLanguageClaim(`Movie.2026.1080p.${tag}`).claimedLanguage).toBeNull();
});
