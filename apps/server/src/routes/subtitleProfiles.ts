import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  fields,
  params,
  profile,
  postSubtitlesProfilesByIdCloneBodySchema,
  revisionSchema,
} from "@mediarr/contracts/requests/subtitleProfiles";
import { nowIso, sql, type Db, type LanguageProfilesTable } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";

type Profile = z.infer<typeof profile>;
const revision = (row: LanguageProfilesTable, nonce = "initial") =>
  createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.name,
        row.requirements,
        row.audio_exclusions,
        row.equivalences,
        row.created_at,
        nonce,
      ])
    )
    .digest("hex");

// Scores are bounded points, not percentages. Older profiles omitted the 0/70 defaults.
function decoded(row: LanguageProfilesTable) {
  const requirements = JSON.parse(row.requirements) as unknown;
  return {
    name: row.name,
    requirements: Array.isArray(requirements)
      ? requirements.map((item) =>
          item && typeof item === "object"
            ? {
                ...item,
                minScore: item.minScore === undefined ? 0 : item.minScore,
                cutoffScore: item.cutoffScore === undefined ? 70 : item.cutoffScore,
              }
            : item
        )
      : requirements,
    audioExclusions: JSON.parse(row.audio_exclusions) as unknown,
    equivalences: JSON.parse(row.equivalences) as unknown,
  };
}
const encode = (value: Profile) => ({
  name: value.name,
  requirements: JSON.stringify(value.requirements),
  audio_exclusions: JSON.stringify([...new Set(value.audioExclusions)]),
  equivalences: JSON.stringify(
    Object.fromEntries(
      Object.entries(value.equivalences).map(([key, values]) => [key, [...new Set(values)]])
    )
  ),
});

async function lock(db: Db) {
  const key = "subtitles.profile.write-lock";
  await db
    .insertInto("app_settings")
    .values({ key, value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  await db
    .updateTable("app_settings")
    .set({ value: sql.ref("value") })
    .where("key", "=", key)
    .execute();
}
async function current(db: Db, id: string, expected: string) {
  const row = await db
    .selectFrom("language_profiles")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.subtitle_profile_not_found_04d03ed2f0"),
      404
    );
  if (revision(row, await revisionNonce(db, id)) !== expected)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.subtitle_profile_changed_reload_before_d4679ba855"),
      409
    );
  return row;
}
const nonceKey = (id: string) => `subtitles.profile.revision:${id}`;
async function revisionNonce(db: Db, id: string) {
  return (
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", nonceKey(id))
        .executeTakeFirst()
    )?.value ?? "initial"
  );
}
async function advanceRevision(db: Db, id: string) {
  const value = randomUUID();
  await db
    .insertInto("app_settings")
    .values({ key: nonceKey(id), value, updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
    .execute();
  return value;
}

/** Profile organization only. Assignments remain stable; deletion requires separate reference protection. */
export function registerSubtitleProfileRoutes(app: FastifyInstance, db: Db): void {
  app.get("/subtitles/profiles", { schema: { tags: ["studio"] } }, async () => {
    const rows = await db
      .selectFrom("language_profiles")
      .selectAll()
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    const nonces = new Map(
      (
        await db
          .selectFrom("app_settings")
          .select(["key", "value"])
          .where("key", "like", "subtitles.profile.revision:%")
          .execute()
      ).map((row) => [row.key, row.value])
    );
    return {
      profiles: rows.map((row) => ({
        id: row.id,
        ...decoded(row),
        createdAt: row.created_at,
        revision: revision(row, nonces.get(nonceKey(row.id))),
        isDefault: row.created_at === rows[0]?.created_at,
      })),
    };
  });
  app.post(
    "/subtitles/profiles",
    { schema: { tags: ["studio"], body: profile } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as Profile;
      const row = await db.transaction().execute(async (trx) => {
        await lock(trx);
        const value = { id: randomUUID(), ...encode(body), created_at: nowIso() };
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "subtitle.profile.create",
          selection: [{ table: "language_profiles", ids: [value.id] }],
        });
        await trx.insertInto("language_profiles").values(value).execute();
        await finishPoint();
        return value;
      });
      reply.code(201);
      return { id: row.id, revision: revision(row) };
    }
  );
  app.put(
    "/subtitles/profiles/:id",
    {
      schema: {
        tags: ["studio"],
        params,
        body: z
          .object({ ...fields, expectedRevision: revisionSchema })
          .strict()
          .superRefine((value, ctx) => {
            const { expectedRevision: _revision, ...input } = value;
            const parsed = profile.safeParse(input);
            if (!parsed.success)
              for (const issue of parsed.error.issues)
                ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
          }),
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { expectedRevision, ...body } = req.body as Profile & { expectedRevision: string };
      return db.transaction().execute(async (trx) => {
        await lock(trx);
        const before = await current(trx, id, expectedRevision);
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "subtitle.profile.update",
          selection: [{ table: "language_profiles", ids: [id] }],
        });
        const after = { ...before, ...encode(body) };
        // Compare every raw policy field as well: other import writers do not use this route lock.
        const result = await trx
          .updateTable("language_profiles")
          .set(encode(body))
          .where("id", "=", id)
          .where("name", "=", before.name)
          .where("requirements", "=", before.requirements)
          .where("audio_exclusions", "=", before.audio_exclusions)
          .where("equivalences", "=", before.equivalences)
          .where("created_at", "=", before.created_at)
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) !== 1)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.subtitle_profile_changed_reload_before_dd70aba542"),
            409
          );
        const nonce = await advanceRevision(trx, id);
        await finishPoint();
        return { id, revision: revision(after, nonce) };
      });
    }
  );
  app.post(
    "/subtitles/profiles/:id/clone",
    {
      schema: {
        tags: ["studio"],
        params,
        body: postSubtitlesProfilesByIdCloneBodySchema,
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { name: string; expectedRevision: string };
      const cloned = await db.transaction().execute(async (trx) => {
        await lock(trx);
        const source = await current(trx, id, body.expectedRevision);
        const validated = profile.safeParse({ ...decoded(source), name: body.name });
        if (!validated.success)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.source_subtitle_profile_contains_invalid_194cb10c85"),
            400
          );
        const row = { id: randomUUID(), ...encode(validated.data), created_at: nowIso() };
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "subtitle.profile.clone",
          selection: [{ table: "language_profiles", ids: [row.id] }],
        });
        await trx.insertInto("language_profiles").values(row).execute();
        await finishPoint();
        return row;
      });
      reply.code(201);
      return { id: cloned.id, revision: revision(cloned) };
    }
  );
}
