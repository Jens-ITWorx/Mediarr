import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiError } from "@mediarr/contracts/core";

beforeEach(() => { vi.resetModules(); });
afterEach(() => vi.unstubAllGlobals());
const envelope = (displayMessage?: unknown): ApiError => ({
  code: "CONFLICT", message: "Raw server diagnostic $& {apiValue0}", correlationId: "correlation-fixture",
  details: { reason: "retained-machine-reason" },
  ...(displayMessage === undefined ? {} : { displayMessage: displayMessage as ApiError["displayMessage"] }),
});
async function locale(value: "en" | "nl") {
  vi.stubGlobal("localStorage", { getItem: () => value });
  const messages = await import("../i18n/messages.js");
  await messages.loadUiCatalog();
  return import("./api.js");
}

describe("API application display descriptors", () => {
  it("preserves default English and the original error envelope", async () => {
    const { ApiRequestError } = await locale("en");
    const body = envelope({ key: "apiMessage.authentication_required_0fcfb12dfa" });
    const error = new ApiRequestError(body, 409);
    expect(error.message).toBe(body.message);
    expect(error.apiError).toBe(body);
    expect(error.apiError.details).toEqual({ reason: "retained-machine-reason" });
    expect(error.apiError.correlationId).toBe("correlation-fixture");
    expect(error.parsed).toBe(true);
    expect(error.definitiveRefusal).toBe(true);
  });

  it("localizes an authored descriptor only in Dutch and retains opaque parameter bytes", async () => {
    const { ApiRequestError } = await locale("nl");
    const name = 'Provider $& {apiValue0} "Reader"';
    const body = envelope({ key: "apiMessage.download_client_not_found_68eb88ec24", params: { apiValue0: name } });
    const error = new ApiRequestError(body, 404);
    expect(error.message).toBe(`Downloadclient "${name}" niet gevonden`);
    expect(error.apiError.message).toBe("Raw server diagnostic $& {apiValue0}");
    expect(error.apiError.displayMessage).toBe(body.displayMessage);
  });

  it("does not translate matching English text without an authored descriptor", async () => {
    const { apiDisplayMessage } = await locale("nl");
    expect(apiDisplayMessage({ ...envelope(), message: "Authentication required" })).toBe("Authentication required");
  });

  it("localizes authored wrapper refusals while retaining their opaque diagnostic and raw envelope", async () => {
    const { ApiRequestError } = await locale("nl");
    const diagnostic = "Provider $& {apiValue0} — pending_remote_state";
    const body = envelope({ key: "apiMessage.client_cannot_be_disabled_wait_c2cb1f8751", params: { apiValue0: diagnostic } });
    const error = new ApiRequestError(body, 409);
    expect(error.message).toBe(`De client kan niet worden uitgeschakeld: ${diagnostic}. Wacht tot het werk klaar is en controleer het actuele bewijs.`);
    expect(error.apiError.message).toBe(body.message);
    expect(error.apiError.details).toEqual({ reason: "retained-machine-reason" });
  });

  it.each([
    null, [], "descriptor", {},
    { key: "__proto__" }, { key: "constructor" }, { key: "apiMessage.unknown" }, { key: "x".repeat(257) },
    { key: "apiMessage.authentication_required_0fcfb12dfa", extra: "field" },
    { key: "apiMessage.authentication_required_0fcfb12dfa", params: null },
    { key: "apiMessage.authentication_required_0fcfb12dfa", params: [] },
    { key: "apiMessage.download_client_not_found_68eb88ec24" },
    { key: "apiMessage.download_client_not_found_68eb88ec24", params: { apiValue0: 12 } },
    { key: "apiMessage.download_client_not_found_68eb88ec24", params: { apiValue0: "x".repeat(4097) } },
    { key: "apiMessage.download_client_not_found_68eb88ec24", params: { apiValue0: "name", unexpected: "value" } },
    { key: "apiMessage.download_client_not_found_68eb88ec24", params: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`apiValue${i}`, "value"])) },
  ])("falls back verbatim for an unknown, malformed or oversized descriptor (%j)", async (descriptor) => {
    const { apiDisplayMessage } = await locale("nl");
    const body = envelope(descriptor);
    expect(apiDisplayMessage(body)).toBe(body.message);
  });
});

