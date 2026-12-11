import { describe, expect, it } from "vitest";
import { HttpRequestError } from "@mediarr/networking";
import { indexerRequestError, retryAfterSeconds } from "./request-error.js";
import type { IndexerRequestError } from "./types.js";
describe("indexer transport error evidence", () => {
  it("parses delta seconds and HTTP dates without treating missing/invalid headers as zero", () => {
    const now = Date.parse("2026-11-16T10:00:00Z");
    expect(retryAfterSeconds("120", now)).toBe(120);
    expect(retryAfterSeconds("Mon, 16 Nov 2026 10:02:00 GMT", now)).toBe(120);
    expect(retryAfterSeconds("Mon, 16 Nov 2026 09:00:00 GMT", now)).toBe(0);
    for (const value of [undefined, "", "-1", "1.5", "broken", "99999999999999999999999999"])
      expect(retryAfterSeconds(value, now)).toBeUndefined();
  });
  it("preserves caller abort and classifies transport failures across adapters", () => {
    const controller = new AbortController();
    controller.abort(new Error("operator cancelled"));
    const failure = new HttpRequestError("limited", "https://indexer.example", 429);
    Object.assign(failure, { retryAfter: "120" });
    expect(indexerRequestError(failure, controller.signal)).toBe(controller.signal.reason);
    const error = indexerRequestError(failure) as IndexerRequestError;
    expect(error.detail).toMatchObject({
      kind: "rate_limited",
      statusCode: 429,
      retryAfterSeconds: 120,
    });
  });
});
