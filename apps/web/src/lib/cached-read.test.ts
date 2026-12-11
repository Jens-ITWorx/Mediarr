import { expect, it } from "vitest";
import { ApiRequestError } from "./api.js";
import { canRetainCachedQueryData, isReadAccessRefusal } from "./cached-read.js";

const refusal = (status: number) => new ApiRequestError({ code: "INTERNAL", message: "HTTP failure", correlationId: "fixture" }, status);
it("retains only availability failures, using the actual HTTP status", () => {
  for (const status of [408, 429, 500, 502, 503]) expect(canRetainCachedQueryData(refusal(status))).toBe(true);
  for (const status of [400, 401, 403, 404, 409, 422]) expect(canRetainCachedQueryData(refusal(status))).toBe(false);
  expect(canRetainCachedQueryData(new TypeError("Failed to fetch"))).toBe(true);
  expect(canRetainCachedQueryData(new Error("403"))).toBe(false);
  expect(isReadAccessRefusal(new Error("403"))).toBe(false);
  expect(isReadAccessRefusal(refusal(403))).toBe(true);
  expect(isReadAccessRefusal(refusal(401))).toBe(true);
  expect(isReadAccessRefusal(refusal(500))).toBe(false);
});
