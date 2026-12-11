import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  getAudiobookEditionIdentityMetadata,
  readAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { createAudiobookDomainMatcher, type DecisionTarget } from "@mediarr/release-engine";
import type { SearchIntent } from "@mediarr/indexers";
import { loadAudiobookSearchPolicy } from "./audiobookSearchPolicy.js";

export const audiobookSearchDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize = (value: string) =>
  value
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

export async function captureAudiobookSearchTarget(
  db: Db,
  resourceRef: string,
  authorize: (db: Db) => Promise<void>,
  options: { legacy?: boolean } = {}
) {
  const id =
    /^audiobook-edition:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(
      resourceRef
    )?.[1];
  if (!id)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.choose_one_canonical_audiobook_edition_ae780a7d3a"), 400);
  const read = async (trx: Db) => {
    await authorize(trx);
    const identity = await getAudiobookEditionIdentityMetadata(trx, id);
    const bounded = (column: string, max: number) =>
      sql<
        string | null
      >`case when ${isPostgresDb(trx) ? sql`octet_length(${sql.ref(column)})` : sql`length(cast(${sql.ref(column)} as blob))`} <= ${max} then ${sql.ref(column)} else null end`;
    const row = await trx
      .selectFrom("audiobook_editions as e")
      .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
      .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
      .select([
        bounded("w.title", 8192).as("title"),
        bounded("a.name", 8192).as("author"),
        bounded("e.quality_profile_id", 36).as("profileId"),
        sql<number>`case when e.quality_profile_id is null or ${isPostgresDb(trx) ? sql`octet_length(e.quality_profile_id)` : sql`length(cast(e.quality_profile_id as blob))`} = 36 then 1 else 0 end`.as(
          "valid"
        ),
        "e.updated_at as updatedAt",
        "e.monitored as editionMonitored",
        "w.monitored as workMonitored",
        "a.monitored as authorMonitored",
      ])
      .where("e.identity_id", "=", id)
      .executeTakeFirstOrThrow();
    if (
      !row.title ||
      !row.author ||
      !normalize(row.title) ||
      !normalize(row.author) ||
      row.valid !== 1 ||
      ![row.editionMonitored, row.workMonitored, row.authorMonitored].every(
        (v) => v === 0 || v === 1
      )
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.audiobook_target_metadata_is_unavailable_3e1318de93"),
        409
      );
    const desiredState = options.legacy ? null : await readAudiobookDesiredAssignment(trx, id);
    const profileId = desiredState ? desiredState.assignment.qualityProfileId : row.profileId;
    const basePolicy = await loadAudiobookSearchPolicy(trx, profileId);
    const policy = desiredState?.assignment.audioTarget
      ? {
          ...basePolicy,
          audioPolicy: { ...basePolicy.audioPolicy!, target: desiredState.assignment.audioTarget },
        }
      : basePolicy;
    const target: DecisionTarget = { resourceRef, domain: "audiobook", title: row.title };
    const intent: SearchIntent = {
      domain: "audiobook",
      granularity: "item",
      title: `${row.author} ${row.title}`,
    };
    const matcher = createAudiobookDomainMatcher((_parsed, title) => {
      const claim = ` ${normalize(title)} `;
      const names = [row.title!, row.author!, ...identity.narrators];
      const namesMatch = names.every((name) => claim.includes(` ${normalize(name)} `));
      const languageMatch =
        identity.language === null || claim.includes(` ${normalize(identity.language)} `);
      const abridgementMatch =
        identity.abridged === null ||
        claim.includes(identity.abridged ? " abridged " : " unabridged ");
      return {
        ok: namesMatch && languageMatch && abridgementMatch,
        reason: "Audiobook title, author or Edition identity claims require review",
        evidence: {
          audiobookIdentity: {
            stage: "release-title-claim",
            editionId: id,
            namesMatch,
            languageMatch,
            abridgementMatch,
          },
        },
      };
    });
    await authorize(trx);
    return {
      policy,
      target,
      intent,
      matcher,
      desiredState,
      fingerprint: audiobookSearchDigest({
        identity,
        row,
        policy,
        ...(desiredState?.source === "desired" ? { desiredState } : {}),
      }),
    };
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}
