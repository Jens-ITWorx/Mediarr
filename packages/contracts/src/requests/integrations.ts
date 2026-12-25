/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const webhookPayloadSchema = z
  .object({
    notification_type: z.string().max(160).nullable().optional(),
    NotificationType: z.string().max(160).nullable().optional(),
    subject: z.string().max(1024).nullable().optional(),
    Name: z.string().max(1024).nullable().optional(),
    event: z.string().max(160).nullable().optional(),
    Event: z.string().max(160).nullable().optional(),
  })
  .strip();

export const postWebhooksBySourceParamsSchema = z.object({
  source: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-zA-Z0-9_-]+$/),
});

export const putIntegrationsByIdParamsSchema = z.object({ id: z.string() });

export const putNotificationsTargetsByIdBodySchema = z.object({
  name: z.string().min(1).max(80).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  events: z.array(z.string()).min(1).optional(),
  enabled: z.boolean().optional(),
});

export const postIntegrationsBodySchema_e4a2 = z.boolean().default(true);

export const postNotificationsTargetsBodySchema = z.array(z.string()).min(1).default(["*"]);

export const postIntegrationsBodySchema_e78d = z.record(z.string(), z.unknown());

export const postIntegrationsBodySchema = z.string().min(1).max(80);

const mediaServerPrefix = z.string().trim().min(1).max(1024)
  .refine((value) => /^(?:\/|[a-z]:[\\/])/i.test(value) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)|\p{Cc}/u.test(value));

export const mediaServerConnectionPreviewBody = z.strictObject({
  kind: z.enum(["plex", "jellyfin", "emby"]),
  url: z.string().trim().max(2048).url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }),
  token: z.string().trim().min(1).max(1024).regex(/^[!-~]+$/),
  pathMapping: z.strictObject({ serverPath: mediaServerPrefix, mediarrPath: mediaServerPrefix }).optional(),
});

export const postIntegrationsByIdRefreshBodySchema = z.object({
  paths: z.array(z.string()).default([]),
});

export const postIntegrationsByIdMediaServerDriftRefreshBodySchema = z
  .object({ paths: z.array(z.string().min(1).max(4096)).min(1).max(50) })
  .strict();

export const getIntegrationsByIdMediaServerDriftQuerySchema = z.object({
  kind: z.enum(["movie", "episode"]).default("movie"),
});

export const putIntegrationsByIdBodySchema = z.object({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  name: z.string().min(1).max(80).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  /** slskd: take the key an administrator prepared on the server for this address */
  preparedAccount: z.literal(true).optional(),
});
