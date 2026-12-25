import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";
import { MovieRepository, RepresentationProfileRepository } from "@mediarr/domain";
import type { TdarrSecondarySettings } from "@mediarr/integrations";
import type { TechnicalMediaInfo } from "@mediarr/storage";

/**
 * Tdarr-generated secondary representations (master TODO 49). Policy decides: only a movie whose
 * representation profile has the configured slot, whose slot is still empty and which has a primary
 * file gets a version. Mediarr stages a HARDLINK (copy across devices) of the primary in a
 * dedicated staging folder that a folder-to-folder Tdarr library processes, so Tdarr never writes
 * into the library. Tdarr's output is imported into the slot through the File Operation Journal
 * once it is stable and Media Truth can read it; the staging copy is then removed.
 */
const STABLE_MS = 2 * 60 * 1000;
const GIVE_UP_MS = 48 * 60 * 60 * 1000;
const MEDIA = /\.(mkv|mp4|m4v|mov|avi|ts|webm)$/i;

export interface TdarrSecondaryDeps {
  db: Db;
  integrationId: string;
  settings: TdarrSecondarySettings;
  requestScan: (libraryId: string, paths: string[]) => Promise<void>;
  /** gate before any staging write */
  authorizeWrite: (operation: string) => Promise<void>;
  analyze: (filePath: string) => Promise<TechnicalMediaInfo>;
  importIntoSlot: (input: {
    movieId: string;
    slotKey: string;
    sourcePath: string;
    correlationId: string;
  }) => Promise<{ status: string; reason: string | null; fileAssetId: string | null }>;
  /** told about each imported secondary file (the runtime queues its subtitle search) */
  onImported?: (fileAssetId: string) => Promise<void>;
  now?: () => Date;
}

/** Why a movie can or cannot get a Tdarr version right now. */
export async function secondaryEligibility(
  db: Db,
  settings: TdarrSecondarySettings,
  movieId: string
): Promise<{ eligible: boolean; reason: string; source?: { id: string; path: string } }> {
  const movieRow = await db
    .selectFrom("movies")
    .select("representation_profile_id")
    .where("identity_id", "=", movieId)
    .executeTakeFirst();
  if (!movieRow) return { eligible: false, reason: "movie not found" };
  const profile = await new RepresentationProfileRepository(db).resolveForItem(
    "movie",
    movieRow.representation_profile_id ?? null
  );
  if (!profile?.slots.some((slot) => slot.key === settings.slotKey))
    return {
      eligible: false,
      reason: `the representation profile has no "${settings.slotKey}" slot`,
    };
  const movie = await new MovieRepository(db).get(movieId);
  const edition = movie?.editions.find((e) => e.isDefault) ?? movie?.editions[0];
  if (!edition) return { eligible: false, reason: "movie has no edition" };
  const filled = await db
    .selectFrom("movie_representations as r")
    .innerJoin("movie_representation_files as f", "f.representation_id", "r.id")
    .select("f.file_asset_id")
    .where("r.edition_id", "=", edition.id)
    .where("r.slot_key", "=", settings.slotKey)
    .executeTakeFirst();
  if (filled) return { eligible: false, reason: "the slot already has a file" };
  const pending = await db
    .selectFrom("tdarr_derivations")
    .select("id")
    .where("movie_id", "=", movieId)
    .where("slot_key", "=", settings.slotKey)
    .where("state", "=", "requested")
    .executeTakeFirst();
  if (pending) return { eligible: false, reason: "a Tdarr version is already being made" };
  const present = edition.files.filter((file) => file.missing_since === null);
  if (present.length === 0) return { eligible: false, reason: "no primary file to convert" };
  const source = present.reduce((a, b) => (Number(a.size_bytes) >= Number(b.size_bytes) ? a : b));
  return { eligible: true, reason: "ready", source: { id: source.id, path: source.path } };
}

