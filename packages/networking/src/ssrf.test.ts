import { describe, expect, it } from "vitest";
import { assertSafeUrl, BlockedTargetError, isHostAllowlisted, isPrivateAddress } from "./ssrf.js";
import { redactHeaders, redactUrl, sanitizeForEgress } from "./redact.js";

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "fc00::abcd",
    "ff02::1",
    "::ffff:192.168.1.1",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a00:1",
    "::ffff:a9fe:a9fe",
    "::7f00:1",
    "fec0::1",
    "64:ff9b:1::7f00:1",
    "2002:7f00:1::",
    "2001::1",
    "3fff::1",
    "3fff:0fff::1",
  ])("blocks %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "142.250.1.1", "2607:f8b0::1", "172.32.0.1", "9.9.9.9", "::ffff:808:808", "3fff:1000::1"])(
    "allows public %s",
    (ip) => {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  );

  it("treats non-IP input as unsafe", () => {
    expect(isPrivateAddress("not-an-ip")).toBe(true);
  });
});

describe("assertSafeUrl", () => {
  const policy = { allowPrivateHosts: ["qbittorrent.lan", "192.168.1.50"] };

  it("rejects non-http(s) protocols", () => {
    expect(() => assertSafeUrl(new URL("file:///etc/passwd"), policy)).toThrow(BlockedTargetError);
    expect(() => assertSafeUrl(new URL("ftp://example.com/x"), policy)).toThrow(BlockedTargetError);
  });

  it("rejects credentials in URLs", () => {
    expect(() => assertSafeUrl(new URL("http://user:pw@example.com/"), policy)).toThrow(
      BlockedTargetError
    );
  });

  it("rejects private IP literals unless allowlisted", () => {
    expect(() => assertSafeUrl(new URL("http://169.254.169.254/latest/meta-data"), policy)).toThrow(
      BlockedTargetError
    );
    expect(() => assertSafeUrl(new URL("http://[::1]:8080/"), policy)).toThrow(BlockedTargetError);
    expect(() => assertSafeUrl(new URL("http://192.168.1.50:8080/"), policy)).not.toThrow();
  });

  it("allows public URLs", () => {
    expect(() => assertSafeUrl(new URL("https://api.themoviedb.org/3/"), policy)).not.toThrow();
  });
});

describe("allowlist matching", () => {
  it("is case-insensitive and ignores trailing dots", () => {
    const policy = { allowPrivateHosts: ["QBittorrent.LAN"] };
    expect(isHostAllowlisted("qbittorrent.lan.", policy)).toBe(true);
    expect(isHostAllowlisted("other.lan", policy)).toBe(false);
  });
});

describe("redaction", () => {
  it("redacts sensitive query params and strips userinfo", () => {
    const out = redactUrl("http://u:p@indexer.example/api?t=search&apikey=SECRET123&q=dune");
    expect(out).not.toContain("SECRET123");
    expect(out).not.toContain("u:p@");
    expect(out).toContain("q=dune");
    expect(out).toContain("apikey=REDACTED");
    const google = redactUrl("https://www.googleapis.com/books/v1/volumes?q=isbn:1&key=SECRETKEY");
    expect(google).not.toContain("SECRETKEY");
    expect(google).toContain("q=isbn");
  });

  it("redacts sensitive headers", () => {
    const out = redactHeaders({ Authorization: "Bearer x", "X-Api-Key": "k", accept: "text/xml" });
    expect(out["Authorization"]).toBe("REDACTED");
    expect(out["X-Api-Key"]).toBe("REDACTED");
    expect(out["accept"]).toBe("text/xml");
  });
});

