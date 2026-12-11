import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmMfaOnce, enrollMfaOnce, regenerateMfaRecoveryCodesOnce } from "./mfa-one-time.js";
import { setApiMutationScope } from "./mutation-intents.js";

const fetchMock = vi.fn<typeof fetch>();
const storage = new Map<string, string>();
const sessionStorageFixture = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("sessionStorage", sessionStorageFixture);
  setApiMutationScope('["fixture","admin",false]');
});

afterEach(() => { setApiMutationScope(null); storage.clear(); vi.unstubAllGlobals(); });

describe("one-time MFA responses", () => {
  it("reveals enrollment material without returning it to the mutation cache", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ secret: "totp-secret", otpauthUri: "otpauth://fixture" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const reveal = vi.fn();

    const result = await enrollMfaOnce(reveal);

    expect(result).toBeUndefined();
    expect(reveal).toHaveBeenCalledWith({
      secret: "totp-secret",
      otpauthUri: "otpauth://fixture",
    });
  });

  it.each([
    ["confirm", () => confirmMfaOnce("123456", reveal), { code: "123456" }],
    [
      "regenerate",
      () => regenerateMfaRecoveryCodesOnce("correct horse", reveal),
      { password: "correct horse" },
    ],
  ])("reveals %s recovery codes while resolving with void", async (_name, request, body) => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ recoveryCodes: ["one-time-code"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const result = await request();

    expect(result).toBeUndefined();
    expect(reveal).toHaveBeenLastCalledWith({ recoveryCodes: ["one-time-code"] });
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify(body) })
    );
  });
});

const reveal = vi.fn();
