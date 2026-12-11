import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";

function changed(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "The current periodical retention choice or newest-issue window changed. Keep the file and review retention again.",
    409
  );
}

/** A selection is never deletion authority. Recheck the captured policy at the fenced recycle. */
export async function assertCurrentPeriodicalRecycle(
  db: Db,
  policy: {
    identityId: string;
    retentionKeepLatest: number | null;
    retentionRevision: string | null;
  },
  candidate: { identityId: string; fileAssetId: string; path: string }
): Promise<void> {
  const checkPolicy = async () => {
    const current = await db
      .selectFrom("periodical_publications")
      .select(["retention_action", "retention_keep_latest", "retention_revision"])
      .where("identity_id", "=", policy.identityId)
      .executeTakeFirst();
    if (
      !current ||
      current.retention_action !== "recycle" ||
      current.retention_revision !== policy.retentionRevision ||
      current.retention_keep_latest !== policy.retentionKeepLatest ||
      !Number.isSafeInteger(current.retention_keep_latest) ||
      !current.retention_keep_latest ||
      current.retention_keep_latest < 1
    )
      changed();
    return current.retention_keep_latest;
  };
  const keep = await checkPolicy();
  const issue = await db
    .selectFrom("periodical_issues as i")
    .innerJoin("file_assets as f", "f.id", "i.file_asset_id")
    .select(["i.identity_id", "i.published_at", "i.created_at"])
    .where("i.identity_id", "=", candidate.identityId)
    .where("i.publication_identity_id", "=", policy.identityId)
    .where("f.id", "=", candidate.fileAssetId)
    .where("f.path", "=", candidate.path)
    .where("f.missing_since", "is", null)
    .executeTakeFirst();
  if (!issue) changed();
  const date = issue.published_at ?? issue.created_at;
  if (!Number.isFinite(Date.parse(date))) changed();
  const newer = await db
    .selectFrom("periodical_issues as i")
    .innerJoin("file_assets as f", "f.id", "i.file_asset_id")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("i.publication_identity_id", "=", policy.identityId)
    .where("f.missing_since", "is", null)
    .where(
      sql<boolean>`(coalesce(i.published_at,i.created_at) > ${date} or (coalesce(i.published_at,i.created_at) = ${date} and i.identity_id > ${issue.identity_id}))`
    )
    .executeTakeFirstOrThrow();
  const count = Number(newer.n);
  if (!Number.isSafeInteger(count) || count < keep) changed();
  await checkPolicy();
}