describe("central egress sanitization", () => {
  it("removes adversarial credential canaries from nested JSON and Error objects", () => {
    const canaries = [
      "user:password",
      "QUERY_API_SECRET",
      "QUERY_TOKEN_SECRET",
      "BEARER_SECRET",
      "COOKIE_SECRET",
      "WEBHOOK_SECRET",
      "DB_PASSWORD",
      "JSON_PASSWORD",
      "JSON_TOKEN",
    ];
    const input = {
      ordinary: "download client refused the request",
      nested: [
        "https://user:password@example.invalid/path",
        { url: "https://hooks.example.invalid/callback?apikey=QUERY_API_SECRET" },
        ["retry https://example.invalid/?token=QUERY_TOKEN_SECRET later"],
      ],
      authorization: "Bearer BEARER_SECRET",
      diagnostic: "Cookie: sid=COOKIE_SECRET",
      webhook: "nested https://hooks.example.invalid/x?token=WEBHOOK_SECRET",
      error: new Error("failed postgres://operator:DB_PASSWORD@db.example.invalid/mediarr"),
      encodedResponse:
        'provider returned {"password":"JSON_PASSWORD","access_token":"JSON_TOKEN","safe":"diagnostic context"}',
    };

    const first = sanitizeForEgress(input);
    const serialized = JSON.stringify(first.value);
    for (const canary of canaries) expect(serialized).not.toContain(canary);
    expect(serialized).toContain("download client refused the request");
    expect(serialized).toContain("diagnostic context");
    expect(first.findings.length).toBeGreaterThanOrEqual(7);
    expect(sanitizeForEgress(first.value).value).toEqual(first.value);
  });

  it("redacts secret-keyed nested values regardless of key spelling", () => {
    const { value, findings } = sanitizeForEgress({
      api_key: "one",
      headers: { "X-Api-Key": "two", Cookie: "three" },
      safeId: "f62ab658-2d45-4b97-b581-511846d2a34d",
    });
    expect(value).toEqual({
      api_key: "[REDACTED]",
      headers: { "X-Api-Key": "[REDACTED]", Cookie: "[REDACTED]" },
      safeId: "f62ab658-2d45-4b97-b581-511846d2a34d",
    });
    expect(findings.filter((finding) => finding.rule === "secret-key-name")).toHaveLength(3);
  });

  it("redacts generic webhook credentials and JSON aliases without losing metadata", () => {
    const canaries = [
      "STRUCTURAL_WEBHOOK_URL",
      "STRUCTURAL_WEBHOOK_ENDPOINT",
      "JSON_CLIENT_SECRET",
      "JSON_CAMEL_CLIENT_SECRET",
      "JSON_WEBHOOK_URL",
      "JSON_WEBHOOK_URI",
      "JSON_NESTED_CLIENT_SECRET",
      "JSON_NESTED_WEBHOOK_URL",
    ];
    const encodedResponse = JSON.stringify({
      client_secret: "JSON_CLIENT_SECRET",
      clientSecret: "JSON_CAMEL_CLIENT_SECRET",
      webhookUrl: "https://hooks.example.invalid/JSON_WEBHOOK_URL",
      webhook_uri: "https://hooks.example.invalid/JSON_WEBHOOK_URI",
      hasWebhookUrl: "true",
      webhookStatus: "healthy",
      webhookCapabilities: "send",
      safe: "upstream context",
    });
    const first = sanitizeForEgress({
      webhookUrl: "https://hooks.example.invalid/STRUCTURAL_WEBHOOK_URL",
      notificationWebhookEndpoint: "https://hooks.example.invalid/STRUCTURAL_WEBHOOK_ENDPOINT",
      hasWebhookUrl: true,
      hasNotificationWebhookUrl: true,
      webhookUrlConfigured: true,
      supportsWebhooks: true,
      supportsNotificationWebhookUrl: true,
      webhookStatus: "healthy",
      webhookCapabilities: ["send"],
      encodedResponse: `provider returned ${encodedResponse}`,
      nestedResponse: JSON.stringify({
        body: JSON.stringify({
          client_secret: "JSON_NESTED_CLIENT_SECRET",
          webhookUrl: "https://hooks.example.invalid/JSON_NESTED_WEBHOOK_URL",
          safe: "nested context",
        }),
      }),
    });

    const serialized = JSON.stringify(first.value);
    for (const canary of canaries) expect(serialized).not.toContain(canary);
    expect(first.value).toMatchObject({
      webhookUrl: "[REDACTED]",
      notificationWebhookEndpoint: "[REDACTED]",
      hasWebhookUrl: true,
      hasNotificationWebhookUrl: true,
      webhookUrlConfigured: true,
      supportsWebhooks: true,
      supportsNotificationWebhookUrl: true,
      webhookStatus: "healthy",
      webhookCapabilities: ["send"],
    });
    expect(first.value.encodedResponse).toContain('"hasWebhookUrl":"true"');
    expect(first.value.encodedResponse).toContain('"webhookStatus":"healthy"');
    expect(first.value.encodedResponse).toContain('"webhookCapabilities":"send"');
    expect(first.value.encodedResponse).toContain('"safe":"upstream context"');
    expect(first.value.nestedResponse).toContain("nested context");
    expect(
      first.findings
        .filter((finding) => finding.rule === "secret-key-name")
        .map((finding) => finding.path)
    ).toEqual(["webhookUrl", "notificationWebhookEndpoint"]);
    expect(
      first.findings.filter((finding) => finding.rule === "secret-json-property")
    ).toHaveLength(6);

    const second = sanitizeForEgress(first.value);
    expect(second.value).toEqual(first.value);
    expect(second.findings).toEqual([]);
  });

  it("handles URL objects, empty/single userinfo, credential headers and DSN parameters", () => {
    const unreadable = Object.defineProperty({}, "detail", {
      enumerable: true,
      get: () => {
        throw new Error("GETTER_SECRET");
      },
    });
    const { value, findings } = sanitizeForEgress({
      url: new URL("https://operator:URL_PASSWORD@example.invalid/path?token=URL_TOKEN"),
      redis: "redis://:REDIS_PASSWORD@cache.invalid/0",
      usernameOnly: "https://URL_USERNAME@example.invalid/path",
      headers: "X-Api-Key: HEADER_API_KEY",
      dsn: "Host=db.invalid;Password='DSN PASSWORD SECRET';Database=mediarr;AccountKey={ACCOUNT KEY SECRET}",
      discord: "https://discord.com/api/webhooks/123/DISCORD_WEBHOOK_SECRET",
      slack: "https://hooks.slack.com/services/T000/B000/SLACK_WEBHOOK_SECRET",
      telegram: "https://api.telegram.org/botTELEGRAM_BOT_SECRET/sendMessage",
      unreadable,
    });
    const serialized = JSON.stringify(value);
    for (const canary of [
      "URL_PASSWORD",
      "URL_TOKEN",
      "REDIS_PASSWORD",
      "URL_USERNAME",
      "HEADER_API_KEY",
      "DSN PASSWORD SECRET",
      "ACCOUNT KEY SECRET",
      "DISCORD_WEBHOOK_SECRET",
      "SLACK_WEBHOOK_SECRET",
      "TELEGRAM_BOT_SECRET",
      "GETTER_SECRET",
    ]) {
      expect(serialized).not.toContain(canary);
    }
    expect(serialized).toContain("example.invalid/path");
    expect(serialized).toContain("Database=mediarr");
    expect(findings.some((finding) => finding.rule === "unreadable-value")).toBe(true);
  });

  it("preserves credential status and identity metadata while redacting bearer values", () => {
    const { value } = sanitizeForEgress({
      hasApiKey: true,
      tokenCount: 3,
      recoveryCodesRemaining: 8,
      credentialConfigured: true,
      credentialKeys: ["apiKey"],
      tokenId: "connector-identity-1",
      apiKey: "ACTUAL_API_KEY",
      passwordHash: "ACTUAL_PASSWORD_HASH",
    });
    expect(value).toEqual({
      hasApiKey: true,
      tokenCount: 3,
      recoveryCodesRemaining: 8,
      credentialConfigured: true,
      credentialKeys: ["apiKey"],
      tokenId: "connector-identity-1",
      apiKey: "[REDACTED]",
      passwordHash: "[REDACTED]",
    });
  });
});
