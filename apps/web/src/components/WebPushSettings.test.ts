import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  WebPushSettings,
  applicationServerKey,
  deviceLabel,
  pushSupport,
  type PushEnvironment,
  type WebPushDevice,
  type WebPushStatus,
} from "./WebPushSettings.js";

/** Master TODO 330 — the "Push notifications on this device" states. */

const SUPPORTED: PushEnvironment = {
  isSecureContext: true,
  hasServiceWorker: true,
  hasPushManager: true,
  hasNotification: true,
  permission: "default",
};

function render(options: {
  env?: Partial<PushEnvironment>;
  role?: string;
  status?: Partial<WebPushStatus>;
  devices?: WebPushDevice[];
  effectsDisabled?: boolean;
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["session"], { user: { id: "u1", role: options.role ?? "admin" } });
  client.setQueryData(["webpush"], {
    enabled: true,
    publicKey: "BAAA",
    canSubscribe: true,
    ...options.status,
  });
  client.setQueryData(["webpush", "subscriptions"], { subscriptions: options.devices ?? [] });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(WebPushSettings, {
        effectsDisabled: options.effectsDisabled ?? false,
        disabledReason: "Observe is active",
        environment: { ...SUPPORTED, ...options.env },
      })
    )
  );
}

describe("push support detection", () => {
  it("reports an insecure context before missing APIs (browsers hide them on plain HTTP)", () => {
    expect(pushSupport({ ...SUPPORTED, isSecureContext: false, hasServiceWorker: false })).toBe("insecure");
    expect(pushSupport({ ...SUPPORTED, hasPushManager: false })).toBe("unsupported");
    expect(pushSupport({ ...SUPPORTED, permission: "denied" })).toBe("denied");
    expect(pushSupport({ ...SUPPORTED, permission: "granted" })).toBe("granted");
    expect(pushSupport(SUPPORTED)).toBe("default");
  });

  it("decodes the base64url server key and labels devices without identifying detail", () => {
    const key = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
    const bytes = applicationServerKey(key);
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(4);
    expect(deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("Firefox on Linux");
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36")).toBe("Chrome on Android");
  });
});

describe("WebPushSettings", () => {
  it("offers Enable on this device when supported and switched on", () => {
    const html = render({});
    expect(html).toContain("Push notifications on this device");
    expect(html).toContain("Enable on this device");
    expect(html).toContain('data-state="not-subscribed"');
    expect(html).toContain("Allow Web Push for this Mediarr instance");
  });

  it("explains an insecure context, an unsupported browser and a denied permission", () => {
    const insecure = render({ env: { isSecureContext: false } });
    expect(insecure).toContain('data-state="insecure"');
    expect(insecure).toContain("HTTPS");
    expect(insecure).toContain("localhost");
    expect(insecure).not.toContain("Enable on this device");

    const unsupported = render({ env: { hasPushManager: false } });
    expect(unsupported).toContain('data-state="unsupported"');
    expect(unsupported).not.toContain("Enable on this device");

    const denied = render({ env: { permission: "denied" } });
    expect(denied).toContain('data-state="denied"');
    expect(denied).toContain("site settings");
    expect(denied).not.toContain("Enable on this device");
  });

  it("shows the server switch only to administrators and a clear off state", () => {
    const viewer = render({ role: "user", status: { enabled: false, publicKey: null, canSubscribe: false } });
    expect(viewer).not.toContain("Allow Web Push for this Mediarr instance");
    expect(viewer).toContain('data-state="server-off"');
    expect(viewer).toContain("An administrator can turn it on");
    expect(viewer).not.toContain("Enable on this device");

    const notAllowed = render({ role: "operator", status: { canSubscribe: false } });
    expect(notAllowed).toContain("Only users who can see notifications in Mediarr");
    expect(notAllowed).not.toContain("Enable on this device");
  });

  it("lists the user's devices with remove, without any endpoint", () => {
    const html = render({
      devices: [
        {
          id: "d1",
          label: "Firefox on Linux",
          pushService: "updates.push.services.mozilla.com",
          createdAt: "2026-10-28T10:00:00.000Z",
          lastSuccessAt: null,
          lastErrorAt: "2026-10-28T11:00:00.000Z",
          lastError: "push service answered HTTP 500",
        },
      ],
    });
    expect(html).toContain("Your subscribed devices");
    expect(html).toContain("Firefox on Linux");
    expect(html).toContain("via updates.push.services.mozilla.com");
    expect(html).toContain("Last error: push service answered HTTP 500");
    expect(html).toContain("Remove");
    expect(html).toContain("Send test");
  });

  it("disables actions while effects are paused", () => {
    const html = render({ effectsDisabled: true });
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?Enable on this device.*?role="tooltip"[^>]*>Observe is active/);
  });
});
