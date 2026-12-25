import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import {
  NOTIFICATION_PROVIDERS,
  deliverNotification,
  pushoverPriority,
  smtpPriority,
  type NotificationKind,
} from "./notify.js";

/** Master TODO 205 — every transport is one typed NotificationProvider. */
const SAMPLE: Record<NotificationKind, Record<string, string>> = {
  webhook: { url: "https://hooks.example/x" },
  discord: { webhookUrl: "https://discord.example/api/webhooks/1/x" },
  slack: { webhookUrl: "https://hooks.slack.example/x" },
  telegram: { botToken: "t", chatId: "1" },
  pushover: { appToken: "a", userKey: "u" },
  gotify: { url: "https://gotify.example", appToken: "a" },
  ntfy: { url: "https://ntfy.example", topic: "m" },
  smtp: { host: "smtp.example", from: "a@example.org", to: "b@example.org" },
  "arr-webhook": { url: "https://receiver.example/hook" },
  notifiarr: { apiKey: "fixture" },
  apprise: { url: "https://apprise.example/notify/mediarr" },
  pushbullet: { accessToken: "fixture" },
  join: { apiKey: "fixture" },
  signal: { url: "http://signal.example:8080", senderNumber: "+3200000000", recipients: "+3211111111" },
};
const message = { event: "test", title: "T", body: "B", occurredAt: "2026-10-23T00:00:00.000Z" };
const http = {
  request: async (url: string) => ({ statusCode: 200, headers: {}, body: Buffer.alloc(0), url,
    json: () => ({ ok: true, result: { message_id: 1, chat: { id: 1 } } }) }),
} as unknown as HttpRequester;

describe("NotificationProvider registry", () => {
  it("FE099 sends only opaque server controls and requires native confirmation for the configured chat", async () => {
    let payload: Record<string, unknown> = {}, accepted = true;
    const recorder: HttpRequester = { request: async (raw, init = {}) => {
      payload = JSON.parse(String(init.body)) as Record<string, unknown>;
      const result = { ok: accepted, result: { message_id: 1, chat: { id: 777 } } };
      return { url: String(raw), statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(result)),
        json: () => result, text: () => JSON.stringify(result) };
    } };
    const callbackData = `tg1:00000000-0000-4000-8000-000000000001.${"a".repeat(22)}`;
    const actionable = { ...message, telegramActions: [{ text: "Opnieuw proberen", callbackData }] };
    await NOTIFICATION_PROVIDERS.telegram.send(recorder, { botToken: "fixture", chatId: "777" }, actionable);
    expect(payload.reply_markup).toEqual({ inline_keyboard: [[{ text: "Opnieuw proberen", callback_data: callbackData }]] });
    accepted = false;
    await expect(NOTIFICATION_PROVIDERS.telegram.send(recorder, { botToken: "fixture", chatId: "777" }, actionable)).rejects.toThrow(/did not confirm/);
  });
  it("publishes ntfy Unicode titles and links as documented UTF-8 JSON without Unicode headers", async () => {
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    const recorder = { request: async (url: string | URL, init: { body: string; headers: Record<string, string> }) => {
      new Headers(init.headers); // the real fetch/undici header boundary rejects arbitrary Unicode
      calls.push({ url: String(url), body: init.body, headers: init.headers });
      return { statusCode: 200, headers: {}, body: Buffer.alloc(0) };
    } } as unknown as HttpRequester;
    for (const severity of ["critical", "warning", "info"] as const) await NOTIFICATION_PROVIDERS.ntfy.send(recorder,
      { url: "https://ntfy.example/proxy/", topic: "mediarr", authorizationHeader: "Bearer synthetic" },
      { ...message, severity, title: "Pokémon – klaar… 日本語 🔔", body: "Gëimporteerd", link: "https://example.org/één?title=日本語" });
    expect(calls.every((call) => call.url === "https://ntfy.example/proxy/")).toBe(true);
    expect(calls.map((call) => JSON.parse(call.body).priority)).toEqual([4, 3, 2]);
    expect(JSON.parse(Buffer.from(calls[0]!.body, "utf8").toString("utf8"))).toMatchObject({ topic: "mediarr",
      title: "Pokémon – klaar… 日本語 🔔", message: "Gëimporteerd", click: "https://example.org/één?title=日本語" });
    expect(calls[0]!.headers).toEqual({ "content-type": "application/json", authorization: "Bearer synthetic" });
  });
  it("has one provider per kind, keyed by its own kind", () => {
    for (const [kind, provider] of Object.entries(NOTIFICATION_PROVIDERS)) {
      expect(provider.kind).toBe(kind);
      expect(provider.requiredSettings.length).toBeGreaterThan(0);
    }
    expect(Object.keys(NOTIFICATION_PROVIDERS).sort()).toEqual(Object.keys(SAMPLE).sort());
  });

  it("refuses to send without each required setting", async () => {
    for (const [kind, provider] of Object.entries(NOTIFICATION_PROVIDERS)) {
      if (kind === "smtp") continue; // would open a socket once settings are complete
      await expect(
        provider.send(http, SAMPLE[kind as NotificationKind], message)
      ).resolves.toBeUndefined();
      for (const key of provider.requiredSettings) {
        const settings = { ...SAMPLE[kind as NotificationKind] };
        delete settings[key];
        await expect(provider.send(http, settings, message)).rejects.toThrow(`missing "${key}"`);
      }
    }
  });

  it("rejects an unknown kind instead of silently dropping the message", async () => {
    await expect(
      deliverNotification(http, "carrier-pigeon" as NotificationKind, {}, message)
    ).rejects.toThrow(/unknown notification kind/);
  });
});

