import { describe, expect, it } from "vitest";
import { applicationMessage, isApiMessageKey } from "./api-messages.js";
import { AppError, apiErrorSchema, ErrorCode } from "./error.js";

describe("explicit API display messages", () => {
  it("preserves diagnostics and substitutes parameter data once", () => {
    const input = { apiValue0: "$& {apiValue1}", apiValue1: "/example" };
    const authored = applicationMessage("apiMessage.routeNotFound", input);
    const error = new AppError(ErrorCode.NOT_FOUND, authored, 404);
    expect(error.message).toBe("Route $& {apiValue1} /example not found");
    expect(error.displayMessage?.params).toEqual(input);
    input.apiValue0 = "changed";
    expect(error.displayMessage?.params?.apiValue0).toBe("$& {apiValue1}");
    expect(Object.isFrozen(error.displayMessage)).toBe(true);
    expect(
      apiErrorSchema.parse({
        code: error.code,
        message: error.message,
        correlationId: "trace",
        displayMessage: error.displayMessage,
      })
    ).toEqual({
      code: error.code,
      message: error.message,
      correlationId: "trace",
      displayMessage: error.displayMessage,
    });
  });

  it("keeps oversized diagnostics intact without oversized display metadata", () => {
    const value = "x".repeat(4097);
    const authored = applicationMessage("apiMessage.routeNotFound", {
      apiValue0: "GET",
      apiValue1: value,
    });
    expect(authored.message).toBe(`Route GET ${value} not found`);
    expect(authored.displayMessage).toBeUndefined();
  });

  it("rejects prototype names as message keys and preserves opaque legacy errors", () => {
    expect(isApiMessageKey("constructor")).toBe(false);
    expect(isApiMessageKey("__proto__")).toBe(false);
    expect(isApiMessageKey("apiMessage.invalidJson")).toBe(true);
    const error = new AppError(ErrorCode.CONFLICT, "provider-specific $& {data}", 409);
    expect(error.message).toBe("provider-specific $& {data}");
    expect(error.displayMessage).toBeUndefined();
    expect(
      apiErrorSchema.safeParse({
        code: error.code,
        message: error.message,
        correlationId: "trace",
        displayMessage: { key: "apiMessage.invalidJson", params: { apiValue0: "x".repeat(4097) } },
      }).success
    ).toBe(false);
  });
});
