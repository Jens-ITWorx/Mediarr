import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  nowIso,
  readSubtitleDomainDefault,
  subtitleAssignmentRef,
  type Db,
} from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Owner request 2026-12-17: choose the subtitle profile of one movie or series. The choice is stored
 * as a per-title assignment with source "manual", which comes before the version's profile and the
 * domain default, and which a kept Bazarr source never overwrites ("Mediarr wins").
 */
export const SUBTITLE_ASSIGNMENT_SOURCE_MANUAL = "manual";

const params = z
  .object({ kind: z.enum(["movie", "series"]), id: z.string().min(1).max(128) })
  .strict();
const putBody = z
  .object({
    profileId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/)
      .nullable(),
  })
  .strict();

export interface SubtitleItemProfileView {
  kind: "movie" | "series";
  id: string;
  /** The title's own choice, or null when it follows its version or the default. */
  assignment: { profileId: string; name: string; source: string } | null;
  /** What applies without a per-title choice, when the version names no subtitle profile. */
  domainDefault: { profileId: string; name: string } | null;
  profiles: { id: string; name: string }[];
}

async function titleExists(db: Db, kind: "movie" | "series", id: string): Promise<boolean> {
  const row =
    kind === "movie"
      ? await db
          .selectFrom("movies")
          .select("identity_id")
          .where("identity_id", "=", id)
          .executeTakeFirst()
      : await db
          .selectFrom("series")
          .select("identity_id")
          .where("identity_id", "=", id)
          .executeTakeFirst();
  return Boolean(row);
}

export async function readSubtitleItemProfileView(
  db: Db,
  kind: "movie" | "series",
  id: string
): Promise<SubtitleItemProfileView> {
  if (!(await titleExists(db, kind, id)))
    throw new AppError(ErrorCode.NOT_FOUND, "Title not found", 404);
  const profiles = await db
    .selectFrom("language_profiles")
    .select(["id", "name"])
    .orderBy("name")
    .orderBy("id")
    .execute();
  const nameOf = new Map(profiles.map((profile) => [profile.id, profile.name]));
  const row = await db
    .selectFrom("subtitle_profile_assignments")
    .select(["language_profile_id", "source"])
    .where("resource_ref", "=", subtitleAssignmentRef(kind, id))
    .executeTakeFirst();
  const configured = await readSubtitleDomainDefault(db, kind);
  return {
    kind,
    id,
    assignment:
      row && nameOf.has(row.language_profile_id)
        ? {
            profileId: row.language_profile_id,
            name: nameOf.get(row.language_profile_id)!,
            source: row.source,
          }
        : null,
    domainDefault:
      configured.state === "set" && nameOf.has(configured.profileId)
        ? { profileId: configured.profileId, name: nameOf.get(configured.profileId)! }
        : null,
    profiles,
  };
}

export function registerSubtitleItemProfileRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  app.get(
    "/library/:kind/:id/subtitle-profile",
    { schema: { params, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const { kind, id } = req.params as z.infer<typeof params>;
      return readSubtitleItemProfileView(db, kind, id);
    }
  );

  app.put(
    "/library/:kind/:id/subtitle-profile",
    { schema: { params, body: putBody, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const { kind, id } = req.params as z.infer<typeof params>;
      const { profileId } = req.body as z.infer<typeof putBody>;
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "subtitles.item-profile")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            "Settings changes are switched off right now (Observe).",
            503
          );
        if (!(await titleExists(trx, kind, id)))
          throw new AppError(ErrorCode.NOT_FOUND, "Title not found", 404);
        const ref = subtitleAssignmentRef(kind, id);
        if (profileId === null) {
          await trx
            .deleteFrom("subtitle_profile_assignments")
            .where("resource_ref", "=", ref)
            .execute();
          return;
        }
        const profile = await trx
          .selectFrom("language_profiles")
          .select("id")
          .where("id", "=", profileId)
          .executeTakeFirst();
        if (!profile)
          throw new AppError(ErrorCode.NOT_FOUND, "Subtitle language profile not found", 404);
        const now = nowIso();
        await trx
          .insertInto("subtitle_profile_assignments")
          .values({
            resource_ref: ref,
            language_profile_id: profileId,
            source: SUBTITLE_ASSIGNMENT_SOURCE_MANUAL,
            updated_at: now,
          })
          .onConflict((conflict) =>
            conflict.column("resource_ref").doUpdateSet({
              language_profile_id: profileId,
              source: SUBTITLE_ASSIGNMENT_SOURCE_MANUAL,
              updated_at: now,
            })
          )
          .execute();
      });
      return readSubtitleItemProfileView(db, kind, id);
    }
  );
}
