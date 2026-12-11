import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  SUBTITLE_DEFAULT_DOMAINS,
  SubtitleDefaultError,
  readSubtitleDomainDefaults,
  selectFirstLanguageProfile,
  writeSubtitleDomainDefault,
  type Db,
  type SubtitleDefaultDomain,
  type SubtitleDomainDefault,
} from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";

const domainParams = z.object({ domain: z.enum(SUBTITLE_DEFAULT_DOMAINS) }).strict();
const profileIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);
const putBody = z
  .object({
    profileId: profileIdSchema.nullable(),
    /** The default the operator reviewed; a different current value refuses with 409. */
    expectedProfileId: profileIdSchema.nullable().optional(),
  })
  .strict();

export type SubtitleDomainDefaultView = {
  domain: SubtitleDefaultDomain;
  configured: SubtitleDomainDefault;
  /** What actually applies when a slot names no profile. `invalid` is never replaced. */
  effective:
    | { source: "domain"; profileId: string; profileName: string }
    | { source: "first"; profileId: string; profileName: string }
    | { source: "invalid"; profileId: string | null }
    | { source: "none" };
};

export async function readSubtitleDomainDefaultViews(db: Db): Promise<{
  domains: SubtitleDomainDefaultView[];
  fallback: { profileId: string; profileName: string } | null;
}> {
  const [configured, first] = await Promise.all([
    readSubtitleDomainDefaults(db),
    selectFirstLanguageProfile(db),
  ]);
  const fallback = first ? { profileId: first.id, profileName: first.name } : null;
  return {
    fallback,
    domains: SUBTITLE_DEFAULT_DOMAINS.map((domain) => {
      const value = configured[domain];
      const effective: SubtitleDomainDefaultView["effective"] =
        value.state === "set"
          ? { source: "domain", profileId: value.profileId, profileName: value.profileName }
          : value.state === "invalid"
            ? { source: "invalid", profileId: value.profileId }
            : fallback
              ? { source: "first", ...fallback }
              : { source: "none" };
      return { domain, configured: value, effective };
    }),
  };
}

/** ST072 — per-domain default subtitle profile. Reads for any session; writes admin + mutation guard. */
export function registerSubtitleDomainDefaultRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  app.get("/subtitles/domain-defaults", { schema: { tags: ["studio"] } }, async () =>
    readSubtitleDomainDefaultViews(db)
  );
  app.put(
    "/subtitles/domain-defaults/:domain",
    { schema: { tags: ["studio"], params: domainParams, body: putBody } },
    async (req) => {
      requireAdmin(req);
      const { domain } = req.params as z.infer<typeof domainParams>;
      const { profileId, expectedProfileId } = req.body as z.infer<typeof putBody>;
      try {
        await db.transaction().execute(async (trx) => {
          if (!(await runtime.authorizeDatabaseMutation(trx, "subtitles.domain-default")))
            throw new AppError(
              ErrorCode.EFFECT_DENIED,
              applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
              503
            );
          const finishPoint = await beginConfigRestorePoint(trx, {
            operation: "subtitle.profile.default",
            selection: [{ table: "app_settings", ids: [`subtitles.defaultProfile.${domain}`] }],
          });
          await writeSubtitleDomainDefault(
            trx,
            domain,
            profileId,
            expectedProfileId === undefined ? {} : { expected: expectedProfileId }
          );
          await finishPoint();
        });
      } catch (error) {
        if (error instanceof SubtitleDefaultError)
          throw error.code === "profile-missing"
            ? new AppError(
                ErrorCode.NOT_FOUND,
                applicationMessage("apiMessage.subtitle_language_profile_not_found_f06905201f"),
                404
              )
            : new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw error;
      }
      return readSubtitleDomainDefaultViews(db);
    }
  );
}