/** Stage the primary and ask Tdarr to process it. */
export async function requestSecondary(
  deps: TdarrSecondaryDeps,
  movieId: string
): Promise<{ status: "requested" | "refused"; reason: string; derivationId?: string }> {
  const check = await secondaryEligibility(deps.db, deps.settings, movieId);
  if (!check.eligible || !check.source) return { status: "refused", reason: check.reason };
  const id = randomUUID();
  const name = path.basename(check.source.path);
  const stageDir = path.join(deps.settings.stageDir, id);
  const stagePath = path.join(stageDir, name);
  await deps.authorizeWrite("tdarr.secondary.stage");
  await mkdir(stageDir, { recursive: true });
  try {
    await link(check.source.path, stagePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP") throw error;
    await copyFile(check.source.path, stagePath); // a different device: Tdarr still gets its own copy
  }
  const at = nowIso();
  await deps.db
    .insertInto("tdarr_derivations")
    .values({
      id,
      integration_id: deps.integrationId,
      movie_id: movieId,
      slot_key: deps.settings.slotKey,
      source_file_asset_id: check.source.id,
      stage_path: stagePath,
      state: "requested",
      output_path: null,
      output_size: null,
      output_seen_at: null,
      imported_file_asset_id: null,
      error: null,
      created_at: at,
      updated_at: at,
    })
    .execute();
  // Tdarr sees the staging folder under its own mount point
  const tdarrPath = path.posix.join(deps.settings.tdarrStageDir.replace(/\\/g, "/"), id, name);
  try {
    await deps.requestScan(deps.settings.libraryId, [tdarrPath]);
  } catch (error) {
    await finish(
      deps.db,
      id,
      "failed",
      `Tdarr did not accept the scan: ${(error as Error).message}`
    );
    await rm(stageDir, { recursive: true, force: true });
    throw error;
  }
  return { status: "requested", reason: "staged for Tdarr", derivationId: id };
}

async function finish(
  db: Db,
  id: string,
  state: "imported" | "failed",
  error: string | null,
  fileId?: string
) {
  await db
    .updateTable("tdarr_derivations")
    .set({
      state,
      error: error?.slice(0, 500) ?? null,
      imported_file_asset_id: fileId ?? null,
      updated_at: nowIso(),
    })
    .where("id", "=", id)
    .execute();
}

async function findOutput(dir: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    // Tdarr exposes intermediates here before accepting/renaming the final output.
    // Even an unchanged cache file is not a completed secondary representation.
    if (entry.name.toLowerCase().includes("-tdarrcachefile-")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile() && MEDIA.test(entry.name)) return full;
    if (entry.isDirectory()) {
      const nested = await findOutput(full);
      if (nested) return nested;
    }
  }
  return null;
}

/** Collect finished Tdarr outputs: wait until stable, verify with Media Truth, import, clean up. */
export async function collectSecondaries(
  deps: TdarrSecondaryDeps
): Promise<{ checked: number; imported: number; failed: number }> {
  const now = deps.now?.() ?? new Date();
  const rows = await deps.db
    .selectFrom("tdarr_derivations")
    .selectAll()
    .where("integration_id", "=", deps.integrationId)
    .where("state", "=", "requested")
    .execute();
  const report = { checked: rows.length, imported: 0, failed: 0 };
  for (const row of rows) {
    const output = await findOutput(path.join(deps.settings.outputDir, row.id));
    if (!output) {
      if (now.getTime() - Date.parse(row.created_at) > GIVE_UP_MS) {
        await finish(deps.db, row.id, "failed", "Tdarr produced no output within 48 hours");
        await rm(path.dirname(row.stage_path), { recursive: true, force: true });
        report.failed++;
      }
      continue;
    }
    const size = (await stat(output)).size;
    if (row.output_path !== output || row.output_size !== size || !row.output_seen_at) {
      // first sighting or still growing: remember and wait for the next pass
      await deps.db
        .updateTable("tdarr_derivations")
        .set({
          output_path: output,
          output_size: size,
          output_seen_at: now.toISOString(),
          updated_at: nowIso(),
        })
        .where("id", "=", row.id)
        .execute();
      continue;
    }
    if (now.getTime() - Date.parse(row.output_seen_at) < STABLE_MS) continue;
    const info = await deps.analyze(output).catch(() => null);
    if (!info?.video) {
      await finish(
        deps.db,
        row.id,
        "failed",
        "Media Truth could not read a video stream in Tdarr's output"
      );
      report.failed++;
      continue;
    }
    const result = await deps.importIntoSlot({
      movieId: row.movie_id,
      slotKey: row.slot_key,
      sourcePath: output,
      correlationId: `tdarr:${row.id}`,
    });
    if (result.status === "imported" && result.fileAssetId) {
      await finish(deps.db, row.id, "imported", null, result.fileAssetId);
      await deps.onImported?.(result.fileAssetId);
      // the staging hardlink is Mediarr's own; the primary file is untouched
      await rm(path.dirname(row.stage_path), { recursive: true, force: true });
      report.imported++;
    } else {
      await finish(deps.db, row.id, "failed", result.reason ?? result.status);
      report.failed++;
    }
  }
  return report;
}