describe("offline mutations (MA014)", () => {
  it("fails a change at once while offline, but never a read", async () => {
    const { isOfflineMutation } = await locale("en");
    expect(isOfflineMutation({ method: "POST" }, false)).toBe(true);
    expect(isOfflineMutation({ method: "delete" }, false)).toBe(true);
    expect(isOfflineMutation(undefined, false)).toBe(false);
    expect(isOfflineMutation({ method: "GET" }, false)).toBe(false);
    expect(isOfflineMutation({ method: "POST" }, true)).toBe(false);
  });
});

describe("definitive refusals release their request key (MA018)", () => {
  it.each([
    { body: JSON.stringify({ code: "CONFLICT", message: "Refused", correlationId: "fixture" }), parsed: true },
    { body: "<html>Proxy refused the request</html>", parsed: false },
  ])("retains actual HTTP error-envelope provenance (%j)", async ({ body, parsed }) => {
    const { api, ApiRequestError, isDefinitiveRefusal } = await locale("en");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 409 })));
    let caught: unknown;
    try { await api("/import-completions/provenance-fixture/recovery"); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ApiRequestError);
    if (!(caught instanceof ApiRequestError)) throw new Error("Expected HTTP API error");
    expect(caught.status).toBe(409);
    expect(caught.parsed).toBe(parsed);
    expect(caught.definitiveRefusal).toBe(parsed);
    expect(isDefinitiveRefusal(caught.status, caught.apiError, caught.parsed)).toBe(parsed);
    if (!parsed) expect(caught.apiError).toEqual({ code: "INTERNAL", message: "HTTP 409", correlationId: "unknown" });
  });
  it.each([true, false])("exposes the same central no-effect judgement for HTTP503 (not claimed: %s)", async (notClaimed) => {
    const { api, ApiRequestError } = await locale("en");
    const body = { code: "EFFECT_DENIED", message: "Unavailable", correlationId: "fixture" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), {
      status: 503, headers: notClaimed ? { "x-mediarr-request-state": "not-claimed" } : {},
    })));
    let caught: unknown;
    try { await api("/import-completions/provenance-fixture/recovery"); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ApiRequestError);
    if (!(caught instanceof ApiRequestError)) throw new Error("Expected HTTP API error");
    expect(caught.status).toBe(503);
    expect(caught.parsed).toBe(true);
    expect(caught.apiError).toEqual(body);
    expect(caught.definitiveRefusal).toBe(notClaimed);
  });
  const refusal = (reason?: string): ApiError => ({
    code: "CONFLICT", message: "Refused", correlationId: "c",
    ...(reason ? { details: { reason } } : {}),
  });
  it("releases a received 4xx application refusal", async () => {
    const { isDefinitiveRefusal } = await locale("en");
    expect(isDefinitiveRefusal(409, refusal("LEGACY_RECOVER_FIRST"), true)).toBe(true);
    expect(isDefinitiveRefusal(400, refusal(), true)).toBe(true);
    expect(isDefinitiveRefusal(403, refusal(), true)).toBe(true);
  });
  it("keeps the key for unknown or receipt-layer outcomes", async () => {
    const { isDefinitiveRefusal } = await locale("en");
    for (const reason of ["REQUEST_OUTCOME_UNKNOWN", "REQUEST_ALREADY_COMPLETED", "IDEMPOTENCY_CONFLICT"])
      expect(isDefinitiveRefusal(409, refusal(reason), true)).toBe(false);
    expect(isDefinitiveRefusal(500, refusal(), true)).toBe(false);
    expect(isDefinitiveRefusal(503, refusal(), true)).toBe(false);
    expect(isDefinitiveRefusal(408, refusal(), true)).toBe(false);
    expect(isDefinitiveRefusal(409, refusal(), false)).toBe(false);
  });
});
