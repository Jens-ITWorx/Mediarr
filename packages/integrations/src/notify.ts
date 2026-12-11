import { createTransport } from "nodemailer";
import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";

/**
 * Notification mesh (M13): one provider interface, many transports. Delivery is DURABLE —
 * the server enqueues into the Outbox (retry/backoff/dead-letter) and the deliverer calls
 * `deliverNotification`. Settings objects are per-kind and are stored redacted-at-API.
 */

export type NotificationKind =
  "webhook" | "discord" | "slack" | "telegram" | "pushover" | "gotify" | "ntfy" | "smtp";

export interface NotificationMessage {
  event: string;
  title: string;
  body: string;
  resourceRef?: string | null;
  occurredAt: string;
  /** actionable link into Mediarr (set at delivery when a public URL is configured) */
  link?: string | null;
  /** ST088: the incident's severity, mapped onto provider priority levels where they exist */
  severity?: "info" | "warning" | "critical" | null;
  /** Server-issued, one-use callbacks, added only by the scoped Telegram delivery service. */
  telegramActions?: readonly { text: string; callbackData: string }[];
}

/** ST089: how much a target's messages say — "compact" keeps the title and one short line. */
export type NotificationMessageFormat = "compact" | "extended";

export function notificationMessageFormat(value: unknown): NotificationMessageFormat {
  return value === "compact" ? "compact" : "extended";
}

/** ST089: the compact form: the title plus the first line of the body, at most 120 characters. */
export function compactNotificationMessage<T extends NotificationMessage>(message: T): T {
  const first = message.body.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
  const body = first.length > 120 ? `${first.slice(0, 119).trimEnd()}…` : first;
  return { ...message, body };
}

/**
 * ST088: Pushover priority from Mediarr severity. Critical is "high" (1, bypasses the recipient's
 * quiet hours) but never "emergency" (2), which would demand acknowledgement and repeat; info is
 * "low" (-1, no sound); no severity (a test) keeps Pushover's normal priority.
 */
export function pushoverPriority(severity: NotificationMessage["severity"]): -1 | 0 | 1 {
  return severity === "critical" ? 1 : severity === "info" ? -1 : 0;
}

/** ST088: e-mail importance header for a critical incident; other mail stays normal. */
export function smtpPriority(severity: NotificationMessage["severity"]): "high" | "normal" {
  return severity === "critical" ? "high" : "normal";
}

export type NotifySettings = Record<string, unknown>;

/** "grab.*" matches "grab.failed"; "*" matches everything; otherwise exact match. */
export function matchesEventPattern(patterns: string[], eventType: string): boolean {
  return patterns.some((p) => {
    if (p === "*") return true;
    if (p.endsWith(".*")) return eventType.startsWith(p.slice(0, -1));
    return p === eventType;
  });
}

function str(settings: NotifySettings, key: string): string {
  const value = settings[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`notification settings missing "${key}"`);
  }
  return value;
}

/**
 * The typed NotificationProvider contract (master TODO 205). A provider names the settings it needs
 * and which of them are credential material, and sends one message over the
 * guarded HTTP client. Built-ins and future extension providers share this one shape.
 */
export interface NotificationProvider {
  readonly kind: NotificationKind;
  readonly requiredSettings: readonly string[];
  readonly secretSettings: readonly string[];
  send(http: HttpRequester, settings: NotifySettings, message: NotificationMessage): Promise<void>;
}

const webhookProvider: NotificationProvider = {
  kind: "webhook",
  requiredSettings: ["url"],
  secretSettings: ["authorizationHeader"],
  async send(http, settings, message) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (typeof settings.authorizationHeader === "string" && settings.authorizationHeader) {
      headers.authorization = settings.authorizationHeader;
    }
    await http.request(str(settings, "url"), {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: message.event,
        title: message.title,
        body: message.body,
        resourceRef: message.resourceRef ?? null,
        occurredAt: message.occurredAt,
        link: message.link ?? null,
        source: "mediarr",
      }),
    });
  },
};