/** Read-only preview of one bounded page. Automation uses enqueueEligibleSecondaries so its
 * cursor cannot advance before an actual durable job handoff.
 */
export async function eligibleMovies(
  db: Db,
  settings: TdarrSecondarySettings,
  limit = 5
): Promise<string[]> {
  const candidates = await db
    .selectFrom("movies")
    .select("identity_id")
    .orderBy("identity_id")
    .limit(500)
    .execute();
  const out: string[] = [];
  for (const row of candidates) {
    if (out.length >= limit) break;
    if ((await secondaryEligibility(db, settings, row.identity_id)).eligible)
      out.push(row.identity_id);
  }
  return out;
}

/** Walk the whole library in bounded keyset batches. A candidate advances only after the caller
 * durably enqueues its ordinary guarded request job; ineligible rows advance after a complete check.
 * A crash after enqueue may re-offer an ID, so the caller retains its normal job idempotency key.
 */
export async function enqueueEligibleSecondaries(
  deps: Pick<TdarrSecondaryDeps, "db" | "integrationId" | "settings">,
  enqueue: (movieId: string) => Promise<unknown>,
  limit = 5
): Promise<{ queued: string[]; scanned: number }> {
  if (!Number.isFinite(limit) || limit < 1) return { queued: [], scanned: 0 };
  const maximum = Math.min(50, Math.floor(limit));
  const { db, settings } = deps;
  const key = `tdarr.secondary.cursor:${deps.integrationId}`;
  const scope = createHash("sha256").update(JSON.stringify(settings)).digest("hex");
  const saved = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
  let after: string | null = null;
  try {
    const parsed = saved ? JSON.parse(saved.value) : null;
    if (parsed?.scope === scope && typeof parsed.after === "string" && parsed.after.length <= 256) after = parsed.after;
  } catch { /* old/invalid bookkeeping restarts a bounded walk */ }
  let query = db.selectFrom("movies").select("identity_id");
  if (after) query = query.where("identity_id", ">", after);
  const candidates = await query.orderBy("identity_id").limit(500).execute();
  const queued: string[] = [];
  let scanned = 0, advanced = after;
  try {
    for (const row of candidates) {
      if ((await secondaryEligibility(db, settings, row.identity_id)).eligible) {
        await enqueue(row.identity_id);
        queued.push(row.identity_id);
      }
      advanced = row.identity_id;
      scanned++;
      if (queued.length >= maximum) break;
    }
    if (scanned === candidates.length && candidates.length < 500) advanced = null;
  } finally {
    // Preserve the last proven handoff/check even if a later enqueue failed. No move past the
    // failed row, and no per-movie settings writes on an ordinary 500-row scan.
    if (advanced !== after || !saved) {
      const value = JSON.stringify({ scope, after: advanced });
      await db.insertInto("app_settings").values({ key, value, updated_at: nowIso() })
        .onConflict((conflict) => saved
          ? conflict.column("key").doUpdateSet({ value, updated_at: nowIso() }).where("app_settings.value", "=", saved.value)
          : conflict.column("key").doNothing()).execute();
    }
  }
  return { queued, scanned };
}
