import { t } from "../i18n/messages.js";

/** Notification providers with a create/edit form (web push targets are created from the browser). */
export type NotificationKind = "webhook" | "discord" | "slack" | "telegram" | "pushover" | "gotify" | "ntfy" | "smtp" | "arr-webhook" | "notifiarr" | "apprise" | "custom-script" | "pushbullet" | "join" | "signal";

export interface NotificationField {
  key: string;
  label: string;
  type?: "text" | "password" | "url" | "number" | "email";
  placeholder?: string;
  required?: boolean;
  /** a fixed choice instead of free text; the first option is the default */
  options?: readonly { value: string; label: string }[];
}

/** Which *arr app's shapes a Sonarr/Radarr-style target speaks. */
const ARR_APP_FIELD: NotificationField = {
  key: "app",
  get label() { return t("integrationsPage.arrApp"); },
  get options() {
    return [
      { value: "auto", label: t("integrationsPage.arrAppAuto") },
      { value: "sonarr", label: "Sonarr" },
      { value: "radarr", label: "Radarr" },
    ];
  },
};

export const NOTIFICATION_FIELDS: Record<NotificationKind, readonly NotificationField[]> = {
  webhook: [
    { key: "url", get label() { return t("integrationsPage.webhookUrl"); }, type: "url", required: true, placeholder: "https://…" },
    { key: "authorizationHeader", get label() { return t("integrationsPage.authorizationHeader"); }, type: "password", get placeholder() { return t("integrationsPage.optionalEGBearer"); } },
  ],
  discord: [{ key: "webhookUrl", get label() { return t("integrationsPage.discordWebhookUrl"); }, type: "password", required: true }],
  slack: [{ key: "webhookUrl", get label() { return t("integrationsPage.slackWebhookUrl"); }, type: "password", required: true }],
  telegram: [
    { key: "botToken", get label() { return t("integrationsPage.botToken"); }, type: "password", required: true },
    { key: "chatId", get label() { return t("integrationsPage.chatId"); }, required: true },
  ],
  pushover: [
    { key: "appToken", get label() { return t("integrationsPage.applicationToken"); }, type: "password", required: true },
    { key: "userKey", get label() { return t("integrationsPage.userGroupKey"); }, type: "password", required: true },
  ],
  gotify: [
    { key: "url", get label() { return t("integrationsPage.gotifyUrl"); }, type: "url", required: true, placeholder: "https://gotify.example" },
    { key: "appToken", get label() { return t("integrationsPage.applicationToken"); }, type: "password", required: true },
  ],
  ntfy: [
    { key: "url", label: "ntfy server URL", type: "url", required: true, placeholder: "https://ntfy.sh" },
    { key: "topic", get label() { return t("integrationsPage.topic"); }, required: true },
    { key: "authorizationHeader", get label() { return t("integrationsPage.authorizationHeader"); }, type: "password", get placeholder() { return t("integrationsPage.optional"); } },
  ],
  "arr-webhook": [
    { key: "url", get label() { return t("integrationsPage.webhookUrl"); }, type: "url", required: true, placeholder: "https://…" },
    ARR_APP_FIELD,
    { key: "method", get label() { return t("integrationsPage.httpMethod"); }, options: [{ value: "POST", label: "POST" }, { value: "PUT", label: "PUT" }] },
    { key: "authorizationHeader", get label() { return t("integrationsPage.authorizationHeader"); }, type: "password", get placeholder() { return t("integrationsPage.optionalEGBearer"); } },
  ],
  notifiarr: [
    { key: "apiKey", get label() { return t("integrationsPage.notifiarrApiKey"); }, type: "password", required: true },
    ARR_APP_FIELD,
  ],
  apprise: [
    { key: "url", get label() { return t("integrationsPage.appriseUrl"); }, type: "url", required: true, placeholder: "http://apprise:8000/notify/apprise" },
    { key: "urls", get label() { return t("integrationsPage.appriseServiceUrls"); }, type: "password", get placeholder() { return t("integrationsPage.optional"); } },
    { key: "tag", get label() { return t("integrationsPage.appriseTag"); }, get placeholder() { return t("integrationsPage.optional"); } },
  ],
  pushbullet: [
    { key: "accessToken", get label() { return t("integrationsPage.pushbulletAccessToken"); }, type: "password", required: true },
    { key: "deviceIden", get label() { return t("integrationsPage.pushbulletDevice"); }, get placeholder() { return t("integrationsPage.optional"); } },
    { key: "channelTag", get label() { return t("integrationsPage.pushbulletChannel"); }, get placeholder() { return t("integrationsPage.optional"); } },
  ],
  join: [
    { key: "apiKey", get label() { return t("integrationsPage.joinApiKey"); }, type: "password", required: true },
    { key: "deviceIds", get label() { return t("integrationsPage.joinDevices"); }, placeholder: "group.all" },
  ],
  signal: [
    { key: "url", get label() { return t("integrationsPage.signalUrl"); }, type: "url", required: true, placeholder: "http://signal-cli-rest-api:8080" },
    { key: "senderNumber", get label() { return t("integrationsPage.signalSender"); }, required: true, placeholder: "+32…" },
    { key: "recipients", get label() { return t("integrationsPage.signalRecipients"); }, required: true, placeholder: "+32…, group.…" },
    { key: "authorizationHeader", get label() { return t("integrationsPage.authorizationHeader"); }, type: "password", get placeholder() { return t("integrationsPage.optional"); } },
  ],
  "custom-script": [
    { key: "path", get label() { return t("integrationsPage.scriptName"); }, required: true, placeholder: "on-import.sh" },
    ARR_APP_FIELD,
  ],
  smtp: [
    { key: "host", get label() { return t("integrationsPage.smtpHost"); }, required: true },
    { key: "port", get label() { return t("integrationsPage.port"); }, type: "number", placeholder: "587" },
    { key: "user", get label() { return t("integrationsPage.username"); } },
    { key: "pass", get label() { return t("integrationsPage.password"); }, type: "password" },
    { key: "from", get label() { return t("integrationsPage.fromAddress"); }, type: "email", required: true },
    { key: "to", get label() { return t("integrationsPage.toAddress"); }, type: "email", required: true },
  ],
};

