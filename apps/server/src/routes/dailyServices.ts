import { randomUUID, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { AppConfig, SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { mediaServerConnectionPreviewBody } from "@mediarr/contracts/requests/integrations";
import {
  SUBTITLE_DEFAULT_DOMAINS,
  isPostgresDb,
  nowIso,
  readSubtitleDomainDefaults,
  sql,
  writeSubtitleDomainDefault,
  type Db,
} from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { requireAdmin } from "../plugins/auth.js";
import { createBackup, verifyBackup } from "../services/backup.js";
import { currentAdminDailyServices } from "../services/currentAdminDatabaseWrite.js";
import { NOTIFICATION_SECRET_KEY_RE, sealSettings } from "../services/secret-fields.js";
import type { Runtime } from "../services/runtime.js";

const connection = mediaServerConnectionPreviewBody.shape;
const body = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("plex"),
    url: connection.url,
    token: connection.token,
    pathMappings: z.array(connection.pathMapping.unwrap()).min(1).max(12)
      .refine((value) => new Set(value.map(({ mediarrPath }) => mediarrPath)).size === value.length &&
        new Set(value.map(({ serverPath }) => serverPath)).size === value.length),
  }),
  z.strictObject({
    kind: z.literal("subtitles"),
    languages: z.array(z.enum(["nl", "en"])).min(1).max(2).refine((value) => new Set(value).size === value.length),
    movieProvider: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("podnapisi"), enabled: z.boolean() }),
      z.strictObject({ kind: z.literal("opensubtitles"), apiKey: connection.token }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("ntfy"),
    url: connection.url.refine((value) => URL.canParse(value) && new URL(value).protocol === "https:"),
    topic: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    token: z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/),
    tlsCertificate: z.string().trim().max(8192)
      .regex(/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/)
      .optional(),
  }).refine(({ url, tlsCertificate }) => {
    if (!tlsCertificate) return true;
    try {
      const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
      const cert = new X509Certificate(tlsCertificate);
      return Boolean(isIP(host) ? cert.checkIP(host) : cert.checkHost(host));
    } catch {
      return false;
    }
  }),
]);
type Stage = z.infer<typeof body>;
const CONFIGURATION_LOCK = 184705281;

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

async function checkStage(trx: Db, stage: Stage) {
  switch (stage.kind) {
    case "plex": {
      if (await trx.selectFrom("integrations").select("id").where("kind", "=", "plex").executeTakeFirst())
        conflict("A Plex integration already exists.");
      const local = stage.pathMappings.map(({ mediarrPath }) => mediarrPath);
      const roots = await trx.selectFrom("root_folders").select("path")
        .where("domain", "in", ["movie", "series", "anime", "music"])
        .where("path", "in", local).execute();
      if (local.some((target) => !roots.some(({ path }) => path === target)))
        conflict("Every Plex mapping must address a registered video or music root.");
      return;
    }
    case "subtitles": {
      const providers = ["gestdown", stage.movieProvider.kind];
      const [profile, provider, defaults] = await Promise.all([
        trx.selectFrom("language_profiles").select("id").executeTakeFirst(),
        trx.selectFrom("subtitle_providers").select("id").where("kind", "in", providers).executeTakeFirst(),
        readSubtitleDomainDefaults(trx),
      ]);
      if (profile || provider || SUBTITLE_DEFAULT_DOMAINS.some((domain) => defaults[domain].state !== "unset"))
        conflict("A subtitle profile, default or selected provider already exists.");
      return;
    }
    case "ntfy":
      if (await trx.selectFrom("notification_targets").select("id").where("kind", "=", "ntfy").executeTakeFirst())
        conflict("An ntfy destination already exists.");
  }
}

