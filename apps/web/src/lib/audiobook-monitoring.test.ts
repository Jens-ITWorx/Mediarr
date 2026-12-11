import { describe, expect, it } from "vitest";
import {
  audiobookMonitoringAccess,
  audiobookMonitoringRecoveryHint,
  audiobookMonitoringView,
  createAudiobookMonitoringChange,
  isAudiobookMonitoringSnapshot,
  type AudiobookMonitoringAccessInput,
  type AudiobookMonitoringSnapshot,
} from "./audiobook-monitoring.js";
import { ApiRequestError } from "./api.js";

const enabled: AudiobookMonitoringSnapshot = {
  edition: true,
  work: true,
  author: true,
  effective: true,
};

const allowedInput: AudiobookMonitoringAccessInput = {
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  monitoring: enabled,
};

describe("Audiobook edition monitoring", () => {
  it("renders only the known typed legacy recovery hint, without reflecting server text", () => {
    const error = new ApiRequestError(
      {
        code: "CONFLICT",
        message: "private server diagnostic",
        correlationId: "fixture",
        details: { reason: "legacy-audiobook-import-pending" },
      },
      409
    );
    expect(audiobookMonitoringRecoveryHint(error)).toBe(
      "Recover retained legacy Audiobook imports before changing monitoring."
    );
    expect(audiobookMonitoringRecoveryHint(error)).not.toContain(error.message);
  });

  it.each([undefined, null, "unknown", ["legacy-audiobook-import-pending"]])(
    "does not reinterpret unknown or malformed reasons as legacy guidance: %s",
    (reason) => {
      expect(
        audiobookMonitoringRecoveryHint(
          new ApiRequestError(
            { code: "CONFLICT", message: "private", correlationId: "fixture", details: { reason } },
            409
          )
        )
      ).toBeNull();
    }
  );

  it("does not override authorization failures, other codes or unknown errors", () => {
    for (const status of [400, 403, 500])
      expect(
        audiobookMonitoringRecoveryHint(
          new ApiRequestError(
            {
              code: "CONFLICT",
              message: "private",
              correlationId: "fixture",
              details: { reason: "legacy-audiobook-import-pending" },
            },
            status
          )
        )
      ).toBeNull();
    expect(
      audiobookMonitoringRecoveryHint(
        new ApiRequestError(
          {
            code: "INTERNAL",
            message: "private",
            correlationId: "fixture",
            details: { reason: "legacy-audiobook-import-pending" },
          },
          409
        )
      )
    ).toBeNull();
    expect(audiobookMonitoringRecoveryHint(new Error("private"))).toBeNull();
    expect(audiobookMonitoringRecoveryHint(null)).toBeNull();
  });
  it("accepts only complete and internally consistent monitoring snapshots", () => {
    expect(isAudiobookMonitoringSnapshot(enabled)).toBe(true);
    expect(
      isAudiobookMonitoringSnapshot({
        edition: true,
        work: false,
        author: true,
        effective: false,
      })
    ).toBe(true);
    expect(isAudiobookMonitoringSnapshot(null)).toBe(false);
    expect(isAudiobookMonitoringSnapshot({ ...enabled, author: undefined })).toBe(false);
    expect(isAudiobookMonitoringSnapshot({ ...enabled, effective: false })).toBe(false);
  });

  it("shows stored edition monitoring separately from parent-suppressed effective state", () => {
    const view = audiobookMonitoringView({
      edition: true,
      work: false,
      author: true,
      effective: false,
    });

    expect(view).toEqual({
      edition: true,
      work: false,
      author: true,
      effective: false,
      suppressedBy: ["Work"],
    });
    expect(audiobookMonitoringView(null)).toBeNull();
  });

  it("allows changes only after session, Observe, detail and monitoring state are known", () => {
    expect(audiobookMonitoringAccess(allowedInput)).toEqual({ allowed: true });
    const refusals: [Partial<AudiobookMonitoringAccessInput>, string][] = [
      [{ sessionReady: false }, "session-unknown"],
      [{ isAdmin: false }, "admin-required"],
      [{ observeReady: false }, "observe-unknown"],
      [{ observe: undefined }, "observe-unknown"],
      [{ observe: true }, "observe-active"],
      [{ detailReady: false }, "detail-unknown"],
      [{ monitoring: null }, "monitoring-unknown"],
      [{ monitoring: { ...enabled, effective: false } }, "monitoring-unknown"],
    ];

    for (const [override, reason] of refusals) {
      expect(audiobookMonitoringAccess({ ...allowedInput, ...override })).toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it("uses the stored edition value for CAS and refuses stale or invalid expectations", () => {
    expect(createAudiobookMonitoringChange(enabled, true, false)).toEqual({
      expectedMonitored: true,
      monitored: false,
    });
    expect(
      createAudiobookMonitoringChange(
        { edition: false, work: false, author: true, effective: false },
        false,
        true
      )
    ).toEqual({ expectedMonitored: false, monitored: true });
    expect(createAudiobookMonitoringChange(enabled, false, true)).toBeNull();
    expect(createAudiobookMonitoringChange(null, true, false)).toBeNull();
  });
});