describe("ST088 severity onto provider priority", () => {
  it("maps severity onto Pushover priority without ever using emergency", () => {
    expect(pushoverPriority("critical")).toBe(1);
    expect(pushoverPriority("warning")).toBe(0);
    expect(pushoverPriority("info")).toBe(-1);
    expect(pushoverPriority(undefined)).toBe(0);
    expect(smtpPriority("critical")).toBe("high");
    expect(smtpPriority("info")).toBe("normal");
  });

  it("sends the mapped priority to Pushover", async () => {
    const bodies: string[] = [];
    const recorder = {
      request: async (_url: string, init: { body?: string }) => {
        bodies.push(String(init.body));
        return { statusCode: 200, headers: {}, body: Buffer.alloc(0) };
      },
    } as unknown as HttpRequester;
    await NOTIFICATION_PROVIDERS.pushover.send(recorder, SAMPLE.pushover, { ...message, severity: "critical" });
    expect(JSON.parse(bodies[0]!)).toMatchObject({ priority: 1 });
  });
});

describe("Pushbullet, Join and Signal", () => {
  type Call = { url: string; method: string | undefined; headers: Record<string, string>; body: string | undefined };
  function recorder(reply: unknown = null) {
    const calls: Call[] = [];
    const http = {
      request: async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body });
        return { statusCode: 200, headers: {}, body: Buffer.alloc(0), json: () => reply };
      },
    } as unknown as HttpRequester;
    return { calls, http };
  }
  const linked = { ...message, link: "https://mediarr.example/movies/1", severity: "critical" as const };

  it("pushes a Pushbullet link with the token in its header, to one device when set", async () => {
    const { calls, http: rec } = recorder();
    await NOTIFICATION_PROVIDERS.pushbullet.send(rec, { accessToken: "tok", deviceIden: "dev1", channelTag: "ignored" }, linked);
    await NOTIFICATION_PROVIDERS.pushbullet.send(rec, { accessToken: "tok" }, message);
    expect(calls[0]!.url).toBe("https://api.pushbullet.com/v2/pushes");
    expect(calls[0]!.headers["access-token"]).toBe("tok");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ type: "link", title: "T", body: "B", url: linked.link, device_iden: "dev1" });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ type: "note", title: "T", body: "B" });
  });

  it("sends Join to every device by default, maps priority and surfaces a refusal", async () => {
    const { calls, http: rec } = recorder({ success: true });
    await NOTIFICATION_PROVIDERS.join.send(rec, { apiKey: "k" }, linked);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://joinjoaomgcd.appspot.com/_ah/api/messaging/v1/sendPush");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      apikey: "k", deviceIds: "group.all", title: "T", text: "B", priority: "2", url: linked.link,
    });
    const refused = recorder({ success: false, errorMessage: "No device to send message to" });
    await expect(NOTIFICATION_PROVIDERS.join.send(refused.http, { apiKey: "k", deviceIds: "abc" }, message))
      .rejects.toThrow(/Join refused the notification: No device/);
  });

  it("sends Signal from the registered number to every listed recipient", async () => {
    const { calls, http: rec } = recorder();
    await NOTIFICATION_PROVIDERS.signal.send(rec, {
      url: "http://signal.example:8080/", senderNumber: "+3200000000",
      recipients: "+3211111111, group.abc;+3222222222", authorizationHeader: "Basic eA==",
    }, linked);
    expect(calls[0]!.url).toBe("http://signal.example:8080/v2/send");
    expect(calls[0]!.headers.authorization).toBe("Basic eA==");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      message: `T\nB\n${linked.link}`, number: "+3200000000", recipients: ["+3211111111", "group.abc", "+3222222222"],
    });
    await expect(NOTIFICATION_PROVIDERS.signal.send(rec, { url: "http://s", senderNumber: "+1", recipients: " , " }, message))
      .rejects.toThrow(/at least one recipient/);
  });
});