async function stageConfiguration(trx: Db, stage: Stage, cipher: SecretBox) {
  const id = randomUUID();
  const now = nowIso();
  switch (stage.kind) {
    case "plex":
      await trx.insertInto("integrations").values({
        id, kind: "plex", name: "Plex", enabled: 1, last_health: null, last_health_at: null,
        settings: sealSettings({ url: stage.url, token: stage.token, pathMappings: stage.pathMappings }, cipher),
        created_at: now, updated_at: now,
      }).execute();
      break;
    case "subtitles": {
      const movieProvider = stage.movieProvider;
      const opensubtitles = movieProvider.kind === "opensubtitles";
      await trx.insertInto("subtitle_providers").values([
        { id: randomUUID(), kind: "gestdown", name: "Gestdown", settings: "{}", enabled: 1, priority: 10, created_at: now },
        {
          id: randomUUID(), kind: movieProvider.kind, name: opensubtitles ? "OpenSubtitles" : "Podnapisi",
          settings: opensubtitles ? sealSettings({ apiKey: movieProvider.apiKey }, cipher) : "{}",
          enabled: opensubtitles || movieProvider.enabled ? 1 : 0, priority: 20, created_at: now,
        },
      ]).execute();
      await trx.insertInto("language_profiles").values({
        id, name: stage.languages.map((language) => language === "nl" ? "Nederlands" : "English").join(" + "),
        requirements: JSON.stringify(stage.languages.map((language) => ({
          language, forced: "no", hearingImpaired: "no", minScore: 0, cutoffScore: 70,
        }))),
        audio_exclusions: "[]", equivalences: "{}", created_at: now,
      }).execute();
      for (const domain of SUBTITLE_DEFAULT_DOMAINS)
        await writeSubtitleDomainDefault(trx, domain, id, { expected: null });
      break;
    }
    case "ntfy":
      await trx.insertInto("notification_targets").values({
        id, kind: "ntfy", name: "Mediarr", enabled: 1,
        settings: sealSettings({
          url: stage.url, topic: stage.topic, authorizationHeader: `Bearer ${stage.token}`,
          ...(stage.tlsCertificate ? { tlsCertificate: stage.tlsCertificate } : {}),
        }, cipher, NOTIFICATION_SECRET_KEY_RE),
        events: '["*"]',
        health: "unknown", last_success_at: null, last_failure_at: null, last_error: null,
        consecutive_failures: 0, created_at: now, updated_at: now,
      }).execute();
      await trx.insertInto("notification_rules").values({
        id: randomUUID(), target_id: id, name: "Mediarr", enabled: 1, priority: 100,
        event_classes: JSON.stringify(["IMPORT_COMPLETED", "BACKUP_FAILED", "STORAGE_WARNING", "ATTENTION_REQUIRED"]),
        min_severity: "info", domains: "[]", user_id: null, quiet_hours: null, quiet_hours_bypass_critical: 1,
        group_window_seconds: 300, digest: 0, created_at: now, updated_at: now,
      }).execute();
      break;
  }
  return id;
}

export function registerDailyServices(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "dataDir" | "database">
) {
  app.post("/migration/daily-services", { schema: { body, tags: ["migration"] } }, async (req, reply) => {
    const actor = requireAdmin(req);
    const cipher = runtime.secretBox;
    const stage = req.body as Stage;
    const authorize = currentAdminDailyServices(req, runtime);
    if (!cipher) throw new AppError(ErrorCode.INTERNAL, "A deployment key is required to stage daily services.", 503);
    const check = async (trx: Db) => {
      await authorize(trx);
      if (isPostgresDb(trx)) await sql`select pg_advisory_xact_lock(${CONFIGURATION_LOCK})`.execute(trx);
      await checkStage(trx, stage);
    };
    await db.transaction().execute(check);
    await runtime.effectBroker.require("FILESYSTEM_WRITE", "migration.arr.backup");
    const backup = await createBackup(db, config);
    if (!(await verifyBackup(config, backup.name)).ok) conflict("The configuration backup could not be verified.");
    const id = await db.transaction().execute(async (trx) => {
      await check(trx);
      const id = await stageConfiguration(trx, stage, cipher);
      await authorize(trx);
      await new EventLog(trx).append("migration.daily_services.prepared", {
        correlationId: req.id, payload: { kind: stage.kind, id, actorUserId: actor.id, backup: backup.name },
      });
      return id;
    });
    return reply.code(201).send({ kind: stage.kind, id, backup: backup.name });
  });
}
