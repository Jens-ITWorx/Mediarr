import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../lib/format.js";
import { SubtitleProviders } from "./SubtitleProviders.js";

/** Master TODO 186 — proxy, cookie and browser-check states in the subtitle provider settings. */

const descriptor = (key: string, label: string) => ({
  key,
  label,
  auth: "none",
  keyless: true,
  sources: [`${key}.example`],
  capabilities: {
    hashMatching: false,
    forcedFlag: false,
    hearingImpairedFlag: true,
    episodes: true,
    movies: true,
    formats: ["srt"],
  },
  usage: {
    velocitySensitivity: "medium",
    attributionRequired: false,
    commercialUse: "no",
    termsUrl: null,
    usageNotice: null,
  },
  defaultPriority: 10,
  defaultBaseUrl: `https://api.${key}.example`,
  configured: true,
  enabled: true,
  priority: 10,
  credentialPresent: false,
});

function client(role: "admin" | "user", admin: boolean) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  queryClient.setQueryData(["session"], { user: { id: "fixture", role } });
  queryClient.setQueryData(["subtitles", "providers"], {
    providers: [
      {
        ...descriptor("challenged", "Challenged Provider"),
        access: admin
          ? {
              proxy: { url: "socks5://proxy.lan:1080", authConfigured: true },
              cookie: { configured: true, updatedAt: "2026-10-28T10:00:00.000Z" },
            }
          : { proxy: { configured: true }, cookie: { configured: true } },
        status: {
          state: "challenge",
          lastError: "challenged",
          lastCheckedAt: "2026-10-28T11:00:00.000Z",
          cooldownUntil: "2026-10-28T11:30:00.000Z",
          challenge: {
            kind: "cloudflare",
            detectedAt: "2026-10-28T11:00:00.000Z",
            guidance:
              "The provider asks for a browser check; refresh the cookie from your own signed-in browser session. Mediarr does not solve CAPTCHAs or browser checks.",
          },
        },
      },
      {
        ...descriptor("plain", "Plain Provider"),
        access: { proxy: null, cookie: { configured: false, updatedAt: null } },
        status: {
          state: "unknown",
          lastError: null,
          lastCheckedAt: null,
          cooldownUntil: null,
          challenge: null,
        },
      },
    ],
    unknown: [],
  });
  return queryClient;
}

const render = (queryClient: QueryClient) =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(SubtitleProviders))
  );

describe("subtitle provider access settings", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-28T11:05:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  it("shows proxy, cookie and browser-check state to an admin without any secret value", () => {
    const html = render(client("admin", true));
    expect(html).toContain("Browser check");
    expect(html).toContain("refresh the cookie from your own signed-in browser session");
    expect(html).toContain("never solves CAPTCHAs");
    expect(html).toContain(`paused until ${formatDateTime("2026-10-28T11:30:00.000Z")}`);
    expect(html).toContain("Via proxy");
    expect(html).toContain("Proxy set");
    expect(html).toContain("socks5://proxy.lan:1080");
    expect(html).toContain("credentials stored");
    expect(html).toContain("Cookie configured");
    expect(html).toContain(`last updated ${formatDateTime("2026-10-28T10:00:00.000Z")}`);
    expect(html).toContain("Clear cookie");
    expect(html).toContain("Remove proxy");
    expect(html).toContain("Test provider");
    expect(html).toContain("MEDIARR_ALLOW_PRIVATE_HOSTS");
    expect(html).toContain("own DNS must still resolve the provider to a public address");
    expect(html).toContain("It is sent only to");
    expect(html).toContain("api.challenged.example");
    // the cookie input is password-style and starts empty (the value is never sent to the browser)
    expect(html).toMatch(/<input[^>]*type="password"[^>]*value=""/);
    // the unconfigured provider offers the fields but no clear/remove actions of its own
    expect(html).toContain("No cookie");
    expect((html.match(/Clear cookie/g) ?? []).length).toBe(1);
  });

  it("shows a non-admin only the configured flags and the status, with no settings form", () => {
    const html = render(client("user", false));
    expect(html).toContain("Browser check");
    expect(html).toContain("Via proxy");
    expect(html).toContain("Cookie");
    expect(html).not.toContain("proxy.lan");
    expect(html).not.toContain("Clear cookie");
    expect(html).not.toContain("Test provider");
  });
});
