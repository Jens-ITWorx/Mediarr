import { applicationMessage } from "@mediarr/contracts/api-messages";
import { beginConfigRestorePoint } from "./configRestorePoints.js";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  BookIsbnWriteError,
  isPostgresDb,
  lockBookIsbnWrite,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import { assertCapability } from "@mediarr/effects";
import { EventLog } from "@mediarr/jobs";
import { NamingEngine } from "@mediarr/naming";
import type { Runtime } from "./runtime.js";

export const bookNamingKeySchema = z.enum(["authorFolder", "bookFile"]);
export const bookNamingTemplateSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (value) =>
      !!value.trim() &&
      Buffer.byteLength(value, "utf8") <= 4000 &&
      !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
      NamingEngine.validate(value, "book").valid
  );
const inputSchema = z
  .object({
    key: bookNamingKeySchema,
    template: bookNamingTemplateSchema,
    actorUserId: z.string().uuid(),
    correlationId: z.string().min(1).max(256),
  })
  .strict();
type NamingRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;

async function authority(
  db: Db,
  runtime: NamingRuntime,
  actor: string,
  session: (trx: Db) => Promise<void>
) {
  const verify = async () => {
    await session(db);
    let user = db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actor)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (isPostgresDb(db)) user = user.forShare().noWait();
    if (!(await user.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.current_administrator_access_is_required_4a10e2a8c8"), 403);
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
          applicationMessage("apiMessage.book_naming_changes_are_currently_e114372359"),
          503
        );
    }
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "books.naming.save");
  if (!grant)
    throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.book_naming_changes_are_currently_e114372359"), 503);
  assertCapability(grant, "DB_MUTATE", "books.naming.save");
  await verify();
}

export async function saveBookNamingTemplate(
  db: Db,
  runtime: NamingRuntime,
  input: z.infer<typeof inputSchema>,
  session: (trx: Db) => Promise<void>
): Promise<{ ok: true }> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_book_naming_template_ff9e0470ee"), 400);
  const value = parsed.data;
  const event = await db
    .transaction()
    .execute(async (trx) => {
      // The same first lock fences the final Book import attachment against a settings change.
      await lockBookIsbnWrite(trx);
      await authority(trx, runtime, value.actorUserId, session);
      const finishPoint = await beginConfigRestorePoint(trx, { operation: "books.naming.changed", selection: [{ table: "app_settings", ids: [`naming.${value.key}`] }] });
      await trx
        .insertInto("app_settings")
        .values({
          key: `naming.${value.key}`,
          value: value.template,
          updated_at: nowIso(),
        })
        .onConflict((oc) =>
          oc.column("key").doUpdateSet({ value: value.template, updated_at: nowIso() })
        )
        .execute();
      await authority(trx, runtime, value.actorUserId, session);
      await finishPoint();
      const audit = await new EventLog(trx).append("books.naming.changed", {
        resourceRef: "configuration:book-naming",
        correlationId: value.correlationId,
        payload: { key: value.key, actorUserId: value.actorUserId },
      });
      await authority(trx, runtime, value.actorUserId, session);
      return audit;
    })
    .catch((error: unknown) => {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (
        error instanceof BookIsbnWriteError ||
        [
          "SQLITE_BUSY",
          "SQLITE_BUSY_SNAPSHOT",
          "SQLITE_LOCKED",
          "55P03",
          "40001",
          "40P01",
        ].includes(code)
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.book_naming_settings_are_busy_d9f79e791b"),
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
