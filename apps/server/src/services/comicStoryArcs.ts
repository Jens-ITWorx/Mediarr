import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";

/**
 * Story arcs (master TODO 300): an ordered crossover/event across series. Members are descriptors
 * (series title + issue identifier) resolved against the library on read, so an arc is complete
 * before every issue exists and shows which issues are in the library, wanted or not tracked.
 * Arc edits change only arc rows; they never monitor, search or touch files.
 */
export const storyArcInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    publisher: z.string().trim().max(200).nullable().optional(),
    members: z
      .array(
        z
          .object({
            seriesTitle: z.string().trim().min(1).max(300),
            issueIdentifier: z.string().trim().min(1).max(40),
          })
          .strict()
      )
      .max(500),
  })
  .strict();
export type StoryArcInput = z.infer<typeof storyArcInputSchema>;

type Authorize = (transaction: Db) => Promise<void>;

const normalize = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase();
/** "001", "1.0" and "1" are the same issue; other identifiers (annuals, "½") compare as text. */
const issueKey = (value: string) => {
  const trimmed = normalize(value);
  return /^\d+(\.0+)?$/.test(trimmed) ? String(Number(trimmed)) : trimmed;
};

export async function listStoryArcs(db: Db) {
  const arcs = await db
    .selectFrom("comic_story_arcs")
    .select(["id", "name", "publisher", "updated_at"])
    .orderBy("name")
    .execute();
  const counts = await db
    .selectFrom("comic_arc_issues")
    .select(["arc_id", sql<number>`count(*)`.as("members")])
    .groupBy("arc_id")
    .execute();
  const byArc = new Map(counts.map((row) => [row.arc_id, Number(row.members)]));
  return {
    arcs: arcs.map((arc) => ({
      id: arc.id,
      name: arc.name,
      publisher: arc.publisher,
      members: byArc.get(arc.id) ?? 0,
      updatedAt: arc.updated_at,
    })),
  };
}

/** One arc with every member resolved against the library (owned / wanted / not tracked). */
export async function readStoryArc(db: Db, id: string) {
  const arc = await db
    .selectFrom("comic_story_arcs")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!arc) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.story_arc_not_found_040744d52d"), 404);
  const members = await db
    .selectFrom("comic_arc_issues")
    .selectAll()
    .where("arc_id", "=", id)
    .orderBy("position")
    .execute();
  // Titles are matched in JS on both sides (SQLite lower() folds ASCII only), and a title shared
  // by several series (volumes, reboots) is reported as ambiguous instead of guessed.
  const wanted = new Set(members.map((member) => normalize(member.series_title)));
  const seriesByTitle = new Map<string, { id: string; monitored: number }[]>();
  if (members.length)
    for (const series of await db
      .selectFrom("comic_series")
      .select(["identity_id", "title", "monitored"])
      .execute()) {
      const key = normalize(series.title);
      if (!wanted.has(key)) continue;
      seriesByTitle.set(key, [
        ...(seriesByTitle.get(key) ?? []),
        { id: series.identity_id, monitored: series.monitored },
      ]);
    }
  const unique = [...seriesByTitle.values()]
    .filter((list) => list.length === 1)
    .map((list) => list[0]!.id);
  const issues = unique.length
    ? await db
        .selectFrom("comic_issues as i")
        .leftJoin("file_assets as f", "f.id", "i.file_asset_id")
        .select([
          "i.identity_id",
          "i.series_identity_id as seriesId",
          "i.issue_identifier",
          "i.monitored as issueMonitored",
          "i.file_asset_id as linkedAssetId",
          "i.wanted as issueWanted",
          "f.id as fileId",
          "f.missing_since",
        ])
        .where("i.series_identity_id", "in", unique)
        .execute()
    : [];
  const byKey = new Map<string, typeof issues>();
  for (const issue of issues) {
    const key = `${issue.seriesId}|${issueKey(issue.issue_identifier)}`;
    byKey.set(key, [...(byKey.get(key) ?? []), issue]);
  }
  return {
    id: arc.id,
    name: arc.name,
    publisher: arc.publisher,
    members: members.map((member) => {
      const candidates = seriesByTitle.get(normalize(member.series_title)) ?? [];
      const series = candidates.length === 1 ? candidates[0]! : null;
      const matchingIssues = series
        ? byKey.get(`${series.id}|${issueKey(member.issue_identifier)}`)
        : undefined;
      const issue = matchingIssues?.length === 1 ? matchingIssues[0] : undefined;
      const state =
        candidates.length > 1 || (matchingIssues?.length ?? 0) > 1
          ? "ambiguous"
          : !issue
            ? "not_in_library"
            : issue.fileId !== null && issue.missing_since === null
              ? "owned"
              : issue.issueMonitored !== 1 || series!.monitored !== 1
                ? "not_followed"
                : issue.linkedAssetId === null ||
                    (issue.issueWanted === 1 && issue.fileId !== null && issue.missing_since !== null)
                  ? "wanted"
                  : "needs_review";
      return {
        position: member.position,
        seriesTitle: member.series_title,
        issueIdentifier: member.issue_identifier,
        issueId: issue?.identity_id ?? null,
        seriesId: series?.id ?? null,
        state,
      };
    }),
  };
}