const discordProvider: NotificationProvider = {
  kind: "discord",
  requiredSettings: ["webhookUrl"],
  secretSettings: ["webhookUrl"],
  async send(http, settings, message) {
    await http.request(str(settings, "webhookUrl"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        embeds: [
          {
            title: message.title,
            description: message.body,
            timestamp: message.occurredAt,
            ...(message.link ? { url: message.link } : {}),
          },
        ],
      }),
    });
  },
};

const slackProvider: NotificationProvider = {
  kind: "slack",
  requiredSettings: ["webhookUrl"],
  secretSettings: ["webhookUrl"],
  async send(http, settings, message) {
    const body = message.link ? `${message.body}\n${message.link}` : message.body;
    const text = `${message.title}\n${body}`;
    await http.request(str(settings, "webhookUrl"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
  },
};

const telegramProvider: NotificationProvider = {
  kind: "telegram",
  requiredSettings: ["botToken", "chatId"],
  secretSettings: ["botToken"],
  async send(http, settings, message) {
    const body = message.link ? `${message.body}\n${message.link}` : message.body;
    const text = `${message.title}\n${body}`;
    const actions = message.telegramActions;
    if (actions && (actions.length > 2 || actions.some((action) =>
      !/^tg1:[0-9a-f-]{36}\.[A-Za-z0-9_-]{22}$/.test(action.callbackData) || !action.text || action.text.length > 64))) {
      throw new Error("Invalid server-issued Telegram controls");
    }
    const response = await http.request(`https://api.telegram.org/bot${str(settings, "botToken")}/sendMessage`, {
      method: "POST",
      redirect: "manual", timeoutMs: 15_000, maxResponseBytes: 65_536,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: str(settings, "chatId"), text,
        ...(actions?.length ? { reply_markup: { inline_keyboard: [actions
          .map((action) => ({ text: action.text, callback_data: action.callbackData }))] } } : {}) }),
    });
    const payload = response.json() as { ok?: unknown; result?: { message_id?: unknown; chat?: { id?: unknown } } } | null;
    if (response.statusCode !== 200 || !payload || payload.ok !== true || !Number.isSafeInteger(payload.result?.message_id) ||
        (actions?.length && String(payload.result?.chat?.id) !== str(settings, "chatId"))) throw new Error("Telegram did not confirm delivery of the notification");
  },
};

const pushoverProvider: NotificationProvider = {
  kind: "pushover",
  requiredSettings: ["appToken", "userKey"],
  secretSettings: ["appToken", "userKey"],
  async send(http, settings, message) {
    await http.request("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: str(settings, "appToken"),
        user: str(settings, "userKey"),
        title: message.title,
        message: message.body,
        priority: pushoverPriority(message.severity),
        ...(message.link ? { url: message.link } : {}),
      }),
    });
  },
};

const gotifyProvider: NotificationProvider = {
  kind: "gotify",
  requiredSettings: ["url", "appToken"],
  secretSettings: ["appToken"],
  async send(http, settings, message) {
    const body = message.link ? `${message.body}\n${message.link}` : message.body;
    await http.request(`${str(settings, "url").replace(/\/+$/, "")}/message`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gotify-key": str(settings, "appToken") },
      body: JSON.stringify({
        title: message.title,
        message: body,
        priority: 5,
        ...(message.link
          ? { extras: { "client::notification": { click: { url: message.link } } } }
          : {}),
      }),
    });
  },
};

