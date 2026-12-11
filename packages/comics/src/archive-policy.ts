import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";
import {
  comicArchivePolicySchema,
  ComicArchivePolicyError,
  type ComicArchivePolicy,
} from "@mediarr/release-engine";
export { ComicArchivePolicyError };
export async function readComicArchivePolicy(
  db: Db,
  resourceRef: string
): Promise<{ profileId: string | null; policy: ComicArchivePolicy | null; revision: string }> {
  const [kind, id] = resourceRef.split(":");
  if (!id || !["comic-issue", "comic-volume"].includes(kind!)) throw new ComicArchivePolicyError();
  const seriesId =
    kind === "comic-issue"
      ? (
          await db
            .selectFrom("comic_issues")
            .select("series_identity_id")
            .where("identity_id", "=", id)
            .executeTakeFirst()
        )?.series_identity_id
      : id;
  const series = seriesId
    ? await db
        .selectFrom("comic_series")
        .select(["identity_id", "quality_profile_id"])
        .where("identity_id", "=", seriesId)
        .executeTakeFirst()
    : undefined;
  if (!series) throw new ComicArchivePolicyError();
  const profile = series.quality_profile_id
    ? await db
        .selectFrom("quality_profiles")
        .select(["id", "comic_policy"])
        .where("id", "=", series.quality_profile_id)
        .executeTakeFirst()
    : null;
  let policy: ComicArchivePolicy | null = null;
  if (series.quality_profile_id) {
    if (!profile?.comic_policy) throw new ComicArchivePolicyError();
    try {
      policy = comicArchivePolicySchema.parse(JSON.parse(profile.comic_policy));
    } catch {
      throw new ComicArchivePolicyError();
    }
  }
  return {
    profileId: series.quality_profile_id,
    policy,
    revision: createHash("sha256")
      .update(
        JSON.stringify({
          series: series.identity_id,
          assignment: series.quality_profile_id,
          profile,
        })
      )
      .digest("hex"),
  };
}
