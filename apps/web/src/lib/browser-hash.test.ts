import { createHash, webcrypto } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { sha256Hex } from "./browser-hash.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
  ["Nederlands · café · 日本語 · 🎵", null],
  ["a".repeat(65), null],
] as const)("keeps native and HTTP-fallback SHA-256 identical (%j)", async (value, known) => {
  const expected = known ?? createHash("sha256").update(value).digest("hex");
  vi.stubGlobal("crypto", webcrypto);
  expect(await sha256Hex(value)).toBe(expected);
  vi.stubGlobal("crypto", { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
  expect(await sha256Hex(value)).toBe(expected);
});

it("propagates a present native digest failure", async () => {
  const failure = new Error("Synthetic native digest failure");
  vi.stubGlobal("crypto", { subtle: { digest: vi.fn().mockRejectedValue(failure) } });
  await expect(sha256Hex("abc")).rejects.toBe(failure);
});