const ntfyProvider: NotificationProvider = {
  kind: "ntfy",
  requiredSettings: ["url", "topic"],
  secretSettings: ["authorizationHeader"],
  async send(http, settings, message) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (typeof settings.authorizationHeader === "string" && settings.authorizationHeader) {
      headers.authorization = settings.authorizationHeader;
    }
    const url = `${str(settings, "url").replace(/\/+$/, "")}/`;
    const certificate = typeof settings.tlsCertificate === "string" && settings.tlsCertificate;
    if (certificate && !(http instanceof SafeHttpClient))
      throw new Error("The configured ntfy certificate requires the native HTTP client");
    const pinned = certificate && http instanceof SafeHttpClient
      ? http.withPinnedTls(new URL(url).origin, certificate)
      : null;
    try {
      await (pinned ?? http).request(
      // ntfy's documented JSON publish API accepts Unicode in the body at the server base URL.
      url,
      { method: "POST", headers, body: JSON.stringify({ topic: str(settings, "topic"), title: message.title,
        message: message.body, ...(message.link ? { click: message.link } : {}),
        priority: message.severity === "critical" ? 4 : message.severity === "info" ? 2 : 3 }) }
      );
    } finally {
      await pinned?.close();
    }
  },
};

const smtpProvider: NotificationProvider = {
  kind: "smtp",
  requiredSettings: ["host", "from", "to"],
  secretSettings: ["pass"],
  async send(_http, settings, message) {
    const body = message.link ? `${message.body}\n${message.link}` : message.body;
    const transport = createTransport({
      host: str(settings, "host"),
      port: Number(settings.port ?? 587),
      secure: settings.secure === true || settings.secure === "true",
      ...(typeof settings.user === "string" && settings.user
        ? { auth: { user: settings.user, pass: String(settings.pass ?? "") } }
        : {}),
    });
    try {
      await transport.sendMail({
        from: str(settings, "from"),
        to: str(settings, "to"),
        subject: message.title,
        text: body,
        priority: smtpPriority(message.severity),
      });
    } finally {
      transport.close();
    }
  },
};

export const NOTIFICATION_PROVIDERS: Readonly<Record<NotificationKind, NotificationProvider>> = {
  webhook: webhookProvider,
  discord: discordProvider,
  slack: slackProvider,
  telegram: telegramProvider,
  pushover: pushoverProvider,
  gotify: gotifyProvider,
  ntfy: ntfyProvider,
  smtp: smtpProvider,
};

export async function deliverNotification(
  http: HttpRequester,
  kind: NotificationKind,
  settings: NotifySettings,
  message: NotificationMessage
): Promise<void> {
  const provider = Object.hasOwn(NOTIFICATION_PROVIDERS, kind) ? NOTIFICATION_PROVIDERS[kind] : undefined;
  if (!provider) throw new Error(`unknown notification kind ${String(kind)}`);
  await provider.send(http, settings, message);
}

/**
 * ST083: how one message arrives on a target kind, mirroring the field mapping of each provider's
 * `send` above (no settings, no network). `format` tells the UI which shape to draw.
 */
export interface NotificationPreview {
  format: "embed" | "text" | "push" | "email" | "json";
  /** a separate title/subject line, when the service shows one */
  title: string | null;
  /** the message text exactly as sent (links appended where the provider appends them) */
  text: string;
  /** a separate click target, when the service has one */
  link: string | null;
}

export function notificationPreview(kind: string, message: NotificationMessage): NotificationPreview | null {
  const link = message.link ?? null;
  const withLink = link ? `${message.body}\n${link}` : message.body;
  switch (kind) {
    case "webhook":
      return {
        format: "json",
        title: null,
        text: JSON.stringify(
          {
            event: message.event,
            title: message.title,
            body: message.body,
            resourceRef: message.resourceRef ?? null,
            occurredAt: message.occurredAt,
            link,
            source: "mediarr",
          },
          null,
          2
        ),
        link: null,
      };
    case "discord":
      return { format: "embed", title: message.title, text: message.body, link };
    case "slack":
    case "telegram":
      return { format: "text", title: null, text: `${message.title}\n${withLink}`, link: null };
    case "pushover":
    case "ntfy":
      return { format: "push", title: message.title, text: message.body, link };
    case "gotify":
      return { format: "push", title: message.title, text: withLink, link };
    case "smtp":
      return { format: "email", title: message.title, text: withLink, link: null };
    default:
      return null;
  }
}