async function writeMembers(trx: Db, arcId: string, members: StoryArcInput["members"]) {
  await trx.deleteFrom("comic_arc_issues").where("arc_id", "=", arcId).execute();
  for (let start = 0; start < members.length; start += 100)
    await trx
      .insertInto("comic_arc_issues")
      .values(
        members.slice(start, start + 100).map((member, offset) => ({
          arc_id: arcId,
          position: start + offset,
          issue_identity_id: null,
          series_title: member.seriesTitle,
          issue_identifier: member.issueIdentifier,
        }))
      )
      .execute();
}

const invalid = () =>
  new AppError(
    ErrorCode.VALIDATION_FAILED,
    applicationMessage("apiMessage.a_story_arc_needs_a_98ff01b8ea"),
    400
  );

export async function createStoryArc(db: Db, raw: unknown, authorize: Authorize) {
  const parsed = storyArcInputSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const id = randomUUID();
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const now = nowIso();
    await trx
      .insertInto("comic_story_arcs")
      .values({
        id,
        name: parsed.data.name,
        publisher: parsed.data.publisher ?? null,
        description: null,
        external_ref: null,
        monitored: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await writeMembers(trx, id, parsed.data.members);
  });
  return readStoryArc(db, id);
}

export async function updateStoryArc(db: Db, id: string, raw: unknown, authorize: Authorize) {
  const parsed = storyArcInputSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const updated = await trx
      .updateTable("comic_story_arcs")
      .set({
        name: parsed.data.name,
        publisher: parsed.data.publisher ?? null,
        updated_at: nowIso(),
      })
      .where("id", "=", id)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows ?? 0) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.story_arc_not_found_040744d52d"), 404);
    await writeMembers(trx, id, parsed.data.members);
  });
  return readStoryArc(db, id);
}

/** Deleting an arc removes only the arc and its member list; issues and files are untouched. */
export async function deleteStoryArc(
  db: Db,
  id: string,
  confirmationName: string,
  authorize: Authorize
) {
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const arc = await trx
      .selectFrom("comic_story_arcs")
      .select("name")
      .where("id", "=", id)
      .executeTakeFirst();
    if (!arc) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.story_arc_not_found_040744d52d"), 404);
    if (arc.name.normalize("NFC").trim() !== confirmationName.normalize("NFC").trim())
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.type_the_story_arc_s_58f4f6a4f2"), 409);
    await trx.deleteFrom("comic_arc_issues").where("arc_id", "=", id).execute();
    await trx.deleteFrom("comic_story_arcs").where("id", "=", id).execute();
  });
  return { deleted: true as const };
}
