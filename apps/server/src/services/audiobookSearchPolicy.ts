import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, type Db } from "@mediarr/database";
import {
  QUALITIES,
  validateDesiredFormats,
  validateSizeLimit,
  type DecisionPolicy,
} from "@mediarr/release-engine";
import { readAudioProfilePolicy } from "./audioProfilePolicy.js";
import { loadPolicyById } from "./policy.js";

const invalidPolicy = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.audiobook_search_requires_a_valid_42a4d75af4"),
    409
  );

function validateSharedPolicy(policy: DecisionPolicy): void {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const qualities = new Set<string>(QUALITIES);
  if (
    !Array.isArray(policy.allowedQualities) ||
    !policy.allowedQualities.every((quality) => qualities.has(quality)) ||
    !qualities.has(policy.cutoff) ||
    !Number.isFinite(policy.minFormatScore) ||
    (policy.cutoffFormatScore !== null && !Number.isFinite(policy.cutoffFormatScore)) ||
    !record(policy.formatScores) ||
    Object.values(policy.formatScores).some(
      (score) => typeof score !== "number" || !Number.isFinite(score)
    ) ||
    !record(policy.sizeLimits) ||
    !["torrent", "usenet", "either"].includes(policy.delay.preferredProtocol) ||
    [policy.delay.torrentDelayMinutes, policy.delay.usenetDelayMinutes].some(
      (minutes) => !Number.isFinite(minutes) || minutes < 0
    ) ||
    (policy.delay.bypassAboveFormatScore !== null &&
      !Number.isFinite(policy.delay.bypassAboveFormatScore))
  )
    throw invalidPolicy();
  for (const limit of Object.values(policy.sizeLimits)) validateSizeLimit(limit);
  for (const id of Object.keys(policy.formatScores))
    if (!policy.formats.some((format) => format.id === id)) throw invalidPolicy();
  validateDesiredFormats(policy.formats);
}

/** Read one policy snapshot and release it before any provider I/O. */
export async function loadAudiobookSearchPolicy(
  db: Db,
  profileId?: string | null
): Promise<DecisionPolicy> {
  const read = async (transaction: Db): Promise<DecisionPolicy> => {
    try {
      const policy = await loadPolicyById(transaction, profileId);
      const row = await transaction
        .selectFrom("quality_profiles")
        .select("audio_policy")
        .where("id", "=", policy.profileId)
        .executeTakeFirstOrThrow();
      const audio = readAudioProfilePolicy(row.audio_policy);
      if (audio.invalid || audio.policy === null) throw invalidPolicy();
      validateSharedPolicy(policy);
      return { ...policy, audioPolicy: audio.policy };
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.NOT_FOUND) throw error;
      throw invalidPolicy();
    }
  };
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw invalidPolicy();
    return read(db);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}
