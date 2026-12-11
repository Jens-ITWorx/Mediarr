import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { comicArchivePolicySchema } from "@mediarr/contracts/requests/comic-archive-policy";
import { lockCustomFormats } from "@mediarr/release-engine";
import { type Db } from "@mediarr/database";
export function readComicProfilePolicy(raw: string | null | undefined) {
  if (raw == null) return { policy: null, invalid: false };
  try {
    const parsed = comicArchivePolicySchema.safeParse(JSON.parse(raw));
    return parsed.success
      ? { policy: parsed.data, invalid: false }
      : { policy: null, invalid: true };
  } catch {
    return { policy: null, invalid: true };
  }
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function readComicArchiveProfile(db: Db, seriesId: string, after?: string) {
  const series = await db
    .selectFrom("comic_series")
    .select(["identity_id", "quality_profile_id", "updated_at"])
    .where("identity_id", "=", seriesId)
    .executeTakeFirst();
  if (!series) throw new AppError(ErrorCode.NOT_FOUND, "Comic series not found", 404);
  const current = series.quality_profile_id
    ? await db
        .selectFrom("quality_profiles")
        .select(["id", "name", "comic_policy", "updated_at"])
        .where("id", "=", series.quality_profile_id)
        .executeTakeFirst()
    : null;
  const rows = await db
    .selectFrom("quality_profiles")
    .select(["id", "name", "comic_policy", "updated_at"])
    .where("comic_policy", "is not", null)
    .where("id", ">", after ?? "")
    .orderBy("id")
    .limit(201)
    .execute();
  const keys = [...new Set([...rows.map((row) => row.id), ...(current ? [current.id] : [])])].map(
    (id) => `policy.profile.archived:${id}`
  );
  const archived = keys.length
    ? await db.selectFrom("app_settings").select("key").where("key", "in", keys).execute()
    : [];
  const unavailable = new Set(
    archived.map((row) => row.key.slice("policy.profile.archived:".length))
  );
  const parse = (raw: string | null | undefined) => {
    try {
      return comicArchivePolicySchema.safeParse(JSON.parse(raw ?? "null"));
    } catch {
      return comicArchivePolicySchema.safeParse(null);
    }
  };
  const parsed = parse(current?.comic_policy);
  return {
    seriesId,
    profileId: series.quality_profile_id,
    revision: hash({ series, current, archived: current ? unavailable.has(current.id) : false }),
    policy: parsed.success ? parsed.data : null,
    policyInvalid: Boolean(current && !parsed.success),
    options: rows.slice(0, 200).flatMap((row) => {
      const value = parse(row.comic_policy);
      return value.success && !unavailable.has(row.id)
        ? [{ id: row.id, name: row.name, policy: value.data }]
        : [];
    }),
    nextAfter: rows.length > 200 ? rows[199]!.id : null,
  };
}
export async function assignComicArchiveProfile(
  db: Db,
  seriesId: string,
  input: { profileId: string | null; expectedRevision: string },
  authorize: (trx: Db) => Promise<void>
) {
  await db.transaction().execute(async (trx) => {
    await lockCustomFormats(trx);
    await authorize(trx);
    const current = await readComicArchiveProfile(trx, seriesId);
    if (current.revision !== input.expectedRevision)
      throw new AppError(
        ErrorCode.CONFLICT,
        "Comic profile assignment changed. Review it again.",
        409
      );
    if (input.profileId) {
      const profile = await trx
        .selectFrom("quality_profiles")
        .select("comic_policy")
        .where("id", "=", input.profileId)
        .executeTakeFirst();
      const archived = await trx
        .selectFrom("app_settings")
        .select("key")
        .where("key", "=", `policy.profile.archived:${input.profileId}`)
        .executeTakeFirst();
      let valid = false;
      try {
        valid = Boolean(
          profile &&
          comicArchivePolicySchema.safeParse(JSON.parse(profile.comic_policy ?? "null")).success
        );
      } catch {
        /* invalid native policy stays held */
      }
      if (!valid || archived)
        throw new AppError(
          ErrorCode.CONFLICT,
          "Choose a current native Comics archive profile",
          409
        );
    }
    if (input.profileId !== current.profileId) {
      const row = await trx
        .selectFrom("comic_series")
        .select("updated_at")
        .where("identity_id", "=", seriesId)
        .executeTakeFirstOrThrow();
      if (!Number.isFinite(Date.parse(row.updated_at)))
        throw new AppError(ErrorCode.CONFLICT, "The current series revision needs review", 409);
      await trx
        .updateTable("comic_series")
        .set({
          quality_profile_id: input.profileId,
          updated_at: new Date(Math.max(Date.now(), Date.parse(row.updated_at) + 1)).toISOString(),
        })
        .where("identity_id", "=", seriesId)
        .execute();
    }
    await authorize(trx);
  });
  return readComicArchiveProfile(db, seriesId);
}
