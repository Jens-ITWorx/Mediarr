import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, type Db } from "@mediarr/database";
import type { Runtime } from "./runtime.js";
import { readMusicEditionCreditEvidence } from "./musicArtistCredits.js";
import { readMusicTaggingProfile } from "./musicRetagPlan.js";
import { readMusicTrackFileEvidence } from "./musicTrackFiles.js";
import { musicBrainzTagReference, projectMusicBrainzTags } from "./musicTagComparison.js";

type ComparisonRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "workbench" | "events">;
const MAX_FILES = 100;
/** Explicit track page, one typed edition proof and a hard ceiling on filesystem metadata inspection. */
export async function getMusicTagComparisonPage(db: Db, runtime: ComparisonRuntime, input: { albumId: string; editionId: string; offset: number; limit: number }) {
  if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > 10000 || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid track comparison page", 400);
  const read = async (trx: Db) => {
    const edition = await trx.selectFrom("album_editions").select("id").where("id", "=", input.editionId).where("album_group_identity_id", "=", input.albumId).executeTakeFirst();
    if (!edition) throw new AppError(ErrorCode.NOT_FOUND, "Music edition not found", 404);
    const total = Number((await trx.selectFrom("tracks").select(eb => eb.fn.countAll().as("total")).where("album_edition_id", "=", input.editionId).executeTakeFirstOrThrow()).total);
    const tracks = await trx.selectFrom("tracks").select("id").where("album_edition_id", "=", input.editionId).orderBy("disc_number").orderBy("track_number").orderBy("id").offset(input.offset).limit(input.limit).execute();
    const ids = tracks.map(track => track.id);
    const counts = ids.length ? await trx.selectFrom("track_file_mappings").select(["track_id", eb => eb.fn.countAll().as("total")]).where("track_id", "in", ids).groupBy("track_id").execute() : [];
    const byCount = new Map(counts.map(row => [row.track_id, Number(row.total)]));
    const evidence = await readMusicEditionCreditEvidence(trx, input);
    const profile = await readMusicTaggingProfile(trx);
    const mappings = ids.length && evidence.status === "recorded" ? await trx.selectFrom("track_file_mappings").select(["track_id", "file_asset_id"]).where("track_id", "in", ids).orderBy("track_id").orderBy("file_asset_id").limit(MAX_FILES + 1).execute() : [];
    const observed = new Map<string, { inspected: number; unknown: boolean; fields: Set<"title" | "trackNumber" | "albumArtist"> }>();
    for (const mapping of mappings.slice(0, MAX_FILES)) {
      const current = observed.get(mapping.track_id) ?? { inspected: 0, unknown: false, fields: new Set<"title" | "trackNumber" | "albumArtist">() };
      observed.set(mapping.track_id, current); current.inspected++;
      try {
        const data = await readMusicTrackFileEvidence(trx, runtime, { albumId: input.albumId, editionId: input.editionId, trackId: mapping.track_id, fileId: mapping.file_asset_id });
        const comparison = await projectMusicBrainzTags(musicBrainzTagReference(evidence, mapping.track_id), { path: data.file.path, root: data.root ?? null, source: data.file.source, inspection: data.file.inspection, status: data.file.evidenceStatus, ownershipProven: data.reason === null && "claims" in data.ownership && data.ownership.claims.length === 1 }, profile.profile);
        if (comparison.status !== "recorded" || comparison.fields.some(field => field.status === "unknown")) current.unknown = true;
        for (const field of comparison.fields) if (field.status === "different") current.fields.add(field.field);
      } catch (error) {
        if (!(error instanceof AppError) || ![404,409].includes(error.statusCode)) throw error;
        current.unknown = true;
      }
    }
    const rows = tracks.map(track => {
      const current = observed.get(track.id), filesTotal = byCount.get(track.id) ?? 0, filesInspected = current?.inspected ?? 0;
      const incomplete = filesInspected < filesTotal;
      const known = filesTotal > 0 && !incomplete && current && !current.unknown;
      return { trackId: track.id, status: !known ? "unknown" as const : current.fields.size ? "different" as const : "match" as const, differentFields: known ? [...current.fields].sort() : [], filesInspected, filesTotal, incomplete };
    });
    return { albumId: input.albumId, editionId: input.editionId, tracks: rows, page: { offset: input.offset, limit: input.limit, total, hasMore: input.offset + tracks.length < total }, inspectionBudget: { maxFiles: MAX_FILES, inspectedFiles: [...observed.values()].reduce((sum,value) => sum+value.inspected, 0), incomplete: mappings.length > MAX_FILES || rows.some(row => row.incomplete) } };
  };
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction).execute(read);
}
