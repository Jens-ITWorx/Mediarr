import { applicationMessage } from "@mediarr/contracts/api-messages";
import { beginConfigRestorePoint } from "./configRestorePoints.js";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog } from "@mediarr/jobs";
import { NamingEngine } from "@mediarr/naming";
import type { Runtime } from "./runtime.js";

export const musicNamingKeySchema = z.enum(["artistFolder", "albumFolder", "trackFile", "multiDiscTrackFile"]);
export const musicNamingTemplateSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value));
type NamingRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;
const inputSchema = z
  .object({
    key: musicNamingKeySchema,
    template: musicNamingTemplateSchema.refine(
      (value) => NamingEngine.validate(value, "music").valid
    ),
    actorUserId: z.string().uuid(),
    correlationId: z.string().min(1).max(256),
  })
  .strict();

async function authority(db: Db, runtime: NamingRuntime, actor: string) {
  const verify = async () => {
    let query = db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actor)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (isPostgresDb(db)) query = query.forShare().noWait();
    if (!(await query.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    const bytes = isPostgresDb(db) ? sql`octet_length(value)` : sql`length(cast(value as blob))`;
    let modes = db
      .selectFrom("app_settings")
      .select([
        "key",
        sql<string | null>`case when ${bytes} <= 32 then value else null end`.as("value"),
      ])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (isPostgresDb(db)) modes = modes.forShare().noWait();
    for (const setting of await modes.execute()) {
      if (
        (setting.key === "runtime.denyAllSideEffects" && setting.value !== "0") ||
        (setting.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(setting.value ?? ""))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.music_naming_changes_are_currently_7d1a3baa87"),
          503
        );
    }
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "music.naming.save");
  if (!grant)
    throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.music_naming_changes_are_currently_7d1a3baa87"), 503);
  assertCapability(grant, "DB_MUTATE", "music.naming.save");
  await verify();
}

export async function saveMusicNamingTemplate(
  db: Db,
  runtime: NamingRuntime,
  input: z.infer<typeof inputSchema>
): Promise<{ ok: true }> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_naming_template_4947f8c6ad"), 400);
  const value = parsed.data;
  const event = await withRepresentationWrite(db, async (trx) => {
    await authority(trx, runtime, value.actorUserId);
    const finishPoint = await beginConfigRestorePoint(trx, { operation: "music.naming.changed", selection: [{ table: "app_settings", ids: [`naming.${value.key}`] }] });
    await trx
      .insertInto("app_settings")
      .values({ key: `naming.${value.key}`, value: value.template, updated_at: nowIso() })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet({ value: value.template, updated_at: nowIso() })
      )
      .execute();
    await authority(trx, runtime, value.actorUserId);
    await finishPoint();
    const audit = await new EventLog(trx).append("music.naming.changed", {
      resourceRef: "configuration:music-naming",
      correlationId: value.correlationId,
      payload: { key: value.key, actorUserId: value.actorUserId },
    });
    await authority(trx, runtime, value.actorUserId);
    return audit;
  }).catch((error: unknown) => {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (
      ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "55P03", "40001", "40P01"].includes(
        code
      )
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.music_naming_settings_are_busy_4306fae4c2"),
        409
      );
    throw error;
  });
  try {
    await runtime.events.publishCommitted(event);
  } catch {
    /* The committed save remains valid. */
  }
  return { ok: true };
}
