import { webcrypto } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestId } from "./request-id.js";

afterEach(() => vi.unstubAllGlobals());

it("creates valid distinct UUIDs when an HTTP browser exposes only getRandomValues", () => {
  vi.stubGlobal("crypto", { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
  const ids = Array.from({ length: 100 }, createRequestId);
  expect(new Set(ids).size).toBe(100);
  expect(
    ids.every((id) =>
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
    )
  ).toBe(true);
});
