import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  parseOffsiteBackupEnvironment,
  type AppConfig,
  type OffsiteBackupConfig,
  type SecretBox,
} from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { z } from "zod";

export const OFFSITE_SETTINGS_KEY = "backup.offsite.settings";
export const offsiteSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  endpoint: z.string().max(2048),
  bucket: z.string().max(63),
  region: z.string().max(32),
  prefix: z.string().max(512),
  addressing: z.enum(["path", "virtual"]),
  allowHttp: z.boolean(),
  accessKeyId: z.string().max(128).optional(),
  secretAccessKey: z.string().max(256).optional(),
  passphrase: z.string().max(1024).optional(),
});
type Settings = z.infer<typeof offsiteSettingsSchema>;
type PublicSettings = Omit<Settings, "accessKeyId" | "secretAccessKey" | "passphrase">;
type Stored = PublicSettings & { credentials: string };
type Secrets = { accessKeyId: string; secretAccessKey: string; passphrase: string };

const unavailable = () =>
  new AppError(
    ErrorCode.CONFLICT,
    "Offsite backup credentials are unavailable. Check the encryption key or save the target again.",
    409
  );
const managed = () =>
  new AppError(
    ErrorCode.CONFLICT,
    "This offsite target is managed by the deployment environment.",
    409
  );

function validate(input: Settings): OffsiteBackupConfig | null {
  if (!input.enabled) return null;
  try {
    return parseOffsiteBackupEnvironment({
      MEDIARR_OFFSITE_S3_ENDPOINT: input.endpoint,
      MEDIARR_OFFSITE_S3_BUCKET: input.bucket,
      MEDIARR_OFFSITE_S3_REGION: input.region,
      MEDIARR_OFFSITE_S3_PREFIX: input.prefix,
      MEDIARR_OFFSITE_S3_ADDRESSING: input.addressing,
      MEDIARR_OFFSITE_S3_ALLOW_HTTP: input.allowHttp ? "1" : "0",
      MEDIARR_OFFSITE_S3_ACCESS_KEY_ID: input.accessKeyId,
      MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY: input.secretAccessKey,
      MEDIARR_OFFSITE_PASSPHRASE: input.passphrase,
    });
  } catch {
    // Zod errors can include submitted credential values. Never expose them.
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      "Invalid offsite target. Check the S3 endpoint, bucket, region, prefix and credentials; the encryption passphrase requires at least 16 characters.",
      422
    );
  }
}

async function stored(db: Db, knownRow?: { value: string } | null): Promise<Stored | null> {
  const row =
    knownRow === undefined
      ? await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", OFFSITE_SETTINGS_KEY)
          .executeTakeFirst()
      : knownRow;
  if (!row) return null;
  try {
    const value: unknown = JSON.parse(row.value);
    const parsed = offsiteSettingsSchema
      .omit({ accessKeyId: true, secretAccessKey: true, passphrase: true })
      .extend({ credentials: z.string() })
      .strict()
      .safeParse(value);
    if (parsed.success) return parsed.data;
  } catch {
    /* fail closed, never silently fall back to an older target */
  }
  throw unavailable();
}

function secrets(value: Stored, box: SecretBox | undefined): Secrets {
  if (!box || !box.isEncrypted(value.credentials)) throw unavailable();
  try {
    return z
      .strictObject({
        accessKeyId: z.string(),
        secretAccessKey: z.string(),
        passphrase: z.string(),
      })
      .parse(JSON.parse(box.decrypt(value.credentials)));
  } catch {
    throw unavailable();
  }
}

/** Environment ownership is explicit; runtime jobs and manual uploads resolve the same current target. */
export async function resolveOffsiteBackupSettings(
  db: Db,
  config: Pick<AppConfig, "offsiteBackup">,
  box?: SecretBox
): Promise<OffsiteBackupConfig | null> {
  if (config.offsiteBackup) return config.offsiteBackup;
  const value = await stored(db);
  return !value?.enabled ? null : validate({ ...value, ...secrets(value, box) });
}

export async function readOffsiteBackupSettings(
  db: Db,
  config: Pick<AppConfig, "offsiteBackup">,
  box?: SecretBox
) {
  const env = config.offsiteBackup;
  let unavailable = false;
  const value = env
    ? null
    : await stored(db).catch(() => {
        unavailable = true;
        return null;
      });
  const target = env
    ? {
        enabled: true,
        endpoint: env.endpoint,
        bucket: env.bucket,
        region: env.region,
        prefix: env.prefix,
        addressing: env.addressing,
        allowHttp: new URL(env.endpoint).protocol === "http:",
      }
    : value;
  return {
    source: env ? ("environment" as const) : ("interface" as const),
    editable: !env && Boolean(box),
    keyAvailable: Boolean(box),
    unavailable,
    settings: target
      ? {
          enabled: target.enabled,
          endpoint: target.endpoint,
          bucket: target.bucket,
          region: target.region,
          prefix: target.prefix,
          addressing: target.addressing,
          allowHttp: target.allowHttp,
        }
      : {
          enabled: false,
          endpoint: "",
          bucket: "",
          region: "us-east-1",
          prefix: "mediarr/",
          addressing: "path" as const,
          allowHttp: false,
        },
    credentialsPresent: Boolean(env || value?.credentials),
  };
}

export async function saveOffsiteBackupSettings(
  db: Db,
  config: Pick<AppConfig, "offsiteBackup">,
  box: SecretBox | undefined,
  input: Settings,
  authorize?: (transaction: Db) => Promise<void>
) {
  if (config.offsiteBackup) throw managed();
  if (!box) throw unavailable();
  const replacing = Boolean(input.accessKeyId && input.secretAccessKey && input.passphrase);
  const priorRow = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", OFFSITE_SETTINGS_KEY)
    .executeTakeFirst();
  const prior = await stored(db, priorRow ?? null).catch((error) => {
    if (!input.enabled || replacing) return null;
    throw error;
  });
  const retained = prior && input.enabled && !replacing ? secrets(prior, box) : null;
  const merged: Settings = {
    ...input,
    accessKeyId: input.accessKeyId || retained?.accessKeyId,
    secretAccessKey: input.secretAccessKey || retained?.secretAccessKey,
    passphrase: input.passphrase || retained?.passphrase,
  };
  validate(merged);
  const { accessKeyId, secretAccessKey, passphrase, ...publicSettings } = merged;
  const value = JSON.stringify({
    ...publicSettings,
    credentials:
      !input.enabled && prior
        ? prior.credentials
        : box.encrypt(
            JSON.stringify({
              accessKeyId: accessKeyId ?? "",
              secretAccessKey: secretAccessKey ?? "",
              passphrase: passphrase ?? "",
            })
          ),
  });
  const saved = await db.transaction().execute(async (trx) => {
    await authorize?.(trx);
    return priorRow
      ? await trx
          .updateTable("app_settings")
          .set({ value, updated_at: nowIso() })
          .where("key", "=", OFFSITE_SETTINGS_KEY)
          .where("value", "=", priorRow.value)
          .returning("key")
          .executeTakeFirst()
      : await trx
          .insertInto("app_settings")
          .values({ key: OFFSITE_SETTINGS_KEY, value, updated_at: nowIso() })
          .onConflict((c) => c.column("key").doNothing())
          .returning("key")
          .executeTakeFirst();
  });
  if (!saved)
    throw new AppError(
      ErrorCode.CONFLICT,
      "Offsite settings changed while saving. Reload and try again.",
      409
    );
  return readOffsiteBackupSettings(db, config, box);
}
