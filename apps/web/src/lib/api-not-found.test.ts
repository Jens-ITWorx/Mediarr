import { afterEach, describe, expect, it, vi } from "vitest";
import { api, isApiNotFoundError } from "./api.js";

afterEach(() => vi.unstubAllGlobals());

describe("detail request failure classification", () => {
  it.each([404, 401, 500])("distinguishes HTTP %i from an absent record", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code: "FIXTURE", message: `HTTP ${status}`, correlationId: "fixture" }),
      { status, headers: { "content-type": "application/json" } }
    )));
    const error = await api("/movies/fixture").catch((failure: unknown) => failure);
    expect(isApiNotFoundError(error)).toBe(status === 404);
  });

  it("keeps a network failure retryable instead of calling the record missing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network unavailable")));
    const error = await api("/series/fixture").catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(TypeError);
    expect(isApiNotFoundError(error)).toBe(false);
  });
});
