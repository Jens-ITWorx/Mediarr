import { describe, expect, it } from "vitest";
import type { SafeHttpClient } from "@mediarr/networking";
import { deliverNotification } from "./notify.js";

const capture = () => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const http = {
    request: async (url: string, options: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, headers: options.headers ?? {}, body: options.body ?? "" });
      return { statusCode: 200, headers: {}, body: Buffer.alloc(0), url };
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
};
const message = {
  event: "IMPORT_FAILED",
  title: "Mediarr: Import failed",
  body: "The Matrix could not be imported",
  resourceRef: "movie:abc",
  occurredAt: "2026-10-23T00:00:00.000Z",
  link: "https://mediarr.example/movie/abc",
};

describe("actionable notification links", () => {
  it("carries the link as a field, a click action or a body line per channel", async () => {
    const { http, calls } = capture();
    await deliverNotification(http, "webhook", { url: "https://hooks.example/x" }, message);
    await deliverNotification(http, "ntfy", { url: "https://ntfy.example", topic: "m" }, message);
    await deliverNotification(
      http,
      "slack",
      { webhookUrl: "https://hooks.slack.example/x" },
      message
    );
    expect(JSON.parse(calls[0]!.body).link).toBe(message.link);
    expect(JSON.parse(calls[1]!.body).click).toBe(message.link);
    expect(JSON.parse(calls[2]!.body).text).toContain(message.link);
  });

  it("sends no link when none is configured", async () => {
    const { http, calls } = capture();
    await deliverNotification(
      http,
      "webhook",
      { url: "https://hooks.example/x" },
      { ...message, link: null }
    );
    expect(JSON.parse(calls[0]!.body).link).toBeNull();
  });
});
