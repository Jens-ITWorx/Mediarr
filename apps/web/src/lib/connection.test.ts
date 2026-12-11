import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./api.js";
import { classifyFailure, failureText, liveStreamReturned, waitStage } from "./connection.js";
import { t } from "../i18n/messages.js";

const apiError = (status: number, correlationId = "c") =>
  new ApiRequestError({ code: "INTERNAL", message: "x", correlationId }, status);

describe("classifyFailure", () => {
  it("shares localized explanations without exposing raw browser or gateway diagnostics", () => {
    expect(failureText(new TypeError("Failed to fetch"), false)).toBe(t("mav.failure.offline"));
    expect(failureText(new TypeError("Failed to fetch"), true)).toBe(t("mav.failure.unreachable"));
    expect(failureText(apiError(502, "unknown"), true)).toBe(t("mav.failure.unreachable"));
    expect(failureText(apiError(401), true)).toBe(t("mav.failure.session"));
    expect(failureText(new Error("technical stack line"), true)).toBe(t("settings.error.request"));
  });
  it("names an offline device first, whatever the error", () => {
    expect(classifyFailure(apiError(500), false)).toBe("offline");
    expect(classifyFailure(new TypeError("Failed to fetch"), false)).toBe("offline");
  });

  it("separates a lost session, an unreachable server and an ordinary error", () => {
    expect(classifyFailure(apiError(401), true)).toBe("session");
    expect(classifyFailure(apiError(502, "unknown"), true)).toBe("unreachable");
    expect(classifyFailure(apiError(504, "unknown"), true)).toBe("unreachable");
    // Mediarr's own 503 explains itself
    expect(classifyFailure(apiError(503), true)).toBe("other");
    expect(classifyFailure(new TypeError("Failed to fetch"), true)).toBe("unreachable");
    expect(classifyFailure(apiError(500), true)).toBe("other");
    expect(classifyFailure(apiError(404), true)).toBe("other");
    expect(classifyFailure(new Error("boom"), true)).toBe("other");
  });
});

describe("waitStage", () => {
  it("stays quiet, then explains, then offers a way out", () => {
    expect(waitStage(0)).toBe("normal");
    expect(waitStage(2_999)).toBe("normal");
    expect(waitStage(3_000)).toBe("slow");
    expect(waitStage(8_000)).toBe("stalled");
  });
});

describe("live stream return (SN125)", () => {
  it("only counts a stream that dropped and came back", () => {
    expect(liveStreamReturned("interrupted", "live")).toBe(true);
    expect(liveStreamReturned("idle", "live")).toBe(false);
    expect(liveStreamReturned("live", "live")).toBe(false);
    expect(liveStreamReturned("interrupted", "idle")).toBe(false);
  });
});
