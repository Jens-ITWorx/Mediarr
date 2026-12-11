import { z } from "zod";
const revision = z.string().regex(/^[a-f0-9]{64}$/),
  date = z.iso.datetime(),
  count = z.number().int().nonnegative().safe();
const publication = z
  .object({
    configRevision: revision,
    attemptedAt: date,
    state: z.enum(["acknowledged", "unknown"]),
    acknowledgedAt: date.nullable(),
  })
  .strict();
const settings = z
  .object({
    revision,
    enabled: z.boolean(),
    host: z.string().max(253),
    port: z.number().int().min(1).max(65535),
    tls: z.boolean(),
    username: z.string().max(128).nullable(),
    passwordConfigured: z.boolean(),
    deviceId: z
      .string()
      .regex(/^mediarr_[a-f0-9]{32}$/)
      .nullable(),
    lastPublication: publication.nullable(),
  })
  .strict();
export type HomeAssistantMqttSettings = z.infer<typeof settings>;
export function readHomeAssistantMqtt(input: unknown): HomeAssistantMqttSettings | null {
  const p = settings.safeParse(input);
  if (!p.success) return null;
  const v = p.data;
  if (
    (v.enabled && (!v.deviceId || !v.host)) ||
    (v.deviceId !== null && !/^[a-z0-9.:-]{1,253}$/i.test(v.host)) ||
    (v.deviceId === null && (v.host !== "" || v.username !== null || v.passwordConfigured)) ||
    (v.lastPublication &&
      (v.lastPublication.state === "acknowledged") !== (v.lastPublication.acknowledgedAt !== null))
  )
    return null;
  return v;
}
export const mqttSensorsSchema = z
  .object({
    sensors: z
      .object({
        activeDownloads: count.nullable(),
        freeSpaceBytes: count.nullable(),
        attention: count.nullable(),
        newTitlesToday: count.nullable(),
      })
      .strict(),
    observedAt: date,
    freeSpacePolicy: z.literal("minimum-current-root"),
    newTitlesDay: z.literal("UTC"),
    stateExpirySeconds: z.literal(180),
  })
  .strict();
export type HomeAssistantMqttSensors = z.infer<typeof mqttSensorsSchema>;
export function readMqttSensors(input: unknown): HomeAssistantMqttSensors | null {
  const p = mqttSensorsSchema.safeParse(input);
  return p.success ? p.data : null;
}
export interface MqttDraft {
  enabled: boolean;
  host: string;
  port: string;
  tls: boolean;
  username: string;
}
export function mqttFields(value: HomeAssistantMqttSettings): MqttDraft {
  return {
    enabled: value.enabled,
    host: value.host,
    port: String(value.port),
    tls: value.tls,
    username: value.username ?? "",
  };
}
export function mqttConnectionChanged(saved: HomeAssistantMqttSettings, draft: MqttDraft): boolean {
  return (
    saved.host !== draft.host.trim() ||
    saved.port !== Number(draft.port) ||
    saved.tls !== draft.tls ||
    saved.username !== (draft.username || null)
  );
}
/** Secret-bearing request is used once from a private component ref, never mutation variables. */
export function mqttSettingsRequest(
  saved: HomeAssistantMqttSettings,
  draft: MqttDraft,
  password: string,
  clearPassword: boolean
) {
  const host = draft.host.trim(),
    port = Number(draft.port),
    username = draft.username || null;
  if (
    !/^[a-z0-9.:-]{1,253}$/i.test(host) ||
    !/^\d+$/.test(draft.port) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    draft.username.length > 128 ||
    password.length > 1024 ||
    (clearPassword && password !== "") ||
    (password !== "" && username === null) ||
    (saved.passwordConfigured && username === null && !clearPassword && password === "")
  )
    return null;
  if (
    saved.passwordConfigured &&
    mqttConnectionChanged(saved, draft) &&
    !clearPassword &&
    password === ""
  )
    return null;
  return {
    expectedRevision: saved.revision,
    enabled: draft.enabled,
    host,
    port,
    tls: draft.tls,
    username,
    ...(clearPassword ? { password: "" } : password !== "" ? { password } : {}),
  };
}
export const mqttSavedAckSchema = z.object({ ok: z.literal(true), revision }).strict();
