import { describe, expect, it } from "vitest";
import { phoneLinkUrl, pushNeedsHttps, reachableFromPhone } from "./phone-link.js";

describe("phone link", () => {
  it("points at the web-push settings of this origin and carries nothing else", () => {
    expect(phoneLinkUrl("https://mediarr.example/")).toBe("https://mediarr.example/integrations#web-push");
    expect(phoneLinkUrl("https://mediarr.example")).not.toMatch(/[?&]|token|code/);
  });

  it("knows loopback addresses are unreachable from a phone", () => {
    for (const host of ["localhost", "app.localhost", "127.0.0.1", "[::1]", "0.0.0.0"]) expect(reachableFromPhone(host)).toBe(false);
    for (const host of ["192.168.1.10", "mediarr.example"]) expect(reachableFromPhone(host)).toBe(true);
  });

  it("warns that plain http on the network will not offer push", () => {
    expect(pushNeedsHttps("http:", "192.168.1.10")).toBe(true);
    expect(pushNeedsHttps("https:", "mediarr.example")).toBe(false);
    expect(pushNeedsHttps("http:", "localhost")).toBe(false);
  });
});
import { securityPhoneLink } from "./phone-link.js";
import { rememberReturnTo, takeReturnTo } from "./shell-continuity.js";

describe("security phone link", () => {
  it("contains only the current HTTPS origin and existing security return route, without credentials or tokens", () => {
    const ready = securityPhoneLink("https://mediarr.example/"); expect(ready).toEqual({ state: "ready", url: "https://mediarr.example/security#security-passkeys" });
    expect(securityPhoneLink("https://192.168.1.10:8443").state).toBe("ready");
    for (const origin of ["https://user:password@mediarr.example", "https://mediarr.example/?token=secret", "https://mediarr.example/#secret", "https://mediarr.example/path", "javascript:alert(1)", ""]) expect(securityPhoneLink(origin).url).toBeNull();
  });
  it("does not generate an unusable phone QR for HTTP, loopback, mapped loopback or bind-only addresses", () => {
    expect(securityPhoneLink("http://192.168.1.10")).toEqual({ state: "insecure", url: null });
    for (const origin of ["https://localhost", "https://app.localhost", "https://127.0.0.1", "https://127.12.3.4", "https://[::1]", "https://[::]", "https://[::ffff:127.0.0.1]", "https://0.0.0.0"]) expect(securityPhoneLink(origin)).toEqual({ state: "loopback", url: null });
  });
  it("uses the unchanged normal credential return journey for the real passkey section", () => {
    const values = new Map<string, string>(), store = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
    const result = securityPhoneLink("https://mediarr.example"); if (!result.url) throw new Error(); const destination = new URL(result.url);
    expect(destination.search).toBe(""); rememberReturnTo(destination.pathname + destination.hash, store); expect(takeReturnTo(store)).toBe("/security#security-passkeys"); expect(takeReturnTo(store)).toBeNull();
  });
});
