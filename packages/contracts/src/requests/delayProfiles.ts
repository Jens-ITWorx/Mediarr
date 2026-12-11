/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const revisionBody = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) });

/** Automatic tag rules: items using the quality profile count as carrying the tag for delay scope. */
export const tagProfileRulesBody = revisionBody.extend({
  rules: z
    .array(z.object({ tagId: z.number().int().positive(), qualityProfileId: z.string().min(1).max(64) }))
    .max(200),
});

/** ST040: media domains a delay profile can be scoped to (anime is a Series classification). */
export const DELAY_PROFILE_DOMAINS = [
  "movie",
  "series",
  "anime",
  "music",
  "book",
  "audiobook",
  "comic",
  "adult",
] as const;

/**
 * ST040 scope: omitted = keep the stored scope; null or [] = no restriction (applies everywhere).
 */
export const delayProfileScopeFields = z.object({
  mediaDomains: z.array(z.enum(DELAY_PROFILE_DOMAINS)).max(DELAY_PROFILE_DOMAINS.length).nullable().optional(),
  tagIds: z.array(z.number().int().positive()).max(100).nullable().optional(),
});

export const fields = z
  .object({
    name: z.string().trim().min(1).max(100),
    preferredProtocol: z.enum(["torrent", "usenet", "either"]),
    torrentDelayMinutes: z.number().int().min(0).max(10080),
    usenetDelayMinutes: z.number().int().min(0).max(10080),
    bypassAboveFormatScore: z.number().int().min(-1_000_000).max(1_000_000).nullable(),
    /** Radarr/Sonarr "Bypass if Highest Quality"; omitted on update keeps the stored value. */
    bypassIfHighestQuality: z.boolean().optional(),
  })
  .extend(delayProfileScopeFields.shape);

export const putStudioDelayProfilesActiveBodySchema = z.string().min(1);

export const postStudioDelayProfilesBodySchema = z.string().min(1).optional();