/** The server's write-only marker for a stored secret; sending it back keeps the stored value. */
export const STORED_SECRET = "•••";

export function isNotificationKind(kind: string): kind is NotificationKind {
  return Object.prototype.hasOwnProperty.call(NOTIFICATION_FIELDS, kind);
}

/** A stored secret is never shown; its field starts blank and says a value is kept. */
export function hasStoredSecret(settings: Record<string, unknown> | undefined, key: string): boolean {
  return settings?.[key] === STORED_SECRET;
}

/** Edit-form starting values: readable settings as text, stored secrets blank. */
export function notificationEditValues(kind: string, settings: Record<string, unknown> | undefined): Record<string, string> {
  if (!isNotificationKind(kind)) return {};
  return Object.fromEntries(
    NOTIFICATION_FIELDS[kind].map((field) => {
      const value = settings?.[field.key];
      if (value === STORED_SECRET || value === null || value === undefined) return [field.key, ""];
      return [field.key, typeof value === "string" ? value : String(value)];
    })
  );
}

/**
 * Settings to PUT for an edit. The server replaces the stored object with exactly these keys, so
 * every stored key comes back (a secret as the keep marker); an edited field replaces its value, a
 * cleared readable field is removed, and a blank secret field keeps the stored secret.
 */
export function notificationEditSettings(
  kind: string,
  stored: Record<string, unknown> | undefined,
  values: Record<string, string>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(stored ?? {}) };
  if (!isNotificationKind(kind)) return next;
  for (const field of NOTIFICATION_FIELDS[kind]) {
    const raw = (values[field.key] ?? "").trim();
    if (!raw) {
      if (hasStoredSecret(stored, field.key)) next[field.key] = STORED_SECRET;
      else delete next[field.key];
      continue;
    }
    next[field.key] = field.type === "number" ? Number(raw) : raw;
  }
  return next;
}

/** The labels of required fields that are still empty (a stored secret counts as filled). */
export function missingNotificationFields(
  kind: string,
  stored: Record<string, unknown> | undefined,
  values: Record<string, string>
): string[] {
  if (!isNotificationKind(kind)) return [];
  return NOTIFICATION_FIELDS[kind]
    .filter((field) => field.required && !field.options && !(values[field.key] ?? "").trim() && !hasStoredSecret(stored, field.key))
    .map((field) => field.label);
}

/**
 * Adding a target also creates its "Default" rule on the server, so both lists are read again.
 * The rules list is keyed separately; refreshing only the targets left the new rule invisible.
 */
export const NOTIFICATION_TARGET_CREATED_KEYS = [["notification-targets"], ["notification-rules"]] as const;
